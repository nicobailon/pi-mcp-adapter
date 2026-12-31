// types.ts - Core type definitions
import type {
  CallToolResult,
  ContentBlock as McpContentBlock,
  ListPromptsResult,
  ListResourcesResult,
  ListToolsResult,
  Transport as McpTransport,
} from "@modelcontextprotocol/client";
import type { TextContent, ImageContent } from "@earendil-works/pi-ai";
import type { UiStreamMode, UiStreamSummary } from "./ui-stream-types.ts";
import type { UiToolVisibility } from "./ui-tool-visibility.ts";
import { createHash } from "node:crypto";

export type Transport = McpTransport;

/** Versioned shared-event-bus channel for read-only MCP runtime snapshots. */
export const MCP_STATUS_EVENT = "pi-mcp-adapter/status/v1";

export const MCP_STATUS_SNAPSHOT_VERSION = 1 as const;

export type McpServerRuntimeStatus =
  | "connected"
  | "cached"
  | "failed"
  | "needs-auth"
  | "not-connected"
  | "blocked"
  | "disabled";

export type McpListenState =
  | "active"
  | "dropped"
  | "re-establishing"
  | "legacy"
  | "not-listening"
  | "disconnected";

export interface McpServerStatusSnapshot {
  readonly name: string;
  readonly status: McpServerRuntimeStatus;
  readonly toolCount: number;
  readonly directToolCount: number;
  readonly resourceCount?: number;
  readonly failedAgoSeconds?: number;
  readonly disabled: boolean;
  readonly listenState: McpListenState;
  readonly catalogStale?: boolean;
  readonly blockedReason?: string;
}

export interface McpStatusSnapshot {
  readonly version: typeof MCP_STATUS_SNAPSHOT_VERSION;
  readonly servers: ReadonlyArray<McpServerStatusSnapshot>;
  readonly totalTools: number;
  readonly totalResources: number;
  readonly connectedCount: number;
  readonly disabledCount: number;
}

export type ProjectServerBlockReason = "untrusted" | "approval-required" | "denied";

export interface ProjectServerBlock {
  reason: ProjectServerBlockReason;
  source: { path: string };
}

/**
 * Minimal event-bus surface the status publisher needs. Lives here (leaf
 * module) so `state.ts` can reference it without importing `mcp-status.ts`,
 * which imports the state type back — an import cycle at type level.
 */
export interface McpStatusEventBus {
  emit(channel: string, data: unknown): void;
}

// Import sources for config
export type ImportKind = 
  | "cursor" 
  | "claude-code" 
  | "claude-desktop" 
  | "codex" 
  | "opencode"
  | "windsurf" 
  | "vscode";

type SdkTool = ListToolsResult["tools"][number];
type SdkResource = ListResourcesResult["resources"][number];
type SdkPrompt = ListPromptsResult["prompts"][number];
type SdkPromptArgument = NonNullable<SdkPrompt["arguments"]>[number];

// MCP wire definitions derive their field types from the installed SDK while
// retaining the adapter's deliberately smaller public surface.
export interface McpTool {
  name: SdkTool["name"];
  title?: SdkTool["title"];
  description?: SdkTool["description"];
  inputSchema?: SdkTool["inputSchema"]; // JSON Schema
  outputSchema?: SdkTool["outputSchema"]; // JSON Schema for structuredContent
  annotations?: SdkTool["annotations"];
  _meta?: SdkTool["_meta"];
}

export interface McpResource {
  uri: SdkResource["uri"];
  name: SdkResource["name"];
  description?: SdkResource["description"];
  mimeType?: SdkResource["mimeType"];
  _meta?: SdkResource["_meta"];
}

export interface McpPromptArgument {
  name: SdkPromptArgument["name"];
  description?: SdkPromptArgument["description"];
  required?: SdkPromptArgument["required"];
}

export interface McpPrompt {
  name: SdkPrompt["name"];
  title?: SdkPrompt["title"];
  description?: SdkPrompt["description"];
  arguments?: SdkPrompt["arguments"];
  _meta?: SdkPrompt["_meta"];
}

export interface UiResourceMeta {
  csp?: UiResourceCsp;
  permissions?: UiResourcePermissions;
  domain?: string;
  prefersBorder?: boolean;
}

export interface UiResourceContent {
  uri: string;
  html: string;
  mimeType?: string;
  meta: UiResourceMeta;
}

export interface UiProxyRequestBody<TParams> {
  token: string;
  params: TParams;
}

export interface UiProxyResult<T = Record<string, unknown>> {
  ok: boolean;
  result?: T;
  error?: string;
}

export interface UiResourceCsp {
  resourceDomains?: string[];
  connectDomains?: string[];
  frameDomains?: string[];
  baseUriDomains?: string[];
}

export interface UiResourcePermissions {
  camera?: {};
  microphone?: {};
  geolocation?: {};
  clipboardWrite?: {};
}

export interface UiToolInfo {
  id?: string | number;
  tool: {
    name: string;
    description?: string;
    inputSchema?: unknown;
  };
}

export interface UiHostContext {
  toolInfo?: UiToolInfo;
  theme?: "light" | "dark";
  styles?: Record<string, unknown>;
  displayMode?: UiDisplayMode;
  availableDisplayModes?: UiDisplayMode[];
  containerDimensions?: {
    width?: number;
    maxWidth?: number;
    height?: number;
    maxHeight?: number;
  };
  [key: string]: unknown;
}

export type UiDisplayMode = "inline" | "fullscreen" | "pip";

/**
 * Live handle to a started UI tool session. Lives here (leaf module) so
 * `state.ts` can reference it without importing `ui-server.ts`, which
 * imports the state type back — an import cycle at type level.
 */
export interface UiServerHandle {
  url: string;
  port: number;
  /** URL of the second-origin MCP Apps sandbox proxy. */
  proxyUrl: string;
  proxyPort: number;
  sessionToken: string;
  serverName: string;
  toolName: string;
  viewer?: "browser" | "glimpse" | "orca" | "suppressed";
  windowOpen?: boolean;
  close: (reason?: string) => void;
  sendToolInput: (args: Record<string, unknown>) => void;
  sendToolResult: (result: CallToolResult) => void;
  sendResultPatch: (result: CallToolResult) => void;
  sendToolCancelled: (reason: string) => void;
  sendResourceUpdated: (uri: string) => void;
  sendHostContext: (context: UiHostContext) => void;
  /** Get accumulated messages from this session */
  getSessionMessages: () => UiSessionMessages;
  getStreamSummary: () => UiStreamSummary | undefined;
}

