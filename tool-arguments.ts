import type { MetadataCache } from "./metadata-cache.ts";
import { isServerDisabled, type ServerEntry } from "./types.ts";
import { getMissingEnvVars, interpolateEnvVars } from "./utils.ts";

/** Keywords whose value is a subschema (or a list of them) that applies to the same object. */
const SUBSCHEMA_KEYWORDS = ["allOf", "anyOf", "oneOf", "not", "if", "then", "else"];
/** Keywords that require or condition on a property by name. */
const DEPENDENCY_KEYWORDS = ["dependentRequired", "dependentSchemas", "dependencies"];
/** Keywords that can name a property of the object outside the top-level `properties`/`required`. */
const COMPOSITION_KEYWORDS = [...SUBSCHEMA_KEYWORDS, ...DEPENDENCY_KEYWORDS, "const", "enum"];
/** Keywords that constrain every property of the object, or their number, without naming any. */
const UNNAMED_KEYWORDS = ["minProperties", "maxProperties", "additionalProperties", "unevaluatedProperties", "patternProperties", "propertyNames"];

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

export type BoundArguments =
  | { ok: true; bound: Record<string, unknown> }
  | { ok: false; message: string };

export function projectToolSchema(inputSchema: unknown, toolArguments: Record<string, unknown> | undefined): ToolSchemaProjection {
  const keys = Object.keys(toolArguments ?? {});
  if (keys.length === 0 || !isRecord(inputSchema)) return { schema: inputSchema, keys: [] };

  // Only the composition keywords are checked; the top-level properties/required are what gets projected.
  const composed = Object.fromEntries(COMPOSITION_KEYWORDS.filter((keyword) => keyword in inputSchema).map((keyword) => [keyword, inputSchema[keyword]]));
  // A `$ref` can point at a definition that uses the key, so definitions are checked once one appears.
  const usesRef = "$ref" in inputSchema || containsRef(Object.values(composed));
  const definitions = usesRef ? [inputSchema.$defs, inputSchema.definitions].flatMap((defs) => isRecord(defs) ? Object.values(defs) : []) : [];
  const parts = [composed, ...definitions].flatMap(sameObjectSchemas);
  const conflict = keys.find((key) => parts.some((part) => namesKey(part, key)));
  if (conflict !== undefined) {
    return { schema: inputSchema, keys: [], refused: `its input schema uses "${conflict}" in a composed or conditional part` };
  }

  const properties = isRecord(inputSchema.properties) ? inputSchema.properties : {};
  const required = Array.isArray(inputSchema.required) ? inputSchema.required : [];
  const applicable = keys.filter((key) => Object.hasOwn(properties, key) || required.includes(key));
  if (applicable.length === 0) return { schema: inputSchema, keys: [] };
  // At the top level these hold without the bound keys, once the counts are adjusted below. In a
  // composed part, taking a key out of the object can turn a match into a mismatch.
  if (parts.some((part) => UNNAMED_KEYWORDS.some((keyword) => keyword in part && part[keyword] !== true))) {
    return { schema: inputSchema, keys: [], refused: "a composed or conditional part of its input schema limits which arguments it takes" };
  }

  const projected: Record<string, unknown> = { ...inputSchema };
  if (isRecord(inputSchema.properties)) {
    projected.properties = Object.fromEntries(Object.entries(properties).filter(([key]) => !applicable.includes(key)));
  }
  if (Array.isArray(inputSchema.required)) {
    projected.required = required.filter((key) => !applicable.includes(key));
  }
  // The bound keys are always sent, so the caller's share of a property count is smaller by that many.
  for (const limit of ["minProperties", "maxProperties"]) {
    const count = inputSchema[limit];
    if (typeof count === "number") projected[limit] = Math.max(0, count - applicable.length);
  }
  return { schema: projected, keys: applicable };
}

/** The `inputSchema` and `boundArguments` fields of a server tool's metadata or direct spec. */
export function projectedSchemaFields(
  inputSchema: unknown,
  toolArguments: Record<string, unknown> | undefined,
): { inputSchema?: unknown; boundArguments?: string[] } {
  if (inputSchema === undefined) return {};
  const { schema, keys } = projectToolSchema(inputSchema, toolArguments);
  return keys.length > 0 ? { inputSchema: schema, boundArguments: keys } : { inputSchema: schema };
}

