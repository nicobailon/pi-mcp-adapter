import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMetadataCache, saveMetadataCache, type ServerCacheEntry } from "../metadata-cache.ts";

describe("metadata cache instructions", () => {
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pi-mcp-cache-"));
    process.env.PI_CODING_AGENT_DIR = dir;
  });

  afterEach(() => {
    if (originalAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("round-trips server instructions through the cache file", () => {
    const entry: ServerCacheEntry = {
      configHash: "hash",
      tools: [],
      resources: [],
      instructions: "The available skills are listed in this server's instructions.",
      cachedAt: Date.now(),
    };

    saveMetadataCache({ version: 1, servers: { demo: entry } });

    expect(loadMetadataCache()?.servers.demo.instructions).toBe(
      "The available skills are listed in this server's instructions.",
    );
  });

  it("omits instructions from the cache file when a server provides none", () => {
    const entry: ServerCacheEntry = {
      configHash: "hash",
      tools: [],
      resources: [],
      instructions: undefined,
      cachedAt: Date.now(),
    };

    saveMetadataCache({ version: 1, servers: { demo: entry } });

    expect("instructions" in (loadMetadataCache()?.servers.demo ?? {})).toBe(false);
  });

  it("writes compact JSON while retaining existing server entries", () => {
    const entry: ServerCacheEntry = {
      configHash: "hash",
      tools: [],
      resources: [],
      cachedAt: 1,
    };

    saveMetadataCache({ version: 1, servers: { first: entry } });
    saveMetadataCache({ version: 1, servers: { second: { ...entry, cachedAt: 2 } } });

    const raw = readFileSync(join(dir, "mcp-cache.json"), "utf8");
    expect(raw).not.toContain("\n");
    expect(JSON.parse(raw).servers).toEqual({
      first: entry,
      second: { ...entry, cachedAt: 2 },
    });
  });

  it("keeps every listing when two Pi processes save at the same time", async () => {
    const saves = `const { saveMetadataCache } = await import(process.argv[1]);
      process.stdout.write("ready");
      process.stdin.once("data", () => {
        for (let index = 0; index < 100; index += 1) {
          saveMetadataCache({ version: 1, servers: { [process.argv[2] + index]: { configHash: "hash", tools: [], resources: [], cachedAt: 1 } } });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1); // lets the other process take its turn
        }
        process.exit(0);
      });`;
    const moduleUrl = new URL("../metadata-cache.ts", import.meta.url).href;
    const writers = ["a", "b"].map(id => spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", saves, moduleUrl, id], {
      env: { ...process.env, PI_CODING_AGENT_DIR: dir },
      stdio: ["pipe", "pipe", "inherit"],
    }));
    await Promise.all(writers.map(child => once(child.stdout, "data")));
    const exits = writers.map(child => once(child, "exit"));
    for (const child of writers) child.stdin.end("go");

    expect((await Promise.all(exits)).map(([code]) => code)).toEqual([0, 0]);
    expect(Object.keys(loadMetadataCache()?.servers ?? {})).toHaveLength(200);
  }, 20_000);
});
