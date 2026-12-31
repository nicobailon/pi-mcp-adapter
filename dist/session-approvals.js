import { createHash } from "node:crypto";
import { logger } from "./logger.js";
import { computeServerHash } from "./metadata-cache.js";
import { stableStringify } from "./utils.js";
export const MCP_APPROVAL_CUSTOM_TYPE = "mcp-approval-v1";
const TOOL_APPROVAL_KEYS = [
    "version",
    "kind",
    "decision",
    "serverName",
    "originalToolName",
    "definitionHash",
    "argsHash",
];
const IFRAME_APPROVAL_KEYS = ["version", "kind", "decision", "serverName"];
const SKILL_APPROVAL_KEYS = ["version", "kind", "decision", "serverName", "configHash", "skillUri", "manifestHash"];
const SHA256_HEX = /^[0-9a-f]{64}$/;
export function computeToolArgumentsHash(args) {
    return createHash("sha256").update(stableStringify(args ?? {})).digest("hex");
}
export function computeToolDefinitionHash(toolMeta) {
    return createHash("sha256").update(stableStringify({
        originalName: toolMeta.originalName,
        inputSchema: toolMeta.inputSchema ?? null,
        resourceUri: toolMeta.resourceUri ?? null,
        uiResourceUri: toolMeta.uiResourceUri ?? null,
    })).digest("hex");
}
export function makeToolApprovalKey(serverName, originalToolName, definitionHash, argsHash) {
    return `${serverName}\u0000${originalToolName}\u0000${definitionHash}\u0000${argsHash}`;
}
export function getToolApprovalIdentity(serverName, toolMeta, args) {
    const definitionHash = computeToolDefinitionHash(toolMeta);
    const argsHash = computeToolArgumentsHash(args);
    return {
        definitionHash,
        argsHash,
        cacheKey: makeToolApprovalKey(serverName, toolMeta.originalName, definitionHash, argsHash),
    };
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hasExactKeys(value, keys) {
    const actualKeys = Object.keys(value);
    return actualKeys.length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function isNonEmptyString(value) {
    return typeof value === "string" && value.length > 0;
}
function isSha256(value) {
    return typeof value === "string" && SHA256_HEX.test(value);
}
function isSessionApprovalEntry(value) {
    if (!isRecord(value) || value.version !== 1 || !isNonEmptyString(value.serverName))
        return false;
    if (value.kind === "tool") {
        return hasExactKeys(value, TOOL_APPROVAL_KEYS)
            && value.decision === "allow_for_session"
            && isNonEmptyString(value.originalToolName)
            && isSha256(value.definitionHash)
            && isSha256(value.argsHash);
    }
    if (value.kind === "iframe") {
        return hasExactKeys(value, IFRAME_APPROVAL_KEYS)
            && (value.decision === "allow" || value.decision === "deny");
    }
    if (value.kind === "skill") {
        return hasExactKeys(value, SKILL_APPROVAL_KEYS)
            && (value.decision === "allow_for_session" || value.decision === "revoke")
            && isSha256(value.configHash)
            && isNonEmptyString(value.skillUri)
            && isSha256(value.manifestHash);
    }
    return false;
}
function isApprovalCustomEntry(entry) {
    return isRecord(entry)
        && entry.type === "custom"
        && entry.customType === MCP_APPROVAL_CUSTOM_TYPE;
}
export function createSessionApprovalWriter(appendEntry, canAppend = undefined) {
    return (record) => {
        if (canAppend && !canAppend())
            return;
        try {
            appendEntry(MCP_APPROVAL_CUSTOM_TYPE, record);
        }
        catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            logger.debug(`MCP: failed to persist session approval: ${detail}`);
        }
    };
}
export function rememberToolApproval(state, serverName, toolMeta, args) {
    const { definitionHash, argsHash, cacheKey } = getToolApprovalIdentity(serverName, toolMeta, args);
    const approvedToolCalls = state.approvedToolCalls ??= new Map();
    if (approvedToolCalls.has(cacheKey))
        return;
    approvedToolCalls.set(cacheKey, true);
    const record = {
        version: 1,
        kind: "tool",
        decision: "allow_for_session",
        serverName,
        originalToolName: toolMeta.originalName,
        definitionHash,
        argsHash,
    };
    try {
        state.persistSessionApproval?.(record);
    }
    catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        logger.debug(`MCP: session approval persistence callback failed: ${detail}`);
    }
}
/** Bind broad consent to this configured server, not a replacement with the same name. */
export function getServerApprovalIdentity(state, serverName) {
    if (!Object.hasOwn(state.config.mcpServers, serverName))
        return undefined;
    const definition = state.config.mcpServers[serverName];
    if (!definition)
        return undefined;
    return {
        definition,
        hash: createHash("sha256").update(stableStringify(definition)).digest("hex"),
    };
}
export function restoreSessionApprovalState(state, branchEntries) {
    const approvedToolCalls = state.approvedToolCalls ??= new Map();
    approvedToolCalls.clear();
    // Replace the map so an approval dialog opened on the old branch cannot grant
    // server-wide authority after navigation, resume, or session replacement.
    state.approvedServers = new Map();
    state.consentManager.clear();
    state.approvedSkills = new Map();
    for (const entry of branchEntries) {
        if (!isApprovalCustomEntry(entry))
            continue;
        if (!isSessionApprovalEntry(entry.data))
            continue;
        if (entry.data.kind === "tool") {
            approvedToolCalls.set(makeToolApprovalKey(entry.data.serverName, entry.data.originalToolName, entry.data.definitionHash, entry.data.argsHash), true);
            continue;
        }
        if (entry.data.kind === "skill") {
            const { serverName, skillUri, configHash, manifestHash, decision } = entry.data;
            state.approvedSkills.set(`${serverName}\0${skillUri}`, { configHash, manifestHash, ...(decision === "revoke" ? { revoked: true } : {}) });
            continue;
        }
        state.consentManager.restoreDecision(entry.data.serverName, entry.data.decision === "allow");
    }
}
/** The server may spell one URI in several ways, and the SDK accepts each, so approvals go by the normalized one. */
function skillUriOf(entry) {
    return new URL(entry.uri).href;
}
/** Binds an approval to the skill's SKILL.md URI and every file's URI and digest. A "dynamic" skill has no such set. */
function skillManifestHash(entry) {
    if (entry.resources === "dynamic")
        return undefined;
    const files = entry.resources.map(file => [file.uri, file.digest]).sort();
    return createHash("sha256").update(stableStringify({ uri: entry.uri, files })).digest("hex");
}
/**
 * "allowed" when the user allowed this version of the skill, from this server config, for the session; "changed" when they
 * allowed another version or the allowance was revoked since.
 */