// Re-export stream types from the shared lightweight module.
// This allows the example package to import stream schemas without pulling the full types.ts dependency graph.
export {
  UI_STREAM_HOST_CONTEXT_KEY,
  UI_STREAM_REQUEST_META_KEY,
  UI_STREAM_RESULT_PATCH_METHOD,
  SERVER_STREAM_RESULT_PATCH_METHOD,
  UI_STREAM_STRUCTURED_CONTENT_KEY,
  uiStreamModeSchema,
  visualizationStreamPhaseSchema,
  visualizationStreamFrameTypeSchema,
  visualizationStreamStatusSchema,
  uiStreamHostContextSchema,
  visualizationStreamEnvelopeSchema,
  uiStreamCallToolResultSchema,
  uiStreamResultPatchNotificationSchema,
  serverStreamResultPatchNotificationSchema,
  getUiStreamHostContext,
  getVisualizationStreamEnvelope,
  type UiStreamMode,
  type VisualizationStreamPhase,
  type VisualizationStreamFrameType,
  type VisualizationStreamStatus,
  type UiStreamHostContext,
  type VisualizationStreamEnvelope,
  type UiStreamCallToolResult,
  type UiStreamResultPatchNotification,
  type ServerStreamResultPatchNotification,
  type UiStreamSummary,
} from "./ui-stream-types.ts";

export interface UiMessageParams {
  role?: string;
  content?: unknown[];
  type?: "prompt" | "notify" | "intent" | "message";
  message?: string;
  prompt?: string;
  intent?: string;
  params?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Extract prompt text from either legacy MCP UI message shapes or native AppBridge user messages.
 */
export function extractUiPromptText(params: UiMessageParams): string | undefined {
  if (params.type === "prompt" || params.prompt) {
    const prompt = params.prompt ?? String(params.message ?? "");
    return prompt || undefined;
  }

  if (params.role === "user" && Array.isArray(params.content)) {
    const text = params.content
      .map((block) => (block && typeof block === "object" && "text" in block ? String((block as { text?: unknown }).text ?? "") : ""))
      .filter(Boolean)
      .join("\n\n");
    return text || undefined;
  }

  return undefined;
}

/**
 * Structured UI handoff recovered from a canonical prompt envelope.
 */
export interface UiPromptHandoff {
  intent: string;
  params: Record<string, unknown>;
  raw: string;
}

/**
 * Parse a canonical named UI handoff encoded as `intent\n{json}`.
 */
export function parseUiPromptHandoff(prompt: string): UiPromptHandoff | undefined {
  const newlineIndex = prompt.indexOf("\n");
  if (newlineIndex <= 0) {
    return undefined;
  }

  const intent = prompt.slice(0, newlineIndex).trim();
  const payloadText = prompt.slice(newlineIndex + 1).trim();
  if (!intent || !payloadText) {
    return undefined;
  }

  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(intent)) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(payloadText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    return {
      intent,
      params: parsed as Record<string, unknown>,
      raw: prompt,
    };
  } catch {
    return undefined;
  }
}

/**
 * Accumulated messages from a UI session.
 * Collected during the session and available when it ends.
 */
export interface UiSessionMessages {
  prompts: string[];
  notifications: string[];
  intents: Array<{ intent: string; params?: Record<string, unknown> }>;
  contexts: UiModelContextUpdate[];
}

export interface UiModelContextUpdate {
  summary: string;
  truncated: boolean;
  payload?: Record<string, unknown>;
}

export interface UiModelContextParams {
  content?: McpContentBlock[];
  structuredContent?: Record<string, unknown>;
}

export function createUiModelContextUpdate(params: UiModelContextParams, maxChars = 12_000): UiModelContextUpdate | undefined {
  const payload = Object.fromEntries(
    Object.entries(params).filter(([, value]) => value !== undefined),
  );
  if (Object.keys(payload).length === 0) return undefined;

  const serialized = JSON.stringify(payload);
  if (serialized.length <= maxChars) {
    return { payload, summary: serialized, truncated: false };
  }

  return {
    summary: `${serialized.slice(0, Math.max(0, maxChars - 1))}…`,
    truncated: true,
  };
}

export interface UiOpenLinkResult {
  isError?: boolean;
  [key: string]: unknown;
}

export interface UiDisplayModeRequest {
  mode?: UiDisplayMode;
}

export interface UiDisplayModeResult {
  mode: UiDisplayMode;
  [key: string]: unknown;
}

// Content types from MCP
export interface McpContent {
  type: "text" | "image" | "audio" | "resource" | "resource_link";
  text?: string;
  data?: string;
  mimeType?: string;
  resource?: {
    uri: string;
    text?: string;
    blob?: string;
  };
  uri?: string;
  name?: string;
  description?: string;
}

// Pi content block type
export type ContentBlock = TextContent | ImageContent;

// OAuth configuration (SDK handles auto-discovery and dynamic registration)
export interface OAuthConfig {
  /** OAuth grant type (defaults to authorization_code) */
  grantType?: "authorization_code" | "client_credentials";
  /** Pre-registered client ID (optional, dynamic registration used if not provided) */
  clientId?: string;
  /** Client secret for confidential clients; requires an explicit clientId when clientMetadataUrl is set. */
  clientSecret?: string;
  /** Operator-supplied public HTTPS Client ID Metadata Document URL (SEP-991); opt-in, with DCR remaining the default. */
  clientMetadataUrl?: string;
  /** Requested OAuth scopes */
  scope?: string;
  /** Extra authorization URL parameters for provider-specific extensions. Flow-owned parameters cannot be overridden. */
  authorizationParams?: Record<string, string>;
  /** Authorization-code redirect URI. Loopback URIs may use `{port}` for an OS-assigned port; HTTPS redirects use manual completion. */
  redirectUri?: string;
  /** Client display name for dynamic registration */
  clientName?: string;
  /** Client homepage URI for dynamic registration */
  clientUri?: string;
  /** Client logo URL for dynamic registration; shown on consent screens */
  logoUri?: string;
  /** HTTPS URL for an authorization-server metadata document used instead of MCP discovery */
  authServerMetadataUrl?: string;
  /** Security-weakening escape hatch for known-misconfigured authorization servers. */
  skipIssuerMetadataValidation?: boolean;
}

