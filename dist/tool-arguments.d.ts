import type { MetadataCache } from "./metadata-cache.ts";
import { type ServerEntry } from "./types.ts";
/**
 * One tool's input schema under its server's `toolArguments`. `schema` is what the model sees: the
 * input schema without `keys`, the bound keys this tool declares, so a tool that doesn't take a key
 * isn't sent it. When a bound key is also used by a composed or conditional part of the schema,
 * the projected schema could not accept the call, so the binding is `refused`: the tool keeps its
 * raw schema and binds nothing.
 */
export interface ToolSchemaProjection {
    schema: unknown;
    keys: string[];
    refused?: string;
}
export type BoundArguments = {
    ok: true;
    bound: Record<string, unknown>;
} | {
    ok: false;
    message: string;
};
export declare function projectToolSchema(inputSchema: unknown, toolArguments: Record<string, unknown> | undefined): ToolSchemaProjection;
/** The `inputSchema` and `boundArguments` fields of a server tool's metadata or direct spec. */
export declare function projectedSchemaFields(inputSchema: unknown, toolArguments: Record<string, unknown> | undefined): {
    inputSchema?: unknown;
    boundArguments?: string[];
};
/**
 * The values a call sends for a tool's bound `keys`, read from the server's config at call time.
 * A value whose environment variable is unset refuses the call: the key is hidden from the model,
 * so an empty string sent in its place could never be corrected.
 */
export declare function resolveBoundArguments(serverName: string, toolArguments: Record<string, unknown> | undefined, keys: readonly string[] | undefined, environment?: NodeJS.ProcessEnv): BoundArguments;
/** The arguments a call sends: the caller's, with bound values winning. */
export declare function withBoundArguments(args: Record<string, unknown>, bound: Record<string, unknown>): Record<string, unknown>;
/** The arguments as the model-facing schema sees them: without the bound keys. */
export declare function withoutBoundKeys(args: Record<string, unknown>, keys: readonly string[] | undefined): Record<string, unknown>;
/** One line per enabled server tool whose binding is refused, for the operator. */
export declare function toolArgumentIssues(servers: Record<string, ServerEntry>, cache: MetadataCache | null): string[];
