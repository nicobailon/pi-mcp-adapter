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

type SkillRow = { uri: string; name: string; description: string };

/**
 * One line per skill of `shown`. A name isn't enough to load a skill when two skills of the listing share it, or when the
 * listing holds fewer skills than the server's `total` and another one may, so those lines show the URI too.
 */
export function skillLines(listing: { skills: ReadonlyArray<SkillRow>; total: number }, shown = listing.skills): string[] {
  const named = new Map<string, number>();
  for (const { name } of listing.skills) named.set(name, (named.get(name) ?? 0) + 1);
  const cut = listing.skills.length < listing.total;
  return shown.map(({ uri, name, description }) => `- ${oneLine(name)}${cut || named.get(name)! > 1 ? ` (${oneLine(uri)})` : ""}: ${oneLine(description)}`);
}

/** How a skill is loaded: through the mcp tool when the model has it, else by the user's /mcp-skill. */
export function loadSkillHint(serverName: string, viaTool: boolean): string {
  if (!viaTool) return `To use one, ask the user to run /mcp-skill ${serverName} <skill name or URI>.`;
  return `If one fits the task, load it with mcp({ action: "skill", server: ${JSON.stringify(serverName)}, args: { skill: "<name or URI>" } }); the user is asked first.`;
}
