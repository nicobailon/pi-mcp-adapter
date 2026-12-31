import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { executeSearch } from "../proxy-modes.ts";
import type { McpExtensionState } from "../state.ts";

// Its own file so recheck starts fresh in this process: a checker started by an earlier test
// would answer before RECHECK_BIN is read.
const directory = mkdtempSync(join(tmpdir(), "pi-mcp-recheck-stall-"));
const previousBin = process.env.RECHECK_BIN;

afterEach(() => {
  if (previousBin === undefined) delete process.env.RECHECK_BIN;
  else process.env.RECHECK_BIN = previousBin;
  rmSync(directory, { recursive: true, force: true });
});

it("answers a regex search when recheck's native checker never starts (#977)", () => {
  const stalled = join(directory, "recheck");
  // Longer than the test timeout, so a regression fails instead of blocking the whole run.
  writeFileSync(stalled, "#!/bin/sh\nexec sleep 8\n");
  chmodSync(stalled, 0o755);
  process.env.RECHECK_BIN = stalled;
  const state = {
    config: { mcpServers: { demo: { command: "npx", args: ["demo"] } } },
    toolMetadata: new Map([["demo", [{ name: "demo_find", originalName: "find", description: "Find demo records" }]]]),
    manager: { getConnection: () => undefined, isConnecting: () => false },
    serverInstructions: new Map(),
    failureTracker: new Map(),
  } as unknown as McpExtensionState;

  expect(executeSearch(state, "^demo_[a-z]+$", true).details).toMatchObject({ count: 1 });
  expect(executeSearch(state, "(a+)+$", true).details).toMatchObject({ error: "unsafe_pattern", safetyStatus: "vulnerable" });
});
