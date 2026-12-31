import { interpolateEnvVars } from "./utils.ts";

/** Keywords that can add, require, or condition a property outside the top-level `properties`/`required`. */
const COMPOSITION_KEYWORDS = ["allOf", "anyOf", "oneOf", "not", "if", "then", "else", "dependentRequired", "dependentSchemas", "dependencies"];
/** Keywords whose value is a subschema (or a list of them) that applies to the same object. */
const SUBSCHEMA_KEYWORDS = ["allOf", "anyOf", "oneOf", "not", "if", "then", "else"];

export type ToolArgumentBinding =
  | { ok: true; schema: unknown; bound: Record<string, unknown> }
  | { ok: false; reason: string };

type Projection =
  | { ok: true; schema: unknown; keys: string[] }
  | { ok: false; reason: string };

/**
 * Applies a server's `toolArguments` to one tool's input schema. `schema` is what the model sees:
 * the input schema without the bound properties. `bound` holds the values every call sends, only
 * for keys this tool declares, so a tool that doesn't take the key isn't sent it. When a bound
 * key is also used by a composed or conditional part of the schema, the projected schema could
 * not accept the call, so the binding is refused and the caller keeps the raw schema.
 */
export function bindToolArguments(
  inputSchema: unknown,
  toolArguments: Record<string, unknown> | undefined,
  environment: NodeJS.ProcessEnv = process.env,
): ToolArgumentBinding {
  const projection = project(inputSchema, toolArguments);
  if (!projection.ok) return projection;
  const bound = Object.fromEntries(projection.keys.map((key) => {
    const value = toolArguments?.[key];
    return [key, typeof value === "string" ? interpolateEnvVars(value, environment) : value];
  }));
  return { ok: true, schema: projection.schema, bound };
}

/** The input schema the model sees for a server's tool: without its bound keys, or unchanged when the binding is refused. */
export function modelInputSchema(inputSchema: unknown, toolArguments: Record<string, unknown> | undefined): unknown {
  const projection = project(inputSchema, toolArguments);
  return projection.ok ? projection.schema : inputSchema;
}

/** The arguments a call sends: the caller's, with bound values winning. */
export function withBoundArguments(args: Record<string, unknown>, bound: Record<string, unknown>): Record<string, unknown> {
  return Object.keys(bound).length === 0 ? args : { ...args, ...bound };
}

function project(inputSchema: unknown, toolArguments: Record<string, unknown> | undefined): Projection {
  const keys = Object.keys(toolArguments ?? {});
  if (keys.length === 0 || !isRecord(inputSchema)) return { ok: true, schema: inputSchema, keys: [] };

  // Only the composition keywords are checked; the top-level properties/required are what gets projected.
  const composed = Object.fromEntries(COMPOSITION_KEYWORDS.filter((keyword) => keyword in inputSchema).map((keyword) => [keyword, inputSchema[keyword]]));
  // A `$ref` can point at a definition that uses the key, so definitions are checked once one appears.
  const usesRef = "$ref" in inputSchema || containsRef(Object.values(composed));
  const definitions = usesRef ? [inputSchema.$defs, inputSchema.definitions].flatMap((defs) => isRecord(defs) ? Object.values(defs) : []) : [];
  const conflict = keys.find((key) => schemaUses(composed, key) || definitions.some((definition) => schemaUses(definition, key)));
  if (conflict !== undefined) {
    return { ok: false, reason: `the input schema uses "${conflict}" in a composed or conditional part, so it cannot be bound` };
  }

  const properties = isRecord(inputSchema.properties) ? inputSchema.properties : {};
  const required = Array.isArray(inputSchema.required) ? inputSchema.required : [];
  const applicable = keys.filter((key) => Object.hasOwn(properties, key) || required.includes(key));
  if (applicable.length === 0) return { ok: true, schema: inputSchema, keys: [] };

  const projected: Record<string, unknown> = { ...inputSchema };
  if (isRecord(inputSchema.properties)) {
    projected.properties = Object.fromEntries(Object.entries(properties).filter(([key]) => !applicable.includes(key)));
  }
  if (Array.isArray(inputSchema.required)) {
    projected.required = required.filter((key) => !applicable.includes(key));
  }
  return { ok: true, schema: projected, keys: applicable };
}

/**
 * Whether a schema for the tool's argument object declares, requires, or conditions on `key`.
 * Other arguments' own schemas (nested properties, enum values) are not this object's keys, so
 * they are not searched.
 */
function schemaUses(node: unknown, key: string): boolean {
  if (Array.isArray(node)) return node.some((item) => schemaUses(item, key));
  if (!isRecord(node)) return false;
  if (isRecord(node.properties) && Object.hasOwn(node.properties, key)) return true;
  if (Array.isArray(node.required) && node.required.includes(key)) return true;
  for (const keyword of ["dependentRequired", "dependentSchemas", "dependencies"]) {
    const map = node[keyword];
    if (!isRecord(map)) continue;
    if (Object.hasOwn(map, key)) return true;
    for (const value of Object.values(map)) {
      if (Array.isArray(value) ? value.includes(key) : schemaUses(value, key)) return true;
    }
  }
  return SUBSCHEMA_KEYWORDS.some((keyword) => schemaUses(node[keyword], key));
}

function containsRef(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(containsRef);
  if (!isRecord(node)) return false;
  return "$ref" in node || Object.values(node).some(containsRef);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