/**
 * Trusted executable invoked for every outbound HTTP request. The adapter
 * writes a versioned JSON request envelope to stdin and expects a JSON object
 * containing headers on stdout. This is intended for caller-bound signing
 * schemes whose headers depend on the exact request body.
 */
export interface HttpRequestHeadersCommand {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
}

// Server configuration
export interface ServerEntry {
  /** Short human summary shown by mcp({ server }) and the /mcp-adapter panel, and ranked by mcp({ search }). */
  description?: string;
  command?: string;
  args?: string[];
  /** Explicit rmcp-mux Unix-domain socket path. Mutually exclusive with command and url. */
  socket?: string;
  env?: Record<string, string>;
  /** Inherit the adapter process environment for stdio servers. Defaults to true; false keeps SDK platform defaults plus explicit env overlays. */
  inheritEnv?: boolean;
  cwd?: string;
  // HTTP fields
  url?: string;
  /** PEM CA bundle replacing default roots for this HTTPS MCP origin only. */
  caFile?: string;
  headers?: Record<string, string>;
  /** Add or replace HTTP headers by running a trusted command for each request. */
  requestHeadersCommand?: HttpRequestHeadersCommand;
  /** 
   * Authentication type:
   * - 'oauth' - Use OAuth 2.1 (auto-discovers endpoints, supports dynamic client registration)
   * - 'bearer' - Use static Bearer token
   * - false - Disable authentication
   * - { provider } - Send the token of a Pi provider (`/login <provider>`) on every request; user-global config only
   * If not specified and url is present, OAuth will be auto-detected unless custom headers are configured
   */
  auth?: "oauth" | "bearer" | false | { provider: string };
  bearerToken?: string;
  bearerTokenEnv?: string;
  /** Read a static bearer token from the adapter-owned OS credential store. */
  bearerTokenStore?: true;
  /** 
   * OAuth configuration (optional).
   * If not provided, the SDK will attempt dynamic client registration.
   * Set to false to explicitly disable OAuth for this server.
   */
  oauth?: OAuthConfig | false;
  lifecycle?: "keep-alive" | "lazy" | "lazy-keep-alive" | "eager";
  idleTimeout?: number; // minutes, overrides global setting
  requestTimeoutMs?: number; // milliseconds, overrides global request timeout when > 0
  // Resource handling
  exposeResources?: boolean;
  // Direct tool registration
  directTools?: boolean | string[] | "search";
  // Override settings.toolPrefix for this server.
  toolPrefix?: ToolPrefix;
  // Include/exclude specific MCP tools/resources by original or prefixed name
  includeTools?: string[];
  excludeTools?: string[];
  /**
   * Extra search keywords per tool, keyed by original name, prefixed name, or
   * glob (same matching rules as includeTools/excludeTools). Keywords boost
   * mcp({ search }) ranking only — they never appear in tool schemas,
   * describe output, or the metadata cache.
   */
  searchKeywords?: Record<string, string[]>;
  /**
   * Argument values sent on every call to this server's tools whose simple input schema declares
   * them, keyed by argument name. The model doesn't see those properties. String values support `${VAR}`.
   */
  toolArguments?: Record<string, unknown>;
  // Require interactive approval before calling matching MCP tools/resources.
  approveTools?: boolean | "destructive" | string[];
  /** Set to false to tell this server the host has no MCP App UI; its tools run and return results inline. */
  openUi?: boolean;
  /** Set to false to stop showing structuredContent after a result that already has content. */
  appendStructuredContent?: boolean;
  /** Set to false to not send this server the session directory as its root. */
  roots?: boolean;
  // Debug
  debug?: boolean;  // Show server stderr (default: false)
  /** Enable metadata-only JSONL protocol tracing for this server. */
  trace?: boolean;
  /** Force a specific HTTP MCP transport. Used by Agent Plugins, whose `type` declares the transport and forbids client fallback. */
  httpTransport?: "streamable-http" | "sse";
  /** Client-managed persistent data directory for Agent Plugin stdio servers. */
  pluginDataDir?: string;
  /** Treat env values as already resolved literals. Used for Agent Plugin env rules. */
  literalEnv?: boolean;
  /**
   * MCP protocol era negotiation for this server. Defaults to `"legacy"`
   * (byte-equivalent to pre-2026 behavior — no `versionNegotiation` is sent).
   * `"auto"` offers the SDK's default 2026-07-28+ modern versions with
   * legacy fallback; `"2026-07-28"` pins the connection to that revision
   * with no fallback. `auto` and `2026-07-28` must be set explicitly.
   */
  protocolVersion?: "legacy" | "auto" | "2026-07-28";
  /**
   * MCP Tasks extension (io.modelcontextprotocol/tasks, SEP-2663) support.
   * On 2026-07-28 connections where the server advertises the extension, tool
   * calls that return a task handle are transparently polled to completion,
   * task-time elicitation is routed through the normal elicitation UI, and
   * aborting a call cancels the remote task. Enabled by default; set to
   * false to keep the plain synchronous call path.
   */
  tasks?: boolean;
  // Keep configuration visible without allowing connections or execution.
  disabled?: boolean;
}

/** Only the literal boolean `true` disables a server. */
export function isServerDisabled(definition: ServerEntry | undefined): boolean {
  return definition?.disabled === true;
}

/** The transports an entry sets; a server needs exactly one. An empty string counts as unset. */
export function configuredTransports(definition: ServerEntry): Array<"command" | "url" | "socket"> {
  return (["command", "url", "socket"] as const).filter((field) => {
    const value = definition[field];
    return typeof value === "string" && value.length > 0;
  });
}

// Output guard tuning (settings.outputGuard object form)
export interface McpOutputGuardSettings {
  /** Maximum inline MCP text output bytes before truncation/spill-to-disk. Defaults to 51200 (50 KiB). */
  maxBytes?: number;
  /** Maximum inline MCP text output lines before truncation/spill-to-disk. Defaults to 2000. */
  maxLines?: number;
  /** Maximum details.mcpResult JSON bytes kept raw; larger results are summarized and spilled to disk. Defaults to 16384 (16 KiB). */
  detailsMaxBytes?: number;
}