/**
 * The values a call sends for a tool's bound `keys`, read from the server's config at call time.
 * A value whose environment variable is unset refuses the call: the key is hidden from the model,
 * so an empty string sent in its place could never be corrected.
 */
export function resolveBoundArguments(
  serverName: string,
  toolArguments: Record<string, unknown> | undefined,
  keys: readonly string[] | undefined,
): BoundArguments {
  const bound: Record<string, unknown> = {};
  for (const key of keys ?? []) {
    if (!toolArguments || !Object.hasOwn(toolArguments, key)) continue;
    const value = toolArguments[key];
    if (typeof value !== "string") {
      bound[key] = value;
      continue;
    }
    const [missing] = getMissingEnvVars(value);
    if (missing !== undefined) {
      return { ok: false, message: `MCP server "${serverName}" binds tool argument "${key}" to environment variable ${missing}, which is not set, so the call was not sent.` };
    }
    bound[key] = interpolateEnvVars(value);
  }
  return { ok: true, bound };
}

/** The arguments a call sends: the caller's, with bound values winning. */
export function withBoundArguments(args: Record<string, unknown>, bound: Record<string, unknown>): Record<string, unknown> {
  return Object.keys(bound).length === 0 ? args : { ...args, ...bound };
}

/** The arguments as the model-facing schema sees them: without the bound keys. */
export function withoutBoundKeys(args: Record<string, unknown>, keys: readonly string[] | undefined): Record<string, unknown> {
  return keys && keys.length > 0 ? Object.fromEntries(Object.entries(args).filter(([key]) => !keys.includes(key))) : args;
}

/** One line per enabled server tool whose binding is refused, for the operator. */
export function toolArgumentIssues(servers: Record<string, ServerEntry>, cache: MetadataCache | null): string[] {
  const issues: string[] = [];
  for (const [serverName, definition] of Object.entries(servers)) {
    if (!definition.toolArguments || isServerDisabled(definition)) continue;
    for (const tool of cache?.servers[serverName]?.tools ?? []) {
      const { refused } = projectToolSchema(tool.inputSchema, definition.toolArguments);
      if (refused) issues.push(`toolArguments of MCP server "${serverName}" are not applied to tool "${tool.name}": ${refused}.`);
    }
  }
  return issues;
}

/**
 * A schema for the tool's argument object, and every schema inside it that applies to the same
 * object. Other arguments' own schemas (nested properties) are not searched.
 */
function sameObjectSchemas(node: unknown): Record<string, unknown>[] {
  if (Array.isArray(node)) return node.flatMap(sameObjectSchemas);
  if (!isRecord(node)) return [];
  const dependencies = DEPENDENCY_KEYWORDS.flatMap((keyword) => isRecord(node[keyword]) ? Object.values(node[keyword]) : []);
  return [node, ...[...SUBSCHEMA_KEYWORDS.map((keyword) => node[keyword]), ...dependencies.filter(isRecord)].flatMap(sameObjectSchemas)];
}

/** Whether one such schema declares, requires, or conditions on `key`, or fixes whole argument objects that contain it. */
function namesKey(schema: Record<string, unknown>, key: string): boolean {
  const objects = [schema.properties, schema.const, ...(Array.isArray(schema.enum) ? schema.enum : []), ...DEPENDENCY_KEYWORDS.map((keyword) => schema[keyword])];
  if (objects.some((object) => isRecord(object) && Object.hasOwn(object, key))) return true;
  const lists = [schema.required, ...DEPENDENCY_KEYWORDS.flatMap((keyword) => isRecord(schema[keyword]) ? Object.values(schema[keyword]) : [])];
  return lists.some((list) => Array.isArray(list) && list.includes(key));
}

function containsRef(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(containsRef);
  if (!isRecord(node)) return false;
  return "$ref" in node || Object.values(node).some(containsRef);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
