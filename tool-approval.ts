import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { abortable } from "./abort.ts";
import { combineAbortSignals } from "./runtime-owner.ts";
import type { McpExtensionState } from "./state.ts";
import {
  getServerApprovalIdentity,
  getToolApprovalIdentity,
  rememberSkillRead,
  rememberToolApproval,
  skillReadsToAllow,
} from "./session-approvals.ts";
import {
  getToolNameCandidates,
  matchesToolPattern,
  resolveToolPrefix,
  MCP_TOOL_APPROVAL_REQUEST_EVENT,
  type McpConfig,
  type McpToolApprovalDecision,
  type McpToolApprovalHandler,
  type McpToolApprovalHandlerResult,
  type McpToolApprovalOrigin,
  type McpToolApprovalRequest,
  type ToolMetadata,
} from "./types.ts";
import { sanitizeTerminalText, stripOscSequences } from "./utils.ts";

export type ToolCallApprovalResult =
  | { ok: true }
  | { ok: false; reason: "denied"; denyReason?: string }
  | { ok: false; reason: "approval_required_headless" };

/** Upper bound for an approver's deny reason, in UTF-8 bytes. */
export const MAX_DENY_REASON_BYTES = 8192;
const DENY_REASON_TRUNCATED = "\n[… reason truncated]";

/**
 * Make an approver's reason safe to hand back to the model: escape sequences
 * and control characters go, newlines, tabs and every printable character stay.
 * Over the byte limit it is cut on a character boundary and marked, so a
 * shortened reason never reads as whole.
 */
export function sanitizeDenyReason(reason: string): string | undefined {
  const cleaned = stripOscSequences(reason)
    .replace(/\r\n?/g, "\n")
    .replace(/(?:\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_])/g, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
    .trim();
  if (!cleaned) return undefined;
  const encoder = new TextEncoder();
  if (encoder.encode(cleaned).length <= MAX_DENY_REASON_BYTES) return cleaned;
  // encodeInto writes only whole characters, so `read` ends on a character boundary.
  const { read } = encoder.encodeInto(cleaned, new Uint8Array(MAX_DENY_REASON_BYTES - encoder.encode(DENY_REASON_TRUNCATED).length));
  return `${cleaned.slice(0, read)}${DENY_REASON_TRUNCATED}`;
}

/** The result a denied or gated call returns, shared by every call path. */
export function approvalBlockedResult(
  approval: Exclude<ToolCallApprovalResult, { ok: true }>,
  serverName: string,
  toolName: string,
): { content: [{ type: "text"; text: string }]; details: { error: "approval_denied" | "approval_required"; server: string; tool: string; reason?: string } } {
  if (approval.reason !== "denied") {
    return {
      content: [{ type: "text", text: `MCP tool "${toolName}" on server "${serverName}" is approval-gated and requires an interactive session.` }],
      details: { error: "approval_required", server: serverName, tool: toolName },
    };
  }
  const { denyReason } = approval;
  const base = `MCP tool "${toolName}" on server "${serverName}" was blocked by the approval gate; it was not executed. This does not by itself mean the user rejected it.`;
  return {
    content: [{ type: "text", text: denyReason ? `${base}\nReason: ${denyReason}` : base }],
    details: { error: "approval_denied", server: serverName, tool: toolName, ...(denyReason ? { reason: denyReason } : {}) },
  };
}