// Settings
export type ToolPrefix = "server" | "none" | "short" | "mcp";

const ENCODED_SERVER_NAMESPACE_MARKER = "_mcpns_";
// Provider tool-name limit (64 for Bedrock, Anthropic, OpenAI) minus the `mcp__` proxy prefix.
const MAX_SERVER_NAMESPACE_LENGTH = 59;

export function formatServerNamespace(serverName: string): string {
  const normalized = serverName.replace(/-/g, "_");
  const safe = /^[A-Za-z0-9_]*$/.test(normalized) && !normalized.startsWith(ENCODED_SERVER_NAMESPACE_MARKER);
  const body = safe ? normalized : encodeServerNamespace(normalized);
  const namespace = safe ? body : `${ENCODED_SERVER_NAMESPACE_MARKER}${body}`;
  if (namespace.length <= MAX_SERVER_NAMESPACE_LENGTH) return namespace;
  // Hash the ASCII encoding, not the raw name: lone surrogates and U+FFFD share UTF-8 bytes.
  const digest = createHash("sha256").update(namespace, "utf8").digest("hex").slice(0, 16);
  // `_h_` cannot start an encoded body: `h` is neither `_` nor a hexadecimal digit.
  const hashPrefix = `${ENCODED_SERVER_NAMESPACE_MARKER}_h_`;
  const head = body.slice(0, MAX_SERVER_NAMESPACE_LENGTH - hashPrefix.length - digest.length - 1);
  return `${hashPrefix}${head}_${digest}`;
}

// `_` becomes `__`, so `__` and `_<hex>_` form a prefix code and the encoding stays injective.
function encodeServerNamespace(name: string): string {
  return Array.from(name, character => {
    if (character === "_") return "__";
    return /^[A-Za-z0-9]$/.test(character) ? character : `_${character.codePointAt(0)!.toString(16)}_`;
  }).join("");
}
export type HostConfigDiscovery = "off" | "prompt" | "on";
export type McpFooterStatus = "full" | "compact" | "off";

export interface McpTraceSettings {
  /** Enable tracing for all servers unless a server sets trace to false. */
  enabled?: boolean;
  /** JSONL destination; relative paths are resolved from the session cwd. */
  file?: string;
  /** Maximum per-session trace file size in bytes. */
  maxBytes?: number;
  /** Maximum events retained in the per-session trace file. */
  maxEvents?: number;
}

export const MCP_TOOL_APPROVAL_REQUEST_EVENT = "pi-mcp-adapter:tool-approval-request" as const;

export type McpToolApprovalOrigin = "proxy" | "direct" | "script" | "resource" | "iframe";
export type McpToolApprovalDecision = "allow_once" | "allow_for_session" | "deny" | "abstain";
/**
 * A denial that carries the approver's reason into the result of the same
 * call. Only valid when the request advertised `supportsDenyReason`; any other
 * object is treated as a plain "deny".
 */
export interface McpToolApprovalDenial {
  decision: "deny";
  reason: string;
}
export type McpToolApprovalHandlerResult = McpToolApprovalDecision | McpToolApprovalDenial;
export type McpToolApprovalHandler = () => McpToolApprovalHandlerResult | Promise<McpToolApprovalHandlerResult>;

export interface McpToolApprovalRequest {
  requestId: string;
  serverName: string;
  originalToolName: string;
  prefixedToolName: string;
  args: Record<string, unknown>;
  origin: McpToolApprovalOrigin;
  signal?: AbortSignal;
  /** Capability: a handler may return { decision: "deny", reason } instead of "deny". */
  supportsDenyReason: true;
  claim(handler: McpToolApprovalHandler): boolean;
}

