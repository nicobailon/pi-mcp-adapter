// How skills text reaches the model. Kept apart from mcp-skills.ts so that showing a cached listing doesn't load the SDK's skills module.

const MAX_QUOTED = 200;

// Server text reaches the model inside a tag that names the server, or through this: quoted, on one line, without control
// characters, and cut, so it can't add lines or speak as the adapter. A value the caller passed is quoted the same way,
// because the model may have copied it from server text.
export function quote(value: string): string {
  return JSON.stringify(oneLine(value));
}

export function oneLine(value: string): string {
  const line = value.replace(/[\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
  return line.length > MAX_QUOTED ? `${line.slice(0, MAX_QUOTED)}…` : line;
}

// Nothing the server wrote, its URI included, may close the tag and pose as text outside it. Escaping every
// `</mcp-skill` also covers `</mcp-skill-file` and `</mcp-skills`.
export function tagged(tag: "mcp-skill" | "mcp-skill-file" | "mcp-skills", content: string): string {
  return `${content.replace(/<\s*\/\s*mcp-skill/gi, "<\\/mcp-skill")}\n</${tag}>`;
}

/** One line per skill. A name two skills of `listing` share is shown with each URI, the only thing that tells them apart. */
export function skillLines(skills: ReadonlyArray<{ uri: string; name: string; description: string }>, listing = skills): string[] {
  const named = new Map<string, number>();
  for (const { name } of listing) named.set(name, (named.get(name) ?? 0) + 1);
  return skills.map(({ uri, name, description }) => `- ${oneLine(name)}${named.get(name)! > 1 ? ` (${oneLine(uri)})` : ""}: ${oneLine(description)}`);
}

export function loadSkillHint(serverName: string): string {
  return `Only the user can load a skill: ask them to run /mcp-skill ${serverName} <skill name or URI>.`;
}
