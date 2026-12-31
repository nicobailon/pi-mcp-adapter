import type { McpConfig, McpToolAnnotations, ServerEntry } from "./types.ts";
/** Check whether an HTTP server configuration permits OAuth. */
export declare function supportsOAuth(definition: ServerEntry): boolean;
export declare function stripUtf8Bom(raw: string): string;
export declare function parseJsonWithComments(raw: string): unknown;
/** Resolve a candidate only when its real path stays within the real root. */
export declare function resolveRealContainedPath(root: string, candidate: string, allowMissing?: boolean): string | null;
export declare function resolveContainedPath(root: string, candidate: string): string | null;
export declare function stableStringify(value: unknown): string;
export declare function openUrl(url: string, browser?: string): Promise<void>;
export declare function openPath(targetPath: string): Promise<void>;
export declare function parallelLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]>;
export declare function getConfigPathFromArgv(): string | undefined;
export declare function interpolateEnvVars(value: string): string;
export declare function interpolateEnvVars(value: string, environment: NodeJS.ProcessEnv): string;
export declare function getMissingEnvVars(value: string, environment?: NodeJS.ProcessEnv): string[];
export declare function toStringRecord(value: unknown): Record<string, string> | undefined;
export declare function interpolateEnvRecord(values: Record<string, string> | undefined, environment?: NodeJS.ProcessEnv): Record<string, string> | undefined;
/**
 * On Windows, the bash used to run `!command` values: Git Bash in its standard
 * install locations, then bash.exe on PATH (skipping the legacy WSL launcher),
 * as Pi does. Undefined elsewhere or when none is found, so callers keep the
 * platform default shell.
 */
export declare function getWindowsCommandBash(): string | undefined;
/**
 * Resolve a secret value, executing only a single leading `!` command marker.
 * `cwd` is the Pi session directory, so a relative path in the command reads the session's project.
 */
export declare function resolveCommandSecret(value: string, context: string, cwd?: string): string;
export declare function resolveCommandSecret(value: undefined, context: string, cwd?: string): undefined;
export declare function resolveCommandSecret(value: string | undefined, context: string, cwd?: string): string | undefined;
/** Resolve command markers in a configured record without mutating the input. */
export declare function resolveCommandSecretsRecord(values: Record<string, string> | undefined, context: (key: string) => string, cwd?: string): Record<string, string> | undefined;
export declare function resolveServerUrl(definition: Pick<ServerEntry, "url">, environment?: NodeJS.ProcessEnv): string | undefined;
export declare function resolveConfigPath(value: string | undefined, environment?: NodeJS.ProcessEnv): string | undefined;
/** Expand a leading home-directory marker without interpolating environment variables. */
export declare function expandHomePath(value: string | undefined): string | undefined;
export declare function resolveBearerToken(definition: Pick<ServerEntry, "bearerToken" | "bearerTokenEnv">, environment?: NodeJS.ProcessEnv): string | undefined;
/** Remove OSC control strings, including payloads that have no terminator. */
export declare function stripOscSequences(text: string): string;
export declare function sanitizeTerminalText(text: string): string;
/** Keep the full destination clickable when Pi wraps the visible label. */
export declare function terminalHyperlink(label: string, url: string): string;
export declare function formatTerminalError(error: unknown): string;
export declare function truncateAtWord(text: string, target: number): string;
/** Request `_meta` key that lets MCP servers correlate a call with the Pi tool call that made it. */
export declare const TOOL_CALL_ID_REQUEST_META_KEY = "pi-mcp-adapter/toolCallId";
export declare function withToolCallIdMeta(meta: Record<string, unknown> | undefined, toolCallId: string | undefined): Record<string, unknown> | undefined;
export declare function normalizeDirectToolInputSchema(schema: unknown): Record<string, unknown>;
export declare function normalizeToolArguments(value: unknown, context?: string): Record<string, unknown>;
export declare function formatAuthRequiredMessage(config: Pick<McpConfig, "settings" | "mcpServers">, serverName: string, defaultMessage: string): string;
/** Servers with `auth.provider` sign in through Pi, never through MCP OAuth. */
export declare function providerSignInMessage(serverName: string, provider: string): string;
/** Why a server must not receive its `auth.provider` token at `url`, or undefined when it may. */
export declare function providerAuthUrlError(url: string): string | undefined;
export declare function formatMcpStatus(config: Pick<McpConfig, "settings">, message: string): string | undefined;
export declare function formatMcpFooterStatus(config: Pick<McpConfig, "settings">, enabledCount: number, disabledCount: number, connectedCount: number): string | undefined;
/**
 * Extract the adapter-owned UI stream mode from tool metadata.
 */
export declare function extractToolUiStreamMode(toolMeta: Record<string, unknown> | undefined): "eager" | "stream-first" | undefined;
/**
 * Keep only the spec tool annotations with the right types. Server and cache
 * input is untrusted, so a malformed field is dropped instead of failing the tool list.
 */
export declare function extractToolAnnotations(annotations: unknown): McpToolAnnotations | undefined;