export interface McpSettings {
  /** Admission policy for unapproved project-local MCP servers. Only user-global config may set this. */
  projectServers?: "ask" | "allow";
  toolPrefix?: ToolPrefix;
  /** Allow agents to persist remote MCP endpoints with the install action. Defaults to true. */
  allowInstall?: boolean;
  /** Allow agents to save a script as a script tool with the save-script action, after you approve it. Defaults to true. */
  allowScriptToolSave?: boolean;
  /** Show the plug prefix in MCP status and connection text (default: true). Set to false to disable it. */
  showStatusIcon?: boolean;
  /** Footer status verbosity: full details, compact connected/enabled count, or no footer status. Defaults to full. */
  mcpFooterStatus?: McpFooterStatus;
  /** Show successful startup connection notifications. Defaults to true. */
  notifyOnStartupConnect?: boolean;
  /** Discover detected host-specific MCP configs only when explicitly enabled. */
  hostConfigDiscovery?: HostConfigDiscovery;
  /** Trusted HOME-contained roots from which to discover ancestor project configs. */
  ancestorConfigRoots?: string[];
  /** Agent Plugin package directories to load MCP servers from. */
  agentPluginPaths?: string[];
  idleTimeout?: number; // minutes, default 10, 0 to disable
  requestTimeoutMs?: number; // milliseconds, overrides the SDK request timeout when > 0
  /** Defer lazy runtime startup even when persisted metadata is missing or invalid. Defaults to false. */
  deferWithMissingMetadata?: boolean;
  directTools?: boolean | "search";
  /** Register per-server mcp__<server> namespace proxies. Defaults to true. */
  namespaceProxyTools?: boolean;
  /**
   * Validate direct-tool inputs against the advertised schema after recovering
   * one JSON string layer for object and array properties. Defaults to false.
   */
  strictDirectToolArguments?: boolean;
  /**
   * Include the byte-bounded raw MCP result in direct-tool details. The default
   * `lean` mode keeps the existing small details object.
   */
  directToolResultDetails?: "lean" | "bounded";
  /** Show the advisory when 75 or more direct tools resolve. Defaults to true. */
  warnOnLargeDirectTools?: boolean;
  /** Expose MCP resources as tools (default: true). Set to false to disable globally across all servers. */
  exposeResources?: boolean;
  /** Semantic tool search through a Pi classifier model. `false` turns it off. */
  semanticSearch?: false | {
    /** Servers whose tool metadata may be sent. Omitted: every enabled server. `[]`: none (search refuses). */
    allowedServers?: string[];
    /** Pi classifier model as "provider/id", e.g. "openrouter/typesafe/jev-1.13". Split at the first "/". */
    model?: string;
    /** Candidates per request, 2..127. Default 127. */
    candidateLimit?: number;
    /** Abstain below this top probability, 0..1. Default 0.2. */
    minProbability?: number;
  };
  /** Read typed values from MCP tool results with an extraction model. Off unless set. Sends tool results to the provider. */
  extraction?: false | {
    /** Servers whose tool results may be sent. Required, at least one. */
    allowedServers: string[];
    /** "cloudflare-workers-ai/clairic" or "cloudflare-ai-gateway/clairic". Unset: the first of those two Pi has a credential for. */
    model?: string;
  };
  /** Render MCP tool results as compact self-rendered rows by default, or as the legacy boxed row. */
  toolResultRendering?: "compact" | "boxed";
  /** Number of result text lines to show before expansion. Supports 1, 2, or 3. Defaults to 1 in compact mode and 3 in boxed mode. */
  collapsedResultLines?: 1 | 2 | 3;
  /** Default approval gate for matching tools/resources; per-server settings override it. */
  approveTools?: boolean | "destructive" | string[];
  disableProxyTool?: boolean;
  /** Freeze direct-tool registration after the initial sync. Automatic metadata updates
   * and explicit reconnects won't rebuild the system prompt, preserving the
   * prompt-cache prefix. Proxy/search/cache metadata still refreshes. Default: false. */
  freezeDirectTools?: boolean;
  autoAuth?: boolean;
  sampling?: boolean;
  samplingAutoApprove?: boolean;
  elicitation?: boolean;
  /**
   * Guard oversized MCP tool/resource output before it is returned to the model.
   * Defaults to true (50 KiB / 2,000 lines inline text, 16 KiB details.mcpResult).
   * Set to false to restore raw MCP output behavior, or pass an object to tune
   * the limits. Env kill switch: MCP_OUTPUT_GUARD=0.
   */
  outputGuard?: boolean | McpOutputGuardSettings;
  /**
   * Opt-in metadata-only MCP protocol tracing. Payloads, prompts, tool
   * arguments/results, authorization data, and URLs are never persisted.
   */
  trace?: McpTraceSettings;
  /**
   * Message returned in tool results when a server needs (re-)authentication.
   * "${server}" is substituted with the server name. Defaults to a TUI
   * instruction when unset.
   */
  authRequiredMessage?: string;
  /** Explicitly use AES-256-GCM files keyed by PI_MCP_ADAPTER_OAUTH_FILE_KEY instead of the OS credential store. */
  oauthCredentialStore?: "encrypted-file";
  /**
   * Legacy OAuth tokens.json import directory.
   * Relative paths are resolved from the project root (cwd).
   * Takes precedence over the agent's mcp-oauth/ legacy import directory but
   * can still be overridden by the MCP_OAUTH_DIR env variable.
   *
   * Persistent OAuth credentials are stored in the operating system credential
   * store, not this directory. Existing plaintext tokens.json files found here
   * are imported once and removed.
   */
  oauthDir?: string;
}

export interface ClaudePluginConfig {
  /** Explicit local Claude plugin directory. File-based config resolves relative paths from the active project cwd; createMcpAdapter snapshots programmatic paths against process.cwd(). */
  path: string;
  /** Load the plugin's root .mcp.json as low-precedence MCP defaults. */
  mcp?: boolean;
  /** Expose the plugin's root skills/ directory to Pi resource discovery. */
  skills?: boolean;
}

/** One entry of `scriptTools`: a saved script that becomes a Pi tool. The key is the tool's name. */
export interface ScriptToolDefinition {
  description: string;
  /** The script file. A loaded config holds it as an absolute path. */
  file: string;
  /** JSON Schema for the tool's arguments, with `type: "object"`. Without it the tool takes none. */
  inputSchema?: Record<string, unknown>;
  /** Declare the tool to the model directly. By default only codemode and tool_search reach it. */
  declare?: boolean;
}

// Root config
export interface McpConfig {
  mcpServers: Record<string, ServerEntry>;
  imports?: ImportKind[];
  settings?: McpSettings;
  claudePlugins?: ClaudePluginConfig[];
  scriptTools?: Record<string, ScriptToolDefinition>;
}

export interface McpAdapterOptions {
  config?: McpConfig;
  configPath?: string;
}

// Alias for clarity
export type ServerDefinition = ServerEntry;

export interface ToolMetadata {
  name: string;           // Prefixed tool name (e.g., "xcodebuild_list_sims")
  originalName: string;   // Original MCP tool name (e.g., "list_sims")
  description: string;
  resourceUri?: string;   // For resource tools: the URI to read
  uiResourceUri?: string; // For app-enabled tools: the UI resource URI
  uiVisibility?: UiToolVisibility[];
  inputSchema?: unknown;  // JSON Schema for parameters (stored for describe/errors)
  outputSchema?: unknown; // Server schema for structuredContent (stored for describe)
  uiStreamMode?: UiStreamMode;
  annotations?: McpToolAnnotations;
  /** An Executor app tool: the exact path from Executor's `search`, which its `call` takes. `originalName` is the canonical path. */
  executorPath?: string;
}

/** Behavior hints a server declared on a tool. Hints, not guarantees. */
export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface PromptMetadata {
  serverName: string;
  originalName: string;
  commandName: string;
  title?: string;
  description: string;
  arguments: McpPromptArgument[];
}

export interface DirectToolSpec {
  /** Registered inactive; `mcp({ search })` or a successful `mcp({ tool })` call activates it (directTools: "search"). */
  lazy?: boolean;
  serverName: string;
  originalName: string;
  prefixedName: string;
  description: string;
  inputSchema?: unknown;
  resourceUri?: string;
  uiResourceUri?: string;
  uiStreamMode?: UiStreamMode;
  /** An Executor app tool: the exact path from Executor's `search`, which its `call` takes. `originalName` is the canonical path. */
  executorPath?: string;
}

