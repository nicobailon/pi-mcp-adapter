import { describe, expect, it } from "vitest";
import { createMcpPanel } from "../mcp-panel.ts";
import { computeServerHash, type MetadataCache } from "../metadata-cache.ts";
import type { CachedSkill, McpConfig, McpPanelResult } from "../types.ts";

type Listing = { skills: CachedSkill[]; total: number } | undefined;
const config: McpConfig = { mcpServers: { demo: { command: "demo" }, plain: { command: "plain" } } };
const cache: MetadataCache = { version: 1, servers: Object.fromEntries(Object.entries(config.mcpServers).map(([name, definition]) => [name, {
  configHash: computeServerHash(definition), cachedAt: Date.now(), tools: [{ name: "run", description: "Run it" }], resources: [],
}])) };
const skill = (name: string, uri = `skill://${name}/SKILL.md`): CachedSkill => ({ uri, name, description: "Does it" });
const listing = (names: string[], total = names.length): Listing => ({ skills: names.map(name => skill(name)), total });
const open = (getListing: () => Listing, done: (result: McpPanelResult) => void = () => {}) => createMcpPanel(config, cache, new Map(), {
  reconnect: async () => true, canAuthenticate: () => false, authenticate: async () => ({ ok: false }),
  getConnectionStatus: () => "connected", refreshCacheAfterReconnect: () => cache.servers.demo!,
}, { requestRender() {} }, done, { skills: name => name === "demo" ? getListing() : undefined });
const view = (panel: ReturnType<typeof open>, width: number) => panel.render(width).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
const skillsRow = (panel: ReturnType<typeof open>, width: number) => view(panel, width).match(/Skills: [^│]*/)?.[0].trim();

describe("MCP panel skills", () => {
  it("shows an expanded server's skills, cut to the width, with the command that loads one, and a reconnect's listing", async () => {
    let current = listing(["lint", "code-review", "deploy"]);
    const panel = open(() => current);
    expect(view(panel, 100)).not.toContain("Skills:");
    panel.handleInput("\r");
    expect(skillsRow(panel, 100)).toBe("Skills: lint, code-review, deploy  /mcp-skill demo <skill>");
    expect(skillsRow(panel, 60)).toBe("Skills: lint and 2 more  /mcp-skill demo <skill>");
    current = listing(Array.from({ length: 30 }, (_, index) => `s${index}`), 1200);
    panel.handleInput("\x12");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(skillsRow(panel, 60)).toBe("Skills: s0, s1 and 1198 more  /mcp-skill demo <skill>");
    current = listing(["a-name-too-long-for-sixty-columns"]);
    panel.handleInput("\x12");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(skillsRow(panel, 60)).toBe("Skills: 1  /mcp-skill demo <skill>");
    current = listing(["code-review", "lint"]);
    panel.handleInput("\x12");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(skillsRow(panel, 60)).toBe("Skills: code-review, lint  /mcp-skill demo <skill>");
    panel.dispose();
  });

  it("sanitizes names and shows a name two skills share once with the count", () => {
    const panel = open(() => ({ skills: [skill("review", "skill://a/review/SKILL.md"), skill("review", "skill://b/review/SKILL.md"), skill("bad\x1b[31m\nname")], total: 3 }));
    panel.handleInput("\r");
    expect(skillsRow(panel, 100)).toBe("Skills: review ×2, bad name  /mcp-skill demo <skill>");
    panel.dispose();
  });

  it("renders a server without skills, and every collapsed row, as without skills", () => {
    for (const width of [60, 100]) {
      const [withSkills, empty, none] = [listing(["code-review"]), listing([]), undefined].map(current => open(() => current));
      expect(view(withSkills!, width)).toBe(view(none!, width));
      empty!.handleInput("\r");
      none!.handleInput("\r");
      expect(view(empty!, width)).toBe(view(none!, width));
      for (const panel of [withSkills, empty, none]) panel!.dispose();
    }
  });

  it("leaves cursor movement and Save as they are", () => {
    const results: McpPanelResult[] = [];
    for (const current of [listing(["code-review"]), undefined]) {
      const panel = open(() => current, result => results.push(result));
      for (const key of ["\r", "\x1b[B", " "]) panel.handleInput(key);
      expect(view(panel, 100)).toMatch(/▸ ● run/);
      panel.handleInput("\x13");
    }
    expect(results[0]).toEqual(results[1]);
    expect([...results[0]!.changes]).toEqual([["demo", true]]);
  });
});
