import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeMcp } from "../init.ts";
import { computeServerHash, getMetadataCachePath, loadMetadataCache, reconstructToolMetadata, saveMetadataCache } from "../metadata-cache.ts";
import { resolveDirectTools } from "../direct-tools.ts";
import { executeCall, executeDescribe, executeSearch } from "../proxy-modes.ts";
import { buildToolMetadata } from "../tool-metadata.ts";

const definition = { command: "node", args: ["demo-server"], toolArguments: { cloudId: "abc-123" } };
const tool = {
  name: "get_issue",
  description: "Get an issue",
  inputSchema: {
    type: "object",
    properties: { cloudId: { type: "string" }, issueIdOrKey: { type: "string" } },
    required: ["cloudId", "issueIdOrKey"],
  },
};
const projected = { type: "object", properties: { issueIdOrKey: { type: "string" } }, required: ["issueIdOrKey"] };

function sessionState(metadata: unknown[], callTool = vi.fn(async () => ({ content: [] }))) {
  const connection = { status: "connected", tools: [tool], resources: [], client: { callTool } };
  return {
    config: { settings: {}, mcpServers: { demo: definition } },
    manager: { getConnection: () => connection, touch() {}, incrementInFlight() {}, decrementInFlight() {}, getRequestOptions() {} },
    toolMetadata: new Map([["demo", metadata]]),
    serverInstructions: new Map(),
    failureTracker: new Map(),
  } as any;
}

describe("toolArguments on model-facing schemas", () => {
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pi-mcp-tool-arguments-"));
    process.env.PI_CODING_AGENT_DIR = dir;
    saveMetadataCache({ version: 1, servers: { demo: { configHash: computeServerHash(definition), tools: [tool], resources: [], cachedAt: Date.now() } } });
  });

  afterEach(() => {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it("hides a bound argument from direct tools, describe and search, and keeps it in the cache file", () => {
    const cache = loadMetadataCache()!;
    const [spec] = resolveDirectTools({ mcpServers: { demo: { ...definition, directTools: true } } }, cache, "server");
    expect(spec!.inputSchema).toEqual(projected);

    const live = buildToolMetadata([tool], [], definition, "demo", "server").metadata;
    expect(reconstructToolMetadata("demo", cache.servers.demo!, "server", definition)).toEqual(live);
    expect(live[0]!.inputSchema).toEqual(projected);

    const state = sessionState(live);
    const described = executeDescribe(state, "demo_get_issue").content[0]!.text;
    const searched = (executeSearch(state, "issue") as { content: Array<{ text: string }> }).content[0]!.text;
    for (const text of [described, searched]) {
      expect(text).toContain("issueIdOrKey");
      expect(text).not.toContain("cloudId");
    }

    expect(readFileSync(getMetadataCachePath(), "utf8")).toContain("cloudId");
  });

  it("keeps a learned output shape for a tool with a bound argument", async () => {
    const state = sessionState(buildToolMetadata([tool], [], definition, "demo", "server").metadata, vi.fn(async () => ({
      content: [], structuredContent: { key: "PROJ-1" },
    })));
    await executeCall(state, "demo_get_issue", { issueIdOrKey: "PROJ-1" });
    expect(loadMetadataCache()!.servers.demo!.outputShapes).toBeDefined();

    const next = await initializeMcp({ getFlag: vi.fn() } as any, {
      cwd: dir, hasUI: false, mode: "print", signal: new AbortController().signal,
    } as any, undefined, { config: { mcpServers: { demo: definition } } });
    try {
      expect(executeDescribe(next, "demo_get_issue").content[0]!.text).toContain("{ key: string; }");
    } finally {
      await next.owner.stop("test cleanup");
    }
  });
});