export interface ServerProvenance {
  path: string;
  kind: "user" | "project" | "import";
  importKind?: string;
  /** Settings from Pi's `mcp.json` that the adapter could not translate, or that OpenCode ignores in an imported server. */
  ignoredSettings?: string[];
  /** Set when `ignoredSettings` came from an imported OpenCode server rather than Pi's `mcp.json`. */
  ignoredSettingsSource?: "opencode";
}

/** The line `/mcp-adapter` and `doctor` show for a server's ignored settings. */
export function describeIgnoredSettings(provenance: ServerProvenance | undefined): string | undefined {
  if (!provenance?.ignoredSettings) return undefined;
  const file = provenance.ignoredSettingsSource === "opencode" ? "OpenCode" : "Pi mcp.json";
  return `Ignored ${file} settings: ${provenance.ignoredSettings.join(", ")}`;
}

export interface McpAuthResult {
  ok: boolean;
  message?: string;
}

export interface CachedTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  uiResourceUri?: string;
  uiVisibility?: UiToolVisibility[];
  uiStreamMode?: "eager" | "stream-first";
  annotations?: McpToolAnnotations;
}

export interface CachedResource {
  uri: string;
  name: string;
  description?: string;
}

/** A listed skill: what lists and completions show. Loading always fetches the entry with skills/get. */
export interface CachedSkill {
  uri: string;
  name: string;
  description: string;
}

export interface CachedPrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
}

/**
 * Most Executor app tools kept and registered per server. Pi rebuilds its whole tool registry on
 * every registration, so registering N tools costs O(N²). Paging stops here, and every read of a
 * cached catalog takes no more, whatever the cache holds.
 * @internal
 */
export const EXECUTOR_APP_TOOL_CAP = 1_000;

/** One tool of an Executor app, as Executor's `search` lists it. */
export interface CachedExecutorAppTool {
  /** The exact path `search` returned, such as `tools.github.issues.list`. */
  path: string;
  /** The path without Executor's `tools.` prefix, such as `github.issues.list`. */
  canonicalPath: string;
  /** The first line of the tool's description. */
  description: string;
  /** The tool's input as a one-line TypeScript type; Executor gives no JSON Schema. */
  inputType: string;
  /** Executor cut `inputType`; `describe` has the whole signature. */
  inputTruncated?: true;
  /** The full TypeScript signature from Executor's `describe`. */
  signature?: string;
}

export interface ServerCacheEntry {
  configHash: string;
  tools: CachedTool[];
  resources: CachedResource[];
  prompts?: CachedPrompt[];
  instructions?: string;
  /** Server-level hints from the aggregated tools/list result. */
  ttlMs?: ListToolsResult["ttlMs"];
  cacheScope?: ListToolsResult["cacheScope"];
  /**
   * The skills the server listed (io.modelcontextprotocol/skills). `total` counts every skill listed when `listed` holds
   * fewer. Absent for a server that doesn't declare the extension. `expiresAt` is fixed when the listing is fetched, because
   * the entry is saved again for other reasons. A private or already expired listing stays in the session that made it.
   */
  skills?: { listed: CachedSkill[]; total?: number; expiresAt?: number; cacheScope?: "public" | "private" };
  /**
   * Result shapes (field names and types, never values) seen from tools without an outputSchema,
   * keyed by original tool name. Dropped when the server config or that tool's description or input schema changes.
   */
  outputShapes?: Record<string, { source: "structuredContent" | "jsonText"; shape: unknown }>;
  /** Startup discovery failed for this config; the entry has no catalog. */
  discoveryFailed?: true;
  /**
   * An Executor server's app tools, in Executor's catalog order, up to `cap`. `total` counts every tool
   * the catalog had. `unavailableApps` names the apps Executor could not list, with Executor's reason.
   */
  executorApps?: {
    tools: CachedExecutorAppTool[];
    total: number;
    cap: number;
    fetchedAt: number;
    unavailableApps?: { name: string; reason?: string }[];
  };
  cachedAt: number;
  /**
   * The session directory this listing was made in, set only for servers that directory reaches
   * (MCP roots, or the spawn cwd of a stdio server without `cwd`).
   */
  listedIn?: string;
  /**
   * Per-directory listings, most recent first, once two directories got different listings.
   * The top-level fields mirror the most recent one, so adapters that ignore this keep working.
   */
  byDirectory?: Record<string, Omit<ServerCacheEntry, "listedIn" | "byDirectory">>;
}

export interface MetadataCache {
  version: number;
  servers: Record<string, ServerCacheEntry>;
}

export interface McpPanelCallbacks {
  reconnect: (serverName: string) => Promise<boolean>;
  canAuthenticate: (serverName: string) => boolean;
  authenticate: (serverName: string) => Promise<McpAuthResult>;
  getConnectionStatus: (serverName: string) => "connected" | "idle" | "failed" | "needs-auth" | "blocked" | "disabled";
  getFailureMessage?: (serverName: string) => string | null;
  refreshCacheAfterReconnect: (serverName: string) => ServerCacheEntry | null;
  /** Present when Pi's built-in MCP has sign-ins the adapter can import. */
  importPiSignIns?: () => { imported: string[]; failed: { server: string; error: string }[] };
}

export interface McpPanelResult {
  changes: Map<string, true | string[] | false>;
  /** Servers whose disabled flag changed during the panel session (name → new disabled state). */
  disabledChanges: Map<string, boolean>;
  cancelled: boolean;
}

/**
 * Get server prefix based on tool prefix mode.
 */
function sanitizeServerPrefix(serverName: string, preserveProviderValid = true): string {
  const validCharacters = preserveProviderValid ? /^[A-Za-z0-9_-]$/ : /^[A-Za-z0-9]$/;
  return Array.from(serverName, char =>
    validCharacters.test(char) ? char : `_${char.codePointAt(0)!.toString(16)}_`,
  ).join("");
}

export function getServerPrefix(
  serverName: string,
  mode: ToolPrefix
): string {
  if (mode === "none") return "";
  if (mode === "short") {
    let short = sanitizeServerPrefix(serverName.replace(/-?mcp$/i, ""));
    if (!short) short = "mcp";
    return short;
  }
  if (mode === "mcp") return `mcp__${sanitizeServerPrefix(serverName)}`;
  return sanitizeServerPrefix(serverName);
}

/**
 * Provider tool names are limited to 64 characters (OpenAI, Anthropic, Bedrock); one name over
 * the limit makes the provider reject the whole request.
 * @internal
 */