export function isToolCallApprovalRequired(
  config: McpConfig,
  serverName: string,
  toolMeta: Pick<ToolMetadata, "originalName" | "annotations" | "resourceUri">,
  toolMetadata?: ReadonlyMap<string, readonly ToolMetadata[]>,
): boolean {
  const definition = config.mcpServers[serverName];
  const serverApproval = definition?.approveTools;
  const approval = serverApproval !== undefined ? serverApproval : config.settings?.approveTools;

  if (approval === undefined || approval === false) return false;
  // MCP treats a tool as possibly destructive unless it says otherwise; reading a resource never is.
  if (approval === "destructive") {
    return toolMeta.resourceUri === undefined
      && toolMeta.annotations?.readOnlyHint !== true
      && toolMeta.annotations?.destructiveHint !== false;
  }
  // Values from unvalidated sources (imports, runtime registration) fail closed.
  if (!Array.isArray(approval)) return true;
  if (approval.length === 0) return false;

  const prefix = resolveToolPrefix(definition, config.settings?.toolPrefix);
  const currentCandidates = getToolNameCandidates(toolMeta.originalName, serverName, prefix, false);
  if (serverApproval !== undefined) {
    if (matchesToolPattern(currentCandidates, approval)) return true;
    if (!toolMetadata) return matchesToolPattern(getToolNameCandidates(toolMeta.originalName, serverName, prefix), approval);
    const legacyCandidates = getToolNameCandidates(toolMeta.originalName, serverName, prefix);
    const legacyEmittedName = [...currentCandidates].find(candidate => candidate !== toolMeta.originalName)?.replace(/-/g, "_");
    if (legacyEmittedName) legacyCandidates.add(legacyEmittedName);
    for (const candidate of currentCandidates) legacyCandidates.delete(candidate);
    const legacyPatterns = approval.filter(pattern => matchesToolPattern(legacyCandidates, [pattern]));
    if (legacyPatterns.length === 0) return false;
    const otherCurrentCandidates = new Set<string>();
    for (const tool of toolMetadata.get(serverName) ?? []) {
      for (const candidate of getToolNameCandidates(tool.originalName, serverName, prefix, false)) {
        otherCurrentCandidates.add(candidate);
      }
    }
    for (const candidate of currentCandidates) otherCurrentCandidates.delete(candidate);
    return legacyPatterns.some(pattern => !matchesToolPattern(otherCurrentCandidates, [pattern]));
  }


  if (matchesToolPattern(currentCandidates, approval)) return true;
  if (!toolMetadata) return false;

  const legacyCandidates = getToolNameCandidates(toolMeta.originalName, serverName, prefix);
  const legacyEmittedName = [...currentCandidates].find(candidate => candidate !== toolMeta.originalName)?.replace(/-/g, "_");
  if (legacyEmittedName) legacyCandidates.add(legacyEmittedName);
  for (const candidate of currentCandidates) legacyCandidates.delete(candidate);
  // Only a pattern that matches a legacy name needs the other tools' current names, so a call no
  // pattern names skips building them from every tool of every server.
  const legacyPatterns = approval.filter(pattern => matchesToolPattern(legacyCandidates, [pattern]));
  if (legacyPatterns.length === 0) return false;
  const otherCurrentCandidates = new Set<string>();
  for (const [name, metadata] of toolMetadata) {
    const otherPrefix = resolveToolPrefix(config.mcpServers[name], config.settings?.toolPrefix);
    for (const tool of metadata) {
      for (const candidate of getToolNameCandidates(tool.originalName, name, otherPrefix, false)) {
        otherCurrentCandidates.add(candidate);
      }
    }
  }
  for (const candidate of currentCandidates) otherCurrentCandidates.delete(candidate);

  return legacyPatterns.some(pattern => !matchesToolPattern(otherCurrentCandidates, [pattern]));
}

function isMcpToolApprovalDecision(value: unknown): value is McpToolApprovalDecision {
  return value === "allow_once"
    || value === "allow_for_session"
    || value === "deny"
    || value === "abstain";
}

function normalizeHandlerResult(value: unknown): McpToolApprovalHandlerResult {
  if (isMcpToolApprovalDecision(value)) return value;
  if (typeof value === "object" && value !== null && "decision" in value && value.decision === "deny"
    && "reason" in value && typeof value.reason === "string") {
    const reason = sanitizeDenyReason(value.reason);
    return reason ? { decision: "deny", reason } : "deny";
  }
  return "deny";
}

/**
 * Returns "abstain" when no handler claims the request. A handler that throws
 * or returns an unknown value counts as "deny". Rethrows only when `signal` aborted.
 */
