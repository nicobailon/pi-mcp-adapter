import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeMcp } from "../init.ts";
import { executeConnect } from "../proxy-modes.ts";
import { McpServerManager } from "../server-manager.ts";
import type { ServerEntry } from "../types.ts";

const fixture = fileURLToPath(new URL("./fixtures/directory-schema-server.mjs", import.meta.url));
const mcpServers: Record<string, ServerEntry> = {
  index: { command: process.execPath, args: [fixture] },
  plain: { command: process.execPath, args: [fixture, "static"] },
};

describe("metadata cache across session directories", () => {
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  let root: string;
  let connected: string[];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-mcp-cache-directories-"));
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    for (const name of ["unindexed", "indexed", "other", "broken"]) mkdirSync(join(root, name));
    writeFileSync(join(root, "indexed", ".index"), "");
    writeFileSync(join(root, "broken", ".broken"), "");
    connected = [];
    const connect = McpServerManager.prototype.connect;
    vi.spyOn(McpServerManager.prototype, "connect").mockImplementation(function (this: McpServerManager, name, ...rest) {
      connected.push(name);
      return connect.call(this, name, ...rest);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    rmSync(root, { recursive: true, force: true });
  });

  const start = (directory: string) => initializeMcp(
    { getFlag: vi.fn() } as any,
    { cwd: join(root, directory), hasUI: false, mode: "print", signal: new AbortController().signal } as any,
    undefined,
    { config: { mcpServers } },
  );
  const requiredOf = (state: Awaited<ReturnType<typeof start>>) =>
    (state.toolMetadata.get("index")?.[0]?.inputSchema as { required?: string[] } | undefined)?.required;

  // One session: what it starts with from the cache and which servers it connected at startup.
  const session = async (directory: string, use: string[] = []) => {
    connected = [];
    const state = await start(directory);
    const required = requiredOf(state);
    const startupConnects = [...connected];
    for (const name of use) await executeConnect(state, name);
    await state.owner.stop("test cleanup");
    return { required, startupConnects };
  };

  it("keeps each directory's listing once a server lists differently in another directory", async () => {
    expect(await session("unindexed")).toEqual({ required: ["query", "projectPath"], startupConnects: ["index", "plain"] });
    // The first session elsewhere starts from the shared listing; its connect learns the difference.
    expect(await session("indexed", ["index", "plain"])).toEqual({ required: ["query", "projectPath"], startupConnects: [] });

    expect(await session("unindexed")).toEqual({ required: ["query", "projectPath"], startupConnects: [] });
    expect(await session("indexed")).toEqual({ required: ["query"], startupConnects: [] });
    // A new directory lists only the server whose listing depends on it.
    expect(await session("other")).toEqual({ required: ["query", "projectPath"], startupConnects: ["index"] });

    // A failed discovery in one directory is remembered there and leaves the other directories' listings.
    expect(await session("broken")).toEqual({ required: undefined, startupConnects: ["index"] });
    expect(await session("broken")).toEqual({ required: undefined, startupConnects: [] });
    expect(await session("indexed")).toEqual({ required: ["query"], startupConnects: [] });
    expect(await session("unindexed")).toEqual({ required: ["query", "projectPath"], startupConnects: [] });
  }, 30_000);

  it("files a session's listing under its own directory while another session in the process is elsewhere", async () => {
    await session("unindexed");
    await session("indexed", ["index"]);

    const unindexed = await start("unindexed");
    const indexed = await start("indexed");
    // The older session reconnects after the newer one started in another directory.
    await executeConnect(unindexed, "index");
    await Promise.all([unindexed.owner.stop("test cleanup"), indexed.owner.stop("test cleanup")]);

    expect(await session("indexed")).toEqual({ required: ["query"], startupConnects: [] });
    expect(await session("unindexed")).toEqual({ required: ["query", "projectPath"], startupConnects: [] });
  }, 30_000);
});
