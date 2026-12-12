import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { McpServerManager } from "../server-manager.ts";

const echoServer = resolve(import.meta.dirname, "fixtures", "argv-echo-server.mjs");

it.each(["./tools", "${MCP_TEST_CWD}"])("starts the stdio child in the session's %s directory", async (cwd) => {
  const session = mkdtempSync(join(tmpdir(), "pi-mcp-session-"));
  const manager = new McpServerManager(session);
  try {
    const tools = join(session, "tools");
    mkdirSync(tools);
    vi.stubEnv("MCP_TEST_CWD", "./tools");
    const connection = await manager.connect("echo", { command: process.execPath, args: [echoServer], cwd });
    const result = await connection.client.callTool({ name: "echo", arguments: {} });
    const content = result.content[0];
    if (content?.type !== "text") throw new Error("Expected the echo server to return text");
    expect(JSON.parse(content.text).cwd).toBe(realpathSync(tools));
  } finally {
    vi.unstubAllEnvs();
    await manager.closeAll();
    await rm(session, { recursive: true, force: true, maxRetries: 5 });
  }
});