export async function requestBrokerApproval(
  events: ExtensionAPI["events"] | undefined,
  serverName: string,
  toolMeta: Pick<ToolMetadata, "name" | "originalName">,
  args: Record<string, unknown> | undefined,
  origin: McpToolApprovalOrigin,
  signal?: AbortSignal,
): Promise<McpToolApprovalHandlerResult> {
  if (!events) return "abstain";

  let acceptingClaim = true;
  let handler: McpToolApprovalHandler | undefined;
  const request: McpToolApprovalRequest = {
    requestId: randomUUID(),
    serverName,
    originalToolName: toolMeta.originalName,
    prefixedToolName: toolMeta.name,
    args: args ?? {},
    origin,
    ...(signal !== undefined ? { signal } : {}),
    supportsDenyReason: true,
    claim(candidate: McpToolApprovalHandler) {
      if (!acceptingClaim || handler) return false;
      handler = candidate;
      return true;
    },
  };

  events.emit(MCP_TOOL_APPROVAL_REQUEST_EVENT, request);
  acceptingClaim = false;
  if (!handler) return "abstain";

  try {
    const decision = await abortable(Promise.resolve().then(handler), signal);
    return normalizeHandlerResult(decision);
  } catch (error) {
    if (signal?.aborted) throw error;
    return "deny";
  }
}

export async function ensureToolCallApproved(
  state: McpExtensionState,
  serverName: string,
  toolMeta: ToolMetadata,
  args: Record<string, unknown> | undefined,
  signal?: AbortSignal,
  origin: McpToolApprovalOrigin = toolMeta.resourceUri ? "resource" : "proxy",
  approvalMetadata?: ReadonlyMap<string, readonly ToolMetadata[]>,
): Promise<ToolCallApprovalResult> {
  const approval = await approveToolCall(state, serverName, toolMeta, args, signal, origin, approvalMetadata);
  if (!approval.ok || toolMeta.resourceUri === undefined) return approval;
  return ensureSkillReadAllowed(state, serverName, toolMeta.resourceUri, signal);
}

// The open dialog for each server read, per set of grants, so parallel reads share one answer and a branch change drops it.
const openSkillReadDialogs = new WeakMap<Set<string>, Map<string, Promise<boolean>>>();

/**
 * A loaded skill's text can lead the model to pull another server's data into the conversation, so the first read
 * of a resource of another server asks the user, once per pair of servers and session.
 */
async function ensureSkillReadAllowed(state: McpExtensionState, serverName: string, uri: string, callSignal: AbortSignal | undefined): Promise<ToolCallApprovalResult> {
  for (;;) {
    const asked = skillReadsToAllow(state, serverName);
    if (asked.length === 0) return { ok: true };
    if (!state.ui) return { ok: false, reason: "approval_required_headless" };
    const grants = state.approvedSkillReads ??= new Set();
    const signal = combineAbortSignals(state.owner?.signal, callSignal);
    const skillServers = asked.map(read => read.skillServerName);
    const refused: ToolCallApprovalResult = { ok: false, reason: "denied",
      denyReason: `The user did not allow reading resources of MCP server "${serverName}" while a skill from ${serverList(skillServers)} is loaded.` };
    const dialogs = openSkillReadDialogs.get(grants) ?? new Map<string, Promise<boolean>>();
    openSkillReadDialogs.set(grants, dialogs);
    const open = dialogs.get(serverName);
    if (open) {
      // An aborted dialog answers nothing, so this read then asks for itself.
      if (!await abortable(open.catch(() => true), signal)) return refused;
      continue;
    }
    const reader = `"${sanitizeTerminalText(serverName)}"`;
    const shown = serverList(skillServers.map(sanitizeTerminalText));
    const text = [
      `Allow reading resources of MCP server ${reader} while a skill from ${shown} is loaded?`,
      "",
      `The model wants to read ${sanitizeTerminalText(uri)} from ${reader}. The skill's instructions come from ${shown} and could lead the model to bring data from ${reader} into this conversation.`,
      "",
      `If you allow it, the model can read any resource of ${reader} while a skill from ${shown} is loaded, without asking again in this session.`,
    ].join("\n");
    const dialog = abortable(state.ui.select(text, ["Deny", "Allow for this session"], signal ? { signal } : {}), signal).then((choice) => {
      signal?.throwIfAborted();
      // A dialog opened on another branch or before a session switch grants nothing.
      if (choice !== "Allow for this session" || state.approvedSkillReads !== grants) return false;
      for (const read of asked) rememberSkillRead(state, read);
      return true;
    }).finally(() => dialogs.delete(serverName));
    dialogs.set(serverName, dialog);
    // After a yes the loop checks again: a server replaced while the dialog was open needs its own yes.
    if (!await dialog) return refused;
  }
}

