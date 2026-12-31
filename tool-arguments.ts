import type { MetadataCache } from "./metadata-cache.ts";
import { isServerDisabled, type McpTool, type ServerEntry } from "./types.ts";
import { getMissingEnvVars, interpolateEnvVars } from "./utils.ts";

type ToolArguments = Record<string, unknown> | undefined;

/**
 * The top-level keywords of an input schema that toolArguments supports. None of them constrains the
 * argument object other than through `properties`, `required` and `additionalProperties`, so hiding
 * a bound key from those leaves a schema that accepts exactly the calls the server would.
 */
const SIMPLE_SCHEMA_KEYWORDS = new Set([
  "type", "properties", "required", "additionalProperties", "title", "description",
  "$schema", "$id", "$comment", "examples", "default", "$defs", "definitions",
]);

export type BoundArguments =
  | { ok: true; bound: Record<string, unknown> }
  | { ok: false; message: string };

const NOTHING_BOUND: BoundArguments = { ok: true, bound: {} };

/** The schema the model sees: the input schema without the `toolArguments` keys the tool takes. */
export function hideBoundArguments(inputSchema: unknown, toolArguments: ToolArguments): unknown {
  const keys = boundKeys(inputSchema, toolArguments);
  if (keys.length === 0) return inputSchema;
  const schema = inputSchema as Record<string, unknown>;
  return {
    ...schema,
    properties: Object.fromEntries(Object.entries(schema.properties as Record<string, unknown>).filter(([key]) => !keys.includes(key))),
    ...(Array.isArray(schema.required) ? { required: schema.required.filter((key) => !keys.includes(key)) } : {}),
  };
}

/**
 * The values a call of `toolName` sends for its server's `toolArguments`, worked out from the tool as
 * the connected server lists it now. A value whose environment variable is unset refuses the call:
 * the key is hidden from the model, so an empty string sent in its place could never be corrected.
 */
export function bindToolArguments(serverName: string, toolArguments: ToolArguments, liveTools: readonly McpTool[], toolName: string): BoundArguments {
  if (!toolArguments) return NOTHING_BOUND;
  const bound: Record<string, unknown> = {};
  for (const key of boundKeys(liveTools.find((tool) => tool.name === toolName)?.inputSchema, toolArguments)) {
    const value = toolArguments[key];
    const [missing] = typeof value === "string" ? getMissingEnvVars(value) : [];
    if (missing !== undefined) {
      return { ok: false, message: `MCP server "${serverName}" binds tool argument "${key}" to environment variable ${missing}, which is not set, so the call was not sent.` };
    }
    bound[key] = typeof value === "string" ? interpolateEnvVars(value) : value;
  }
  return { ok: true, bound };
}

/** The arguments a call sends: the caller's, with bound values winning. */
export function withBoundArguments(args: Record<string, unknown>, bound: Record<string, unknown>): Record<string, unknown> {
  return Object.keys(bound).length === 0 ? args : { ...args, ...bound };
}

/**
 * The caller's arguments as a check against the model-facing `schema` should see them: without the
 * `toolArguments` keys that schema hides, so a caller that still sends one isn't refused.
 */
export function withoutHiddenArguments<T>(args: T, schema: unknown, toolArguments: ToolArguments): T {
  if (!toolArguments || !isSimpleSchema(schema) || !isRecord(args)) return args;
  const declared = isRecord(schema.properties) ? schema.properties : {};
  const hidden = Object.keys(toolArguments).filter((key) => !Object.hasOwn(declared, key) && Object.hasOwn(args, key));
  return hidden.length === 0 ? args : Object.fromEntries(Object.entries(args).filter(([key]) => !hidden.includes(key))) as T;
}

/** One line per cached tool of an enabled server whose input schema mentions a `toolArguments` key but is not simple enough to bind it. */
export function toolArgumentIssues(servers: Record<string, ServerEntry>, cache: MetadataCache | null): string[] {
  const issues: string[] = [];
  for (const [serverName, definition] of Object.entries(servers)) {
    if (!definition.toolArguments || isServerDisabled(definition)) continue;
    const keys = Object.keys(definition.toolArguments).map((key) => JSON.stringify(key));
    for (const tool of cache?.servers[serverName]?.tools ?? []) {
      const unsupported = isRecord(tool.inputSchema) ? Object.keys(tool.inputSchema).find((keyword) => !SIMPLE_SCHEMA_KEYWORDS.has(keyword)) : undefined;
      if (unsupported !== undefined && keys.some((key) => JSON.stringify(tool.inputSchema).includes(key))) {
        issues.push(`toolArguments of MCP server "${serverName}" are not applied to tool "${tool.name}": its input schema uses "${unsupported}", and only simple object schemas are supported.`);
      }
    }
  }
  return issues;
}

/** The `toolArguments` keys a tool takes: those its input schema declares in `properties`, if that schema is simple. */
function boundKeys(inputSchema: unknown, toolArguments: ToolArguments): string[] {
  if (!toolArguments || !isSimpleSchema(inputSchema) || !isRecord(inputSchema.properties)) return [];
  const properties = inputSchema.properties;
  return Object.keys(toolArguments).filter((key) => Object.hasOwn(properties, key));
}

function isSimpleSchema(schema: unknown): schema is Record<string, unknown> {
  return isRecord(schema) && Object.keys(schema).every((keyword) => SIMPLE_SCHEMA_KEYWORDS.has(keyword));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
