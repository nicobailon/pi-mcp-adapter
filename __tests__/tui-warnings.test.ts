import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { formatDeferredToolName } from "../deferred-tool-surface.ts";

// Pi's TUI owns the terminal, so anything the adapter prints lands in the input area.
describe("adapter warnings in the TUI", () => {
  let root: string;
  let agentDir: string;
  let cwd: string;
  const originalArgv = [...process.argv];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-mcp-tui-warnings-"));
    agentDir = join(root, "agent");
    cwd = join(root, "project");
    mkdirSync(agentDir);
    mkdirSync(cwd);
    vi.stubEnv("HOME", root);
    vi.stubEnv("PI_PACKAGE_DIR", "");
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  });

  afterEach(() => {
    process.argv.splice(0, process.argv.length, ...originalArgv);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    { excludeProjectServers: false, notices: 1 },
    { excludeProjectServers: true, notices: 0 },
  ])("reports an invalid --mcp-project-servers value through Pi, not the terminal (load-time run: $excludeProjectServers)", async ({ excludeProjectServers, notices }) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const notify = vi.fn();
    const { initializeMcp } = await import("../init.ts");

    await initializeMcp(
      { getFlag: (name: string) => name === "mcp-project-servers" ? "nope" : undefined } as unknown as ExtensionAPI,
      {
        cwd, hasUI: !excludeProjectServers, mode: excludeProjectServers ? "print" : "tui", isProjectTrusted: () => true,
        ui: { select: vi.fn(), notify, setStatus: vi.fn() }, modelRegistry: {}, signal: undefined,
      } as unknown as ExtensionContext,
      undefined,
      { excludeProjectServers },
    );

    const line = 'Ignoring --mcp-project-servers "nope"; the only accepted value is "allow"';
    expect(notify.mock.calls.filter(([message]) => message === line)).toHaveLength(notices);
    expect(warn).not.toHaveBeenCalled();
  });

  it("reports a skipped deferred tool once per session through Pi, not the terminal", async () => {
    vi.stubEnv("MCP_DIRECT_TOOLS", undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const configPath = join(agentDir, "mcp-adapter.json");
    writeFileSync(configPath, JSON.stringify({
      mcpServers: {
        fixture: { command: process.execPath, args: [resolve("__tests__/fixtures/structured-echo-server.mjs")], lifecycle: "eager" },
      },
      settings: { sampling: false, elicitation: false },
    }));
    process.argv.push("--mcp-config", configPath);
    const taken = ["mcp__fixture__echo", formatDeferredToolName("fixture", "echo", () => true)];
    const settingsManager = SettingsManager.inMemory();
    const loader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, additionalExtensionPaths: [resolve("index.ts")],
      extensionFactories: [(pi) => {
        for (const name of taken) {
          pi.registerTool({ name, label: name, description: name, parameters: { type: "object", properties: {} } as never, execute: async () => ({ content: [], details: {} }) });
        }
      }],
    });
    await loader.reload();
    const { session } = await createAgentSession({
      cwd, agentDir, resourceLoader: loader,
      sessionManager: SessionManager.inMemory(cwd), settingsManager, noTools: "builtin",
    });
    const notify = vi.fn();
    const uiContext = { notify, setStatus: vi.fn(), setWidget: vi.fn(), select: vi.fn(), theme: { fg: (_color: string, text: string) => text } };
    const line = `MCP: skipping deferred tool "${taken[1]}" for "echo" on "fixture" (name already taken)`;
    const skips = () => notify.mock.calls.filter(([message]) => message === line);
    try {
      await session.bindExtensions({ mode: "tui", uiContext: uiContext as never });
      await vi.waitFor(() => expect(skips()).toEqual([[line, "warning"]]), { timeout: 10_000 });

      // Each reconnect syncs the tools again.
      const reconnect = () => session.extensionRunner.getCommand("mcp-adapter")!.handler("reconnect fixture", session.extensionRunner.createCommandContext());
      const reconnects = () => notify.mock.calls.filter(([message]) => String(message).startsWith("MCP: Reconnected to fixture"));
      await reconnect();
      expect(reconnects()).toHaveLength(1);
      expect(skips()).toHaveLength(1);

      await session.extensionRunner.emit({ type: "session_shutdown", reason: "new" });
      await session.extensionRunner.emit({ type: "session_start", reason: "new" });
      await vi.waitFor(() => expect(skips()).toHaveLength(2), { timeout: 10_000 });
      await reconnect();
      expect(reconnects()).toHaveLength(2);
      expect(skips()).toEqual([[line, "warning"], [line, "warning"]]);
      expect(warn.mock.calls.filter(([message]) => String(message).includes("skipping deferred tool"))).toEqual([]);
    } finally {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    }
  }, 30_000);
});