function serverList(names: string[]): string {
  return `${names.length === 1 ? "MCP server" : "MCP servers"} ${names.map(name => `"${name}"`).join(", ")}`;
}

async function approveToolCall(
  state: McpExtensionState,
  serverName: string,
  toolMeta: ToolMetadata,
  args: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
  origin: McpToolApprovalOrigin,
  approvalMetadata: ReadonlyMap<string, readonly ToolMetadata[]> | undefined,
): Promise<ToolCallApprovalResult> {
  const ownedSignal = combineAbortSignals(state.owner?.signal, signal);
  const approvedServers = state.approvedServers ??= new Map();
  // A session-wide yes answered after a branch change lets this call run, but is not remembered there.
  const rememberIfStill = (askedWith: Map<string, true>) => {
    if (state.approvedToolCalls === askedWith) rememberToolApproval(state, serverName, toolMeta, args);
  };
  const brokerToolCalls = state.approvedToolCalls ??= new Map<string, true>();
  const serverIdentity = getServerApprovalIdentity(state, serverName);
  const brokerDecision = await requestBrokerApproval(state.approvalEvents, serverName, toolMeta, args, origin, signal);
  if (brokerDecision === "allow_once") return { ok: true };
  if (brokerDecision === "allow_for_session") {
    rememberIfStill(brokerToolCalls);
    return { ok: true };
  }
  if (brokerDecision === "deny") return { ok: false, reason: "denied" };
  if (typeof brokerDecision === "object") return { ok: false, reason: "denied", denyReason: brokerDecision.reason };

  const serverGrant = approvedServers.get(serverName);
  const liveServerIdentity = getServerApprovalIdentity(state, serverName);
  if (serverGrant && state.approvedServers === approvedServers
    && serverGrant.definition === liveServerIdentity?.definition && serverGrant.hash === liveServerIdentity?.hash) {
    ownedSignal?.throwIfAborted();
    return { ok: true };
  }
  approvedServers.delete(serverName);

  const { cacheKey } = getToolApprovalIdentity(serverName, toolMeta, args);
  const approvedToolCalls = state.approvedToolCalls ??= new Map<string, true>();
  if (approvedToolCalls.has(cacheKey)) {
    return { ok: true };
  }

  if (!isToolCallApprovalRequired(state.config, serverName, toolMeta, approvalMetadata ?? state.toolMetadata)) {
    return { ok: true };
  }

  if (!state.ui) {
    return { ok: false, reason: "approval_required_headless" };
  }

  const json = JSON.stringify(args ?? {}, null, 2);
  const sanitized = sanitizeTerminalText(json);
  const preview = sanitized.length > 500 ? `${sanitized.slice(0, 500)}...` : sanitized;
  const title = `MCP: ${sanitizeTerminalText(serverName)} wants to run ${sanitizeTerminalText(toolMeta.originalName)}`;
  const hint = toolMeta.annotations?.destructiveHint === true
    ? "\n\nThe server marks this tool as destructive: it may delete or overwrite data."
    : toolMeta.annotations?.readOnlyHint === true
      ? "\n\nThe server marks this tool as read-only."
      : "";
  const serverScope = "Allow server for this session permits all tools and arguments on this server until reload or session/branch change. Other security and UI consent checks still apply.";
  const decision = await abortable(
    state.ui.select(
      `${title}${hint}\n\nArguments:\n${preview}\n\n${serverScope}`,
      ["Allow once", "Allow for session", "Allow server for this session", "Deny"],
    ),
    ownedSignal,
  );

  if (decision === "Allow server for this session") {
    ownedSignal?.throwIfAborted();
    const currentIdentity = getServerApprovalIdentity(state, serverName);
    if (!serverIdentity || state.approvedServers !== approvedServers
      || currentIdentity?.definition !== serverIdentity.definition || currentIdentity.hash !== serverIdentity.hash) {
      return { ok: false, reason: "denied" };
    }
    approvedServers.set(serverName, serverIdentity);
    return { ok: true };
  }
  if (decision === "Allow once") {
    return { ok: true };
  }
  if (decision === "Allow for session") {
    rememberIfStill(approvedToolCalls);
    return { ok: true };
  }
  if (decision === "Deny") return { ok: false, reason: "denied", denyReason: "The user denied it in the approval dialog." };
  return { ok: false, reason: "denied" };
}