export function skillApproval(state, serverName, entry) {
    const record = state.approvedSkills?.get(`${serverName}\0${skillUriOf(entry)}`);
    const definition = state.config.mcpServers[serverName];
    if (!record || !definition)
        return undefined;
    if (record.revoked || record.manifestHash !== skillManifestHash(entry))
        return "changed";
    return record.configHash === computeServerHash(definition) ? "allowed" : undefined;
}
export function rememberSkillApproval(state, serverName, entry) {
    const configHash = computeServerHash(state.config.mcpServers[serverName]);
    const manifestHash = skillManifestHash(entry);
    const skillUri = skillUriOf(entry);
    (state.approvedSkills ??= new Map()).set(`${serverName}\0${skillUri}`, { configHash, manifestHash });
    persistSkillRecord(state, { version: 1, kind: "skill", decision: "allow_for_session", serverName, configHash, skillUri, manifestHash });
}
/** A fresh entry, from a listing or a get, that lists other files than the allowed version revokes it for good. */
export function revokeChangedSkillApprovals(state, serverName, entries) {
    for (const entry of entries) {
        const skillUri = skillUriOf(entry);
        const record = state.approvedSkills?.get(`${serverName}\0${skillUri}`);
        if (!record || record.revoked || record.manifestHash === skillManifestHash(entry))
            continue;
        state.approvedSkills.set(`${serverName}\0${skillUri}`, { ...record, revoked: true });
        persistSkillRecord(state, { version: 1, kind: "skill", decision: "revoke", serverName, configHash: record.configHash, skillUri, manifestHash: record.manifestHash });
    }
}
function persistSkillRecord(state, record) {
    try {
        state.persistSessionApproval?.(record);
    }
    catch (error) {
        logger.debug(`MCP: session approval persistence callback failed: ${error instanceof Error ? error.message : String(error)}`);
    }
}
//# sourceMappingURL=session-approvals.js.map