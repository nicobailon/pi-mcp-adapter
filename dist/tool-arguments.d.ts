import type { MetadataCache } from "./metadata-cache.ts";
import { type McpTool, type ServerEntry } from "./types.ts";
type ToolArguments = Record<string, unknown> | undefined;
export type BoundArguments = {
    ok: true;
    bound: Record<string, unknown>;
} | {
    ok: false;
    message: string;
};
/** The schema the model sees: the input schema without the `toolArguments` keys the tool takes. */
export declare function hideBoundArguments(inputSchema: unknown, toolArguments: ToolArguments): unknown;
/**
 * The values a call of `toolName` sends for its server's `toolArguments`, worked out from the tool as
 * the connected server lists it now. A value whose environment variable is unset refuses the call:
 * the key is hidden from the model, so an empty string sent in its place could never be corrected.
 */
export declare function bindToolArguments(serverName: string, toolArguments: ToolArguments, liveTools: readonly McpTool[], toolName: string): BoundArguments;
/** The arguments a call sends: the caller's, with bound values winning. */
export declare function withBoundArguments(args: Record<string, unknown>, bound: Record<string, unknown>): Record<string, unknown>;
/**
 * The caller's arguments as a check against the model-facing `schema` should see them: without the
 * `toolArguments` keys that schema hides, so a caller that still sends one isn't refused.
 */
export declare function withoutHiddenArguments<T>(args: T, schema: unknown, toolArguments: ToolArguments): T;
/** One line per cached tool of an enabled server whose input schema mentions a `toolArguments` key but is not simple enough to bind it. */
export declare function toolArgumentIssues(servers: Record<string, ServerEntry>, cache: MetadataCache | null): string[];
export {};
