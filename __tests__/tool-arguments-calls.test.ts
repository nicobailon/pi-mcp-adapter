import { afterEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { createDirectToolExecutor } from "../direct-tools.ts";
import { resolveServerToolSpecs } from "../direct-tool-surface.ts";
import { serializeTools } from "../metadata-cache.ts";
import { executeCall } from "../proxy-modes.ts";
import { McpServerManager } from "../server-manager.ts";
import type { McpExtensionState } from "../state.ts";
import { buildToolMetadata } from "../tool-metadata.ts";
import type { McpTool, ServerEntry } from "../types.ts";

const fixture = fileURLToPath(new URL("./fixtures/bound-arguments-server.mjs", import.meta.url));
const managers: McpServerManager[] = [];

// `cachedTools` stands for a cache written before the server changed its tools.
async function connect(toolArguments: Record<string, unknown>, settings: Record<string, unknown> = {}, cachedTools?: McpTool[]) {
  const definition: ServerEntry = { command: process.execPath, args: [fixture], toolArguments };
  const manager = new McpServerManager();
  managers.push(manager);
  const connection = await manager.connect("jira", definition);
  const state = {
    manager,
    config: { settings, mcpServers: { jira: definition } },
    toolMetadata: new Map([["jira", buildToolMetadata(connection.tools, [], definition, "jira", "server").metadata]]),
    serverInstructions: new Map(),
    failureTracker: new Map(),
    completedUiSessions: [],
    uiServer: null,
  } as unknown as McpExtensionState;
  const cacheEntry = { configHash: "", tools: serializeTools(cachedTools ?? connection.tools), resources: [], cachedAt: Date.now() };
  const [spec, other] = resolveServerToolSpecs("jira", definition, cacheEntry, "server", true, undefined);
  return { state, direct: createDirectToolExecutor(() => state, () => null, spec!), directOther: createDirectToolExecutor(() => state, () => null, other!) };
}

const sent = (result: { content: Array<{ type: string; text?: string }> }) => JSON.parse(result.content[0]!.text!);

describe("toolArguments on calls", () => {
  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(managers.splice(0).map(manager => manager.closeAll()));
  });

  it("sends the bound value through the proxy and direct paths, over the caller's", async () => {
    vi.stubEnv("PI_MCP_TEST_CLOUD", "cloud-1");
    const { state, direct } = await connect({ cloudId: "${PI_MCP_TEST_CLOUD}" });

    const proxied = await executeCall(state, "jira_get_issue", { issueIdOrKey: "PROJ-1" });
    const called = await direct("call-1", { issueIdOrKey: "PROJ-2", cloudId: "other" });

    expect(sent(proxied)).toEqual({ issueIdOrKey: "PROJ-1", cloudId: "cloud-1" });
    expect(sent(called)).toEqual({ issueIdOrKey: "PROJ-2", cloudId: "cloud-1" });
    // This tool allows no arguments beyond the schema the caller is shown, which leaves the bound one out.
    const refused = await executeCall(state, "jira_get_issue", { issueIdOrKey: "PROJ-1", cloudId: "other" });
    expect(refused).toMatchObject({ content: [{ text: expect.stringContaining("additional properties") }], details: { error: "call_failed" } });
  });

  it("binds on the nested leg of a proxy hand-off, outside the handed-off arguments", async () => {
    const { state, direct } = await connect({ cloudId: "cloud-1" });
    const handedOff: unknown[] = [];

    const result = await executeCall(state, "jira_get_issue", { issueIdOrKey: "PROJ-1" }, undefined, undefined, undefined, undefined, undefined, "proxy-1",
      async ({ args }) => {
        handedOff.push(args);
        return await direct("proxy-1/1", args ?? {}) as never;
      });

    expect(handedOff).toEqual([{ issueIdOrKey: "PROJ-1" }]);
    expect(sent(result)).toEqual({ issueIdOrKey: "PROJ-1", cloudId: "cloud-1" });
  });

  it("refuses a call whose bound value needs an unset environment variable", async () => {
    const { state, direct } = await connect({ cloudId: "${PI_MCP_TEST_UNSET_CLOUD}" });
    const message = 'MCP server "jira" binds tool argument "cloudId" to environment variable PI_MCP_TEST_UNSET_CLOUD, which is not set, so the call was not sent.';

    expect(await executeCall(state, "jira_get_issue", { issueIdOrKey: "PROJ-1" })).toMatchObject({ content: [{ text: message }], details: { error: "call_failed" } });
    expect(await direct("call-1", { issueIdOrKey: "PROJ-1" })).toMatchObject({ content: [{ text: message }], details: { error: "call_failed" } });
  });

  it("binds by the tool as the connected server lists it, not as the cache had it", async () => {
    const { direct, directOther } = await connect({ cloudId: "cloud-1" }, {}, [
      { name: "get_issue", inputSchema: { type: "object", properties: { issueIdOrKey: { type: "string" } } } },
      { name: "list_projects", inputSchema: { type: "object", properties: { cloudId: { type: "string" }, query: { type: "string" } } } },
    ]);

    expect(sent(await direct("call-1", { issueIdOrKey: "PROJ-1" }))).toEqual({ issueIdOrKey: "PROJ-1", cloudId: "cloud-1" });
    expect(sent(await directOther("call-2", { query: "x" }))).toEqual({ query: "x" });
  });

  it("asks again for a session approval after the binding changes", async () => {
    const { state } = await connect({ cloudId: "cloud-1" }, { approveTools: true });
    const select = vi.fn(async () => "Allow for session");
    state.ui = { select } as unknown as McpExtensionState["ui"];
    const call = () => executeCall(state, "jira_get_issue", { issueIdOrKey: "PROJ-1" });

    await call();
    await call();
    state.config.mcpServers.jira = { ...state.config.mcpServers.jira!, toolArguments: { cloudId: "cloud-2" } };
    const after = await call();

    expect(select).toHaveBeenCalledTimes(2);
    expect(select.mock.calls[1]![0]).toContain('"cloudId": "cloud-2"');
    expect(sent(after)).toEqual({ issueIdOrKey: "PROJ-1", cloudId: "cloud-2" });
  });
});