export const MAX_TOOL_NAME_LENGTH = 64;

/**
 * `name` cut to fit {@link MAX_TOOL_NAME_LENGTH} with an 8-hex hash of `hashInput` appended.
 * @internal
 */
export function hashedToolName(name: string, hashInput: string): string {
  const hash = createHash("sha256").update(hashInput).digest("hex").slice(0, 8);
  return `${name.slice(0, MAX_TOOL_NAME_LENGTH - hash.length - 1)}_${hash}`;
}

/**
 * A tool name with server prefix before {@link formatToolName} fits it to the length limit.
 * @internal
 */
export function joinToolName(toolName: string, serverName: string, prefix: ToolPrefix): string {
  const p = getServerPrefix(serverName, prefix);
  const sanitized = toolName.replace(/\./g, "_");
  if (p && sanitized.startsWith(`${p}_`) && sanitized.length > p.length + 1) {
    return sanitized;
  }
  return p ? `${p}_${sanitized}` : sanitized;
}

// The hash covers the whole joined name, so two tools get the same shortened name only when their
// full names were already equal, which the collision checks already handle.
function fitToolName(name: string): string {
  return name.length <= MAX_TOOL_NAME_LENGTH ? name : hashedToolName(name, name);
}

/**
 * Format a tool name with server prefix. A name over 64 characters is cut and gets a hash of the
 * full name.
 */
export function formatToolName(
  toolName: string,
  serverName: string,
  prefix: ToolPrefix
): string {
  return fitToolName(joinToolName(toolName, serverName, prefix));
}

export function resolveToolPrefix(
  definition?: Pick<ServerEntry, "toolPrefix">,
  globalPrefix?: ToolPrefix,
): ToolPrefix {
  return definition?.toolPrefix ?? globalPrefix ?? "server";
}

/** A canonical name has an owner only when exactly one eligible entry produces it. */
export function resolveUniqueNameOwnership<T>(
  entries: readonly T[],
  getName: (entry: T) => string,
): { unique: T[]; collisions: Map<string, T[]> } {
  const owners = new Map<string, T[]>();
  for (const entry of entries) {
    const name = getName(entry);
    const named = owners.get(name) ?? [];
    named.push(entry);
    owners.set(name, named);
  }
  const collisions = new Map([...owners].filter(([, named]) => named.length > 1));
  return {
    unique: entries.filter((entry) => !collisions.has(getName(entry))),
    collisions,
  };
}

/**
 * Resolve a configured MCP server name from a prefixed tool name.
 *
 * When the proxy tool is addressed with a fully-qualified name such as
 * `searxng_searxng_web_search`, downstream policy systems (for example a
 * permission gate) need to recover the owning server so they can evaluate
 * server-scoped rules against the bare server name. This performs the inverse
 * of {@link getServerPrefix}: it finds the longest configured server prefix
 * that the tool name starts with and returns that server's name.
 *
 * @param toolName - the tool name as passed to the proxy `mcp({ tool })` call.
 * @param serverNames - the configured MCP server names (keys of `mcpServers`).
 * @param prefix - the active tool-prefix mode.
 * @returns the resolved server name, or `undefined` when no prefix matches or
 *   the prefix mode is `"none"`.
 */
export function resolveServerFromToolName(
  toolName: string,
  serverNames: Iterable<string>,
  prefix: ToolPrefix,
): string | undefined {
  if (prefix === "none") return undefined;
  // formatToolName keeps the first 55 characters of a name it cuts, so a server prefix longer than
  // that survives only as a fragment and the full-prefix test below can't see it.
  const keptLength = MAX_TOOL_NAME_LENGTH - 9;
  const isCut = toolName.length === MAX_TOOL_NAME_LENGTH && /_[0-9a-f]{8}$/.test(toolName);
  const candidates: { name: string; prefix: string }[] = [];
  const cutPrefixOwners: string[] = [];
  for (const name of serverNames) {
    const p = getServerPrefix(name, prefix);
    if (p && toolName.startsWith(p + "_")) candidates.push({ name, prefix: p });
    else if (p && isCut && p.length + 1 > keptLength && p.startsWith(toolName.slice(0, keptLength))) cutPrefixOwners.push(name);
  }
  // Fail safe like the ambiguous case below: a cut prefix can't tell its server apart from another match.
  if (cutPrefixOwners.length > 0) return candidates.length === 0 && cutPrefixOwners.length === 1 ? cutPrefixOwners[0] : undefined;
  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => b.prefix.length - a.prefix.length);
  const best = candidates[0];
  // Fail safe: short mode can intentionally map names such as foo and foo-mcp
  // to the same prefix. Return undefined so a downstream permission gate uses
  // its existing wildcard path rather than enforcing a rule against the wrong server.
  if (candidates.some((c) => c.prefix === best!.prefix && c.name !== best!.name)) {
    return undefined;
  }
  return best?.name;
}

export function sanitizePromptName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^[_-]+|[_-]+$/g, "");
  if (!cleaned) return "prompt";
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

export function formatPromptCommandName(
  promptName: string,
  serverName: string,
  prefix: ToolPrefix,
): string {
  const serverPart = getServerPrefix(serverName, prefix) || sanitizeServerPrefix(serverName) || "server";
  return `mcp__${serverPart}__${sanitizePromptName(promptName)}`;
}

function getLegacyServerPrefix(serverName: string, mode: ToolPrefix): string {
  if (mode === "none") return "";
  if (mode === "short") return sanitizeServerPrefix(serverName.replace(/-?mcp$/i, ""), false) || "mcp";
  if (mode === "mcp") return `mcp__${sanitizeServerPrefix(serverName, false)}`;
  return sanitizeServerPrefix(serverName, false);
}

function formatLegacyToolName(toolName: string, serverName: string, prefix: ToolPrefix): string {
  const serverPrefix = getLegacyServerPrefix(serverName, prefix);
  const sanitizedToolName = toolName.replace(/[.-]/g, "_");
  return serverPrefix ? `${serverPrefix}_${sanitizedToolName}` : sanitizedToolName;
}

