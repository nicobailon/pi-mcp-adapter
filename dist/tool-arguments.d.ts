export type ToolArgumentBinding = {
    ok: true;
    schema: unknown;
    bound: Record<string, unknown>;
} | {
    ok: false;
    reason: string;
};
/**
 * Applies a server's `toolArguments` to one tool's input schema. `schema` is what the model sees:
 * the input schema without the bound properties. `bound` holds the values every call sends, only
 * for keys this tool declares, so a tool that doesn't take the key isn't sent it. When a bound
 * key is also used by a composed or conditional part of the schema, the projected schema could
 * not accept the call, so the binding is refused and the caller keeps the raw schema.
 */
export declare function bindToolArguments(inputSchema: unknown, toolArguments: Record<string, unknown> | undefined, environment?: NodeJS.ProcessEnv): ToolArgumentBinding;
/** The input schema the model sees for a server's tool: without its bound keys, or unchanged when the binding is refused. */
export declare function modelInputSchema(inputSchema: unknown, toolArguments: Record<string, unknown> | undefined): unknown;
/** The arguments a call sends: the caller's, with bound values winning. */
export declare function withBoundArguments(args: Record<string, unknown>, bound: Record<string, unknown>): Record<string, unknown>;
