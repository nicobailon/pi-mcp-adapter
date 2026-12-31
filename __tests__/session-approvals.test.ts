import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { McpExtensionState } from "../state.ts";
import { ConsentManager } from "../consent-manager.ts";
import {
  MCP_APPROVAL_CUSTOM_TYPE,
  computeToolArgumentsHash,
  computeToolDefinitionHash,
  createSessionApprovalWriter,
  getToolApprovalIdentity,
  makeToolApprovalKey,
  rememberToolApproval,
  restoreSessionApprovalState,
  rememberSkillRead,
  rememberSkillApproval,
  rememberSkillServer,
  skillApproval,
  skillReadsToAllow,
  type SessionApprovalEntry,
} from "../session-approvals.ts";

const tool = {
  originalName: "search",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
  },
  resourceUri: undefined,
  uiResourceUri: "ui://demo/search",
};

function createState(mode: "never" | "once-per-server" | "always" = "once-per-server", persist?: (entry: SessionApprovalEntry) => void): McpExtensionState {
  return {
    approvedToolCalls: new Map(),
    consentManager: new ConsentManager(mode, persist),
  } as unknown as McpExtensionState;
}

function custom(data: unknown): unknown {
  return { type: "custom", customType: MCP_APPROVAL_CUSTOM_TYPE, data };
}