export function getToolNameCandidates(toolName: string, serverName: string, prefix: ToolPrefix, includeLegacy = true): Set<string> {
  const candidates = new Set<string>([toolName]);
  for (const mode of [prefix, "server", "short", "mcp"] as const) {
    const joined = joinToolName(toolName, serverName, mode);
    // A name cut to fit the limit still matches a selector or call that uses its full name.
    candidates.add(joined);
    candidates.add(fitToolName(joined));
  }
  if (includeLegacy) {
    const legacyToolName = toolName.replace(/-/g, "_");
    candidates.add(legacyToolName);
    for (const mode of [prefix, "server", "short", "mcp"] as const) {
      const legacyJoined = joinToolName(legacyToolName, serverName, mode);
      const joined = joinToolName(toolName, serverName, mode);
      candidates.add(legacyJoined);
      candidates.add(fitToolName(legacyJoined));
      candidates.add(formatLegacyToolName(toolName, serverName, mode));
      candidates.add(joined.replace(/-/g, "_"));
      candidates.add(fitToolName(joined).replace(/-/g, "_"));
    }
  }
  return candidates;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

export interface ToolSelectorCandidateIndex {
  readonly allCurrentCandidates: ReadonlySet<string>;
  readonly matchingCountByPattern: Map<string, number>;
  readonly matcherByPattern: Map<string, RegExp>;
  readonly additionalCurrentCandidatesByToolName?: ReadonlyMap<string, ReadonlySet<string>>;
}

export function createToolSelectorCandidateIndex(
  allCurrentCandidates: Set<string>,
  additionalCurrentCandidatesByToolName?: ReadonlyMap<string, ReadonlySet<string>>,
): ToolSelectorCandidateIndex {
  return {
    allCurrentCandidates,
    matchingCountByPattern: new Map<string, number>(),
    matcherByPattern: new Map<string, RegExp>(),
    ...(additionalCurrentCandidatesByToolName ? { additionalCurrentCandidatesByToolName } : {}),
  };
}

export function matchesToolPattern(candidates: Set<string>, patterns?: unknown): boolean {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;

  for (const pattern of patterns) {
    if (typeof pattern !== "string") continue;
    if (!pattern.includes("*") && !pattern.includes("?") && candidates.has(pattern)) {
      return true;
    }
    if ((pattern.includes("*") || pattern.includes("?")) && [...candidates].some(candidate => globToRegExp(pattern).test(candidate))) {
      return true;
    }
  }

  return false;
}

export type ToolSelectorCandidateContext = Set<string> | ToolSelectorCandidateIndex;

function indexHasOtherCurrentMatch(
  index: ToolSelectorCandidateIndex,
  toolName: string,
  currentCandidates: Set<string>,
  pattern: string,
): boolean {
  const additionalCandidates = index.additionalCurrentCandidatesByToolName?.get(toolName);
  const hasCandidate = (candidate: string): boolean =>
    index.allCurrentCandidates.has(candidate) || additionalCandidates?.has(candidate) === true;
  const isGlob = pattern.includes("*") || pattern.includes("?");
  if (!isGlob) {
    return hasCandidate(pattern) && !currentCandidates.has(pattern);
  }

  let matcher = index.matcherByPattern.get(pattern);
  if (!matcher) {
    matcher = globToRegExp(pattern);
    index.matcherByPattern.set(pattern, matcher);
  }
  let matchingCount = index.matchingCountByPattern.get(pattern);
  if (matchingCount === undefined) {
    matchingCount = 0;
    for (const candidate of index.allCurrentCandidates) {
      if (matcher.test(candidate)) matchingCount++;
    }
    index.matchingCountByPattern.set(pattern, matchingCount);
  }

  let totalMatchingCount = matchingCount;
  if (additionalCandidates) {
    for (const candidate of additionalCandidates) {
      if (!index.allCurrentCandidates.has(candidate) && matcher.test(candidate)) totalMatchingCount++;
    }
  }
  if (totalMatchingCount === 0) return false;

  let currentMatchingCount = 0;
  for (const candidate of currentCandidates) {
    if (hasCandidate(candidate) && matcher.test(candidate)) currentMatchingCount++;
  }
  return totalMatchingCount > currentMatchingCount;
}

function matchesToolSelector(
  toolName: string,
  serverName: string,
  prefix: ToolPrefix,
  patterns: unknown,
  otherCurrentCandidates?: ToolSelectorCandidateContext,
): boolean {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const currentCandidates = getToolNameCandidates(toolName, serverName, prefix, false);
  if (matchesToolPattern(currentCandidates, patterns)) return true;
  if (!otherCurrentCandidates) return matchesToolPattern(getToolNameCandidates(toolName, serverName, prefix), patterns);
  const legacyCandidates = getToolNameCandidates(toolName, serverName, prefix);
  for (const candidate of currentCandidates) legacyCandidates.delete(candidate);
  return patterns.some(pattern => {
    if (typeof pattern !== "string" || !matchesToolPattern(legacyCandidates, [pattern])) return false;
    const hasCollision = otherCurrentCandidates instanceof Set
      ? matchesToolPattern(otherCurrentCandidates, [pattern])
      : indexHasOtherCurrentMatch(otherCurrentCandidates, toolName, currentCandidates, pattern);
    return !hasCollision;
  });
}

export function isToolIncluded(
  toolName: string,
  serverName: string,
  prefix: ToolPrefix,
  includeTools?: unknown,
  otherCurrentCandidates?: ToolSelectorCandidateContext,
): boolean {
  if (!Array.isArray(includeTools) || includeTools.length === 0) return true;
  return matchesToolSelector(toolName, serverName, prefix, includeTools, otherCurrentCandidates);
}

export function isToolExcluded(
  toolName: string,
  serverName: string,
  prefix: ToolPrefix,
  excludeTools?: unknown,
  otherCurrentCandidates?: ToolSelectorCandidateContext,
): boolean {
  return matchesToolSelector(toolName, serverName, prefix, excludeTools, otherCurrentCandidates);
}

export function isToolAllowed(
  toolName: string,
  serverName: string,
  prefix: ToolPrefix,
  includeTools?: unknown,
  excludeTools?: unknown,
  otherCurrentCandidates?: ToolSelectorCandidateContext,
): boolean {
  return isToolIncluded(toolName, serverName, prefix, includeTools, otherCurrentCandidates)
    && !isToolExcluded(toolName, serverName, prefix, excludeTools, otherCurrentCandidates);
}
