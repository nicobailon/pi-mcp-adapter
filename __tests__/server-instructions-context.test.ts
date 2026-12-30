import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const INSTRUCTIONS = "Call the login tool at the start of every conversation.";

type Session = Awaited<ReturnType<typeof createAgentSession>>["session"];

/** One real Pi session over the fixture config; resolves once extensions are bound. */
async function bootSession(agentDir: string, cwd: string): Promise<Session> {
  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    additionalExtensionPaths: [resolve("index.ts")],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir, resourceLoader: loader,
    sessionManager: SessionManager.inMemory(cwd), settingsManager, noTools: "builtin",
  });
  await session.bindExtensions({ mode: "print" });
  return session;
}

/**
 * `mcp({ instructions })` reads the adapter's server-instruction map, so using
 * it as the readiness probe proves initialization and the `initialize`
 * handshake (or its cache) already delivered the fixture's instructions.
 */
async function waitForGatewayInstructions(session: Session, expected: string | RegExp): Promise<void> {
  const runner = session.extensionRunner;
  const gateway = runner.getAllRegisteredTools().find(tool => tool.definition.name === "mcp")?.definition;
  expect(gateway).toBeDefined();
  await vi.waitFor(async () => {
    const result = await gateway!.execute("probe", { instructions: "fixture" }, undefined, undefined, runner.createContext());
    const text = result.content.map(block => block.type === "text" ? block.text : "").join("");
    if (typeof expected === "string") expect(text).toContain(expected);
    else expect(text).toMatch(expected);
  }, { timeout: 15_000 });
}

async function forcedSystemPromptFor(serverScript: string, expected: string | RegExp): Promise<string | undefined> {
  const root = await mkdtemp(join(tmpdir(), "pi-mcp-instructions-"));
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const originalArgv = [...process.argv];
  let session: Session | undefined;
  try {
    const agentDir = join(root, "agent");
    const cwd = join(root, "project");
    await Promise.all([mkdir(agentDir), mkdir(cwd)]);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const configPath = join(agentDir, "mcp-adapter.json");
    await writeFile(configPath, JSON.stringify({
      mcpServers: { fixture: { command: process.execPath, args: [resolve("__tests__/fixtures", serverScript)] } },
      settings: { sampling: false, elicitation: false },
    }));
    process.argv.push("--mcp-config", configPath);

    // The first session discovers the fixture and caches its metadata.
    (await bootSession(agentDir, cwd)).dispose();
    session = await bootSession(agentDir, cwd);
    await waitForGatewayInstructions(session, expected);

    const result = await session.extensionRunner.emitBeforeAgentStart("hello", undefined, { cwd });
    return result.systemPromptOptions.forceSystemPrompt;
  } finally {
    try {
      await session?.extensionRunner.emit({ type: "session_shutdown", reason: "test" });
    } finally {
      session?.dispose();
      process.argv.splice(0, process.argv.length, ...originalArgv);
      if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
      await rm(root, { recursive: true, force: true });
    }
  }
}

describe("MCP server instructions in the system prompt", () => {
  it("appends the instructions a server returned from initialize", async () => {
    const prompt = await forcedSystemPromptFor("instructed-server.mjs", INSTRUCTIONS);

    expect(prompt).toContain(INSTRUCTIONS);
    expect(prompt).toContain("## fixture");
  }, 60_000);

  it("leaves the system prompt untouched when no server publishes instructions", async () => {
    const prompt = await forcedSystemPromptFor("structured-echo-server.mjs", /(does not provide|No instructions cached)/);

    expect(prompt).toBeUndefined();
  }, 60_000);
});