describe("session approval persistence", () => {
  it("hashes normalized arguments and the effective tool definition deterministically", () => {
    expect(computeToolArgumentsHash({ query: "demo", options: { limit: 5, reverse: true } }))
      .toBe(computeToolArgumentsHash({ options: { reverse: true, limit: 5 }, query: "demo" }));
    expect(computeToolArgumentsHash({ query: "other" })).not.toBe(computeToolArgumentsHash({ query: "demo" }));

    const sameDefinition = {
      ...tool,
      inputSchema: { properties: { query: { type: "string" } }, type: "object" },
    };
    expect(computeToolDefinitionHash(tool)).toBe(computeToolDefinitionHash(sameDefinition));
    expect(computeToolDefinitionHash(tool)).not.toBe(computeToolDefinitionHash({
      ...tool,
      inputSchema: { type: "object", properties: { query: { type: "number" } } },
    }));
    expect(computeToolDefinitionHash(tool)).not.toBe(computeToolDefinitionHash({ ...tool, resourceUri: "mcp://demo/search" }));
    expect(computeToolDefinitionHash(tool)).not.toBe(computeToolDefinitionHash({ ...tool, uiResourceUri: "ui://demo/other" }));
  });

  it("writes only versioned names and hashes through the Pi custom-entry sink", () => {
    const appendEntry = vi.fn();
    const writer = createSessionApprovalWriter(appendEntry);
    const identity = getToolApprovalIdentity("demo", tool, { query: "private" });
    const record: SessionApprovalEntry = {
      version: 1,
      kind: "tool",
      decision: "allow_for_session",
      serverName: "demo",
      originalToolName: tool.originalName,
      definitionHash: identity.definitionHash,
      argsHash: identity.argsHash,
    };

    writer(record);

    expect(appendEntry).toHaveBeenCalledWith(MCP_APPROVAL_CUSTOM_TYPE, record);
  });

  it("restores only strict records from the active branch and does not re-emit them", () => {
    const appendEntry = vi.fn();
    const state = createState("once-per-server", (record) => appendEntry(MCP_APPROVAL_CUSTOM_TYPE, record));
    state.approvedToolCalls.set("stale", true);
    state.consentManager.registerDecision("stale-server", true);
    appendEntry.mockClear();

    const identity = getToolApprovalIdentity("demo", tool, { query: "safe" });
    const entries = [
      custom({
        version: 1,
        kind: "tool",
        decision: "allow_for_session",
        serverName: "demo",
        originalToolName: tool.originalName,
        definitionHash: identity.definitionHash,
        argsHash: identity.argsHash,
      }),
      custom({ version: 1, kind: "iframe", decision: "allow", serverName: "demo" }),
      custom({ version: 1, kind: "iframe", decision: "deny", serverName: "denied" }),
      custom({ version: 1, kind: "iframe", decision: "allow", serverName: "denied" }),
      custom({
        version: 1,
        kind: "tool",
        decision: "allow_for_session",
        serverName: "malformed",
        originalToolName: "search",
        definitionHash: identity.definitionHash,
        argsHash: identity.argsHash,
        rawArgs: { secret: "must not be accepted" },
      }),
      custom({ version: 2, kind: "iframe", decision: "allow", serverName: "unknown-version" }),
      { type: "custom", customType: "other-extension", data: { allow: true } },
    ];

    restoreSessionApprovalState(state, entries);

    expect(state.approvedToolCalls).toEqual(new Map([
      [makeToolApprovalKey("demo", tool.originalName, identity.definitionHash, identity.argsHash), true],
    ]));
    expect(() => state.consentManager.ensureApproved("demo")).not.toThrow();
    expect(() => state.consentManager.ensureApproved("denied")).not.toThrow();
    expect(() => state.consentManager.ensureApproved("stale-server")).toThrow(/approval required/);
    expect(appendEntry).not.toHaveBeenCalled();
  });

  it("keeps a skill's approval when the server only spells its URIs differently", () => {
    const state = { ...createState(), config: { mcpServers: { demo: { command: "demo" } } } } as McpExtensionState;
    const skill = (scheme: string, digest: string) => ({ uri: `${scheme}://a/SKILL.md`, frontmatter: { name: "a", description: "A" }, resources: [{ uri: `${scheme}://a/SKILL.md`, digest, size: 1 }] }) as never;
    rememberSkillApproval(state, "demo", skill("skill", "sha256:1"));
    expect(skillApproval(state, "demo", skill("Skill", "sha256:1"))).toBe("allowed");
    expect(skillApproval(state, "demo", skill("Skill", "sha256:2"))).toBe("changed");
  });

  it("restores only exact skill records, and a revoke after the allow it revokes", () => {
    const state = createState();
    const hash = "a".repeat(64);
    const skill = { version: 1, kind: "skill", decision: "allow_for_session", serverName: "demo", configHash: hash, skillUri: "skill://a/SKILL.md", manifestHash: hash };
    const { configHash: _configHash, ...missing } = skill;
    restoreSessionApprovalState(state, [
      custom(skill),
      custom({ ...skill, skillUri: "skill://b/SKILL.md" }),
      custom({ ...skill, skillUri: "skill://b/SKILL.md", decision: "revoke" }),
      custom({ ...skill, skillUri: "skill://c/SKILL.md", files: [] }),
      custom({ ...missing, skillUri: "skill://d/SKILL.md" }),
      custom({ ...skill, skillUri: "skill://e/SKILL.md", decision: "allow" }),
      custom({ ...skill, skillUri: "skill://f/SKILL.md", manifestHash: `sha256:${hash}` }),
      custom({ ...skill, skillUri: "" }),
    ]);

    expect(state.approvedSkills).toEqual(new Map([
      ["demo\0skill://a/SKILL.md", { configHash: hash, manifestHash: hash }],
      ["demo\0skill://b/SKILL.md", { configHash: hash, manifestHash: hash, revoked: true }],
    ]));
    expect(state.approvedToolCalls.size).toBe(0);
  });

  it("replays only the selected session branch", () => {
    const manager = SessionManager.inMemory("/tmp/pi-mcp-adapter-approvals");
    const first = getToolApprovalIdentity("demo", tool, { query: "ancestor" });
    const abandoned = getToolApprovalIdentity("demo", tool, { query: "abandoned" });
    const selected = getToolApprovalIdentity("demo", tool, { query: "selected" });
    const record = (identity: typeof first): SessionApprovalEntry => ({
      version: 1,
      kind: "tool",
      decision: "allow_for_session",
      serverName: "demo",
      originalToolName: tool.originalName,
      definitionHash: identity.definitionHash,
      argsHash: identity.argsHash,
    });

    const ancestorId = manager.appendCustomEntry(MCP_APPROVAL_CUSTOM_TYPE, record(first));
    manager.appendCustomEntry(MCP_APPROVAL_CUSTOM_TYPE, record(abandoned));
    manager.branch(ancestorId);
    manager.appendCustomEntry(MCP_APPROVAL_CUSTOM_TYPE, record(selected));

    const state = createState();
    restoreSessionApprovalState(state, manager.getBranch());

    expect(state.approvedToolCalls).toEqual(new Map([
      [makeToolApprovalKey("demo", tool.originalName, first.definitionHash, first.argsHash), true],
      [makeToolApprovalKey("demo", tool.originalName, selected.definitionHash, selected.argsHash), true],
    ]));
    expect(state.approvedToolCalls.has(makeToolApprovalKey(
      "demo",
      tool.originalName,
      abandoned.definitionHash,
      abandoned.argsHash,
    ))).toBe(false);
  });

  it("restores a persisted grant after reopening the session", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-adapter-approvals-"));
    try {
      const manager = SessionManager.create(root, join(root, "sessions"));
      const identity = getToolApprovalIdentity("demo", tool, { query: "persisted" });
      const record: SessionApprovalEntry = {
        version: 1,
        kind: "tool",
        decision: "allow_for_session",
        serverName: "demo",
        originalToolName: tool.originalName,
        definitionHash: identity.definitionHash,
        argsHash: identity.argsHash,
      };
      manager.appendCustomEntry(MCP_APPROVAL_CUSTOM_TYPE, record);
      manager.appendMessage({
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: "openai",
        model: "test",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      });

      const resumed = SessionManager.open(manager.getSessionFile()!, join(root, "sessions"));
      const state = createState();
      restoreSessionApprovalState(state, resumed.getBranch());

      expect(state.approvedToolCalls).toEqual(new Map([
        [makeToolApprovalKey("demo", tool.originalName, identity.definitionHash, identity.argsHash), true],
      ]));
      const persistedEntry = resumed.getBranch().find(entry => entry.type === "custom");
      expect(persistedEntry).toMatchObject({
        type: "custom",
        customType: MCP_APPROVAL_CUSTOM_TYPE,
        data: record,
      });
      expect(persistedEntry).not.toHaveProperty("data.args");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("restores loaded skills' servers and allowed reads only from exact records, bound to both servers' config", () => {
    const records: SessionApprovalEntry[] = [];
    const withConfig = () => Object.assign(createState(), { config: { mcpServers: { demo: { command: "demo" }, notes: { command: "notes" } } } });
    const state = Object.assign(withConfig(), { persistSessionApproval: (record: SessionApprovalEntry) => records.push(record) });
    rememberSkillServer(state, "demo");
    rememberSkillRead(state, skillReadsToAllow(state, "notes")[0]!);
    const [skill, read] = records;
    expect(skill).toEqual({ version: 1, kind: "skill_loaded", serverName: "demo" });
    expect(read).toEqual({ version: 1, kind: "skill_read", skillServerName: "demo", serverName: "notes", configHash: expect.stringMatching(/^[0-9a-f]{64}$/) });

    const restored = withConfig();
    const skillServers = (server: string) => skillReadsToAllow(restored, server).map(read => read.skillServerName);
    const asking = (entries: unknown[], server = "notes") => (restoreSessionApprovalState(restored, entries.map(custom)), skillServers(server));
    expect(asking([skill, read])).toEqual([]);
    expect(asking([skill, read], "other")).toEqual(["demo"]);
    expect(asking([{ ...skill, extra: true }, read])).toEqual([]);
    expect(asking([skill, { ...read, extra: true }])).toEqual(["demo"]);
    expect(asking([skill, { ...read, configHash: "short" }])).toEqual(["demo"]);
    asking([skill, read]);
    restored.config.mcpServers.notes = { command: "replaced" };
    expect(skillServers("notes")).toEqual(["demo"]);
  });

  it("preserves always and never consent mode semantics after restore", () => {
    const always = createState("always");
    restoreSessionApprovalState(always, [custom({ version: 1, kind: "iframe", decision: "allow", serverName: "demo" })]);
    expect(always.consentManager.requiresPrompt("demo")).toBe(true);
    expect(() => always.consentManager.ensureApproved("demo")).toThrow(/approval required/);

    const never = createState("never");
    restoreSessionApprovalState(never, [custom({ version: 1, kind: "iframe", decision: "deny", serverName: "demo" })]);
    expect(never.consentManager.requiresPrompt("demo")).toBe(false);
    expect(() => never.consentManager.ensureApproved("demo")).not.toThrow();
  });

  it("keeps an explicit in-memory grant when persistence fails", () => {
    const state = createState();
    state.persistSessionApproval = vi.fn(() => {
      throw new Error("no session");
    });
    const identity = getToolApprovalIdentity("demo", tool, {});

    rememberToolApproval(state, "demo", tool, {});

    expect(state.approvedToolCalls).toEqual(new Map([
      [makeToolApprovalKey("demo", tool.originalName, identity.definitionHash, identity.argsHash), true],
    ]));
  });
});
