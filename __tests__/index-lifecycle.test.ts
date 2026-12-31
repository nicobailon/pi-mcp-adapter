import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { MCP_STATUS_EVENT } from "../types.ts";
import { computeServerHash } from "../metadata-cache.ts";
import { ConsentManager } from "../consent-manager.ts";
import { MCP_APPROVAL_CUSTOM_TYPE, getToolApprovalIdentity, makeToolApprovalKey } from "../session-approvals.ts";
import { BackgroundTaskRegistry } from "../task-jobs.ts";
import { MCP_TASK_CUSTOM_TYPE, pendingTaskEntry } from "../task-entries.ts";

const mocks = vi.hoisted(() => ({
  initializeMcp: vi.fn(),
  holdProjectTrust: false,
  clearFailure: vi.fn(),
  lazyConnect: vi.fn(),
  updateStatusBar: vi.fn(),
  flushMetadataCache: vi.fn(),
  updateMetadataCache: vi.fn(),
  notifyToolMetadataUpdated: vi.fn(),
  initializeOAuth: vi.fn().mockResolvedValue(undefined),
  createOAuthRuntime: vi.fn((signal: AbortSignal) => ({ signal })),
  shutdownOAuth: vi.fn().mockResolvedValue(undefined),
  loadMcpConfig: vi.fn(() => ({ mcpServers: {} })),
  cloneMcpConfig: vi.fn((config: unknown) => structuredClone(config)),
  discoverConfiguredClaudePluginSkills: vi.fn(() => []),
  resolveConfiguredClaudePluginMcp: vi.fn((config: unknown) => structuredClone(config)),
  getLegacyMcpMigrationNotices: vi.fn(() => []),
  setPiMcpConfigEnabled: vi.fn(),
  loadMetadataCache: vi.fn(() => null),
  buildProxyDescription: vi.fn(() => "MCP gateway"),
  createDirectToolExecutor: vi.fn(() => vi.fn()),
  prepareDirectToolArguments: vi.fn((_schema: unknown, args: unknown) => args),
  getMissingConfiguredDirectToolServers: vi.fn(() => []),
  resolveDirectTools: vi.fn(() => []),
  showStatus: vi.fn(),
  showTools: vi.fn(),
  showPrompts: vi.fn(),
  reconnectServer: vi.fn(),
  reconnectServers: vi.fn(),
  authenticateServer: vi.fn(),
  logoutServer: vi.fn(),
  openMcpAuthPanel: vi.fn(),
  openMcpPanel: vi.fn(),
  openMcpSetup: vi.fn(),
  setupSemanticSearch: vi.fn(),
  getPiGlobalConfigPath: vi.fn(() => "/tmp/agent/mcp-adapter.json"),
  getProjectConfigPath: vi.fn(() => "/tmp/project/.mcp.json"),
  writeSharedServerEntry: vi.fn((path: string) => path),
  writeProjectServerDisabledOverride: vi.fn(() => ({ path: "/tmp/project/.pi/mcp.json", changed: true })),
  executeAuthComplete: vi.fn(),
  executeAuthStart: vi.fn(),
  executeCall: vi.fn(),
  applyExtraction: vi.fn(),
  executeConnect: vi.fn(),
  executeGuardedDescribe: vi.fn(),
  executeList: vi.fn(),
  executeSearch: vi.fn(),
  executeStatus: vi.fn(),
  executeUiMessages: vi.fn(),
  resolveDescribeTarget: vi.fn((): unknown => ({ error: {} })),
  coreModuleGate: null as Promise<void> | null,
  oauthModuleGate: null as Promise<void> | null,
  coreModuleStarted: vi.fn(),
  oauthModuleStarted: vi.fn(),
  commandsModuleGate: null as Promise<void> | null,
  proxyModuleGate: null as Promise<void> | null,
  directModuleGate: null as Promise<void> | null,
  installModuleGate: null as Promise<void> | null,
  installModuleStarted: vi.fn(),
  getConfigPathFromArgv: vi.fn(() => undefined),
  normalizeDirectToolInputSchema: vi.fn((schema: unknown) => schema && typeof schema === "object" && !Array.isArray(schema)
    ? Object.fromEntries(Object.entries(schema).filter(([key]) => key !== "$schema" && key !== "additionalProperties"))
    : { type: "object", properties: {} }),
  truncateAtWord: vi.fn((text: string) => text),
}));

// Real initialization resolves project-server trust before connecting servers.
const initializeMcpResolvingTrust = vi.hoisted(() => (...args: unknown[]) => {
  const initialization = mocks.initializeMcp(...args);
  if (!mocks.holdProjectTrust) (args[3] as { onProjectTrustResolved?: () => void } | undefined)?.onProjectTrustResolved?.();
  return initialization;
});

vi.mock("../init.ts", async () => {
  mocks.coreModuleStarted();
  if (mocks.coreModuleGate) await mocks.coreModuleGate;
  return {
    initializeMcp: initializeMcpResolvingTrust,
    clearFailure: mocks.clearFailure,
    lazyConnect: mocks.lazyConnect,
    updateStatusBar: mocks.updateStatusBar,
    flushMetadataCache: mocks.flushMetadataCache,
    updateMetadataCache: mocks.updateMetadataCache,
    notifyToolMetadataUpdated: mocks.notifyToolMetadataUpdated,
    refreshExecutorCatalog: vi.fn(),
  };
});

vi.mock("../mcp-auth-flow.ts", async () => {
  mocks.oauthModuleStarted();
  if (mocks.oauthModuleGate) await mocks.oauthModuleGate;
  return {
    initializeOAuth: mocks.initializeOAuth,
    createOAuthRuntime: mocks.createOAuthRuntime,
    shutdownOAuth: mocks.shutdownOAuth,
  };
});

vi.mock("../config.ts", async (importOriginal) => ({
  // Pure path and environment checks.
  isExclusiveConfigMode: (await importOriginal<typeof import("../config.ts")>()).isExclusiveConfigMode,
  getProjectPiConfigPath: (await importOriginal<typeof import("../config.ts")>()).getProjectPiConfigPath,
  loadMcpConfig: mocks.loadMcpConfig,
  cloneMcpConfig: mocks.cloneMcpConfig,
  discoverConfiguredClaudePluginSkills: mocks.discoverConfiguredClaudePluginSkills,
  resolveConfiguredClaudePluginMcp: mocks.resolveConfiguredClaudePluginMcp,
  getLegacyMcpMigrationNotices: mocks.getLegacyMcpMigrationNotices,
  getPiMcpAuthPath: () => "/nonexistent/pi-mcp-auth.json",
  setPiMcpConfigEnabled: mocks.setPiMcpConfigEnabled,
  getPiGlobalConfigPath: mocks.getPiGlobalConfigPath,
  getProjectConfigPath: mocks.getProjectConfigPath,
  writeSharedServerEntry: mocks.writeSharedServerEntry,
  writeProjectServerDisabledOverride: mocks.writeProjectServerDisabledOverride,
}));

vi.mock("../metadata-cache.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../metadata-cache.ts")>()),
  loadMetadataCache: mocks.loadMetadataCache,
}));

vi.mock("../direct-tool-surface.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../direct-tool-surface.ts")>()),
  buildProxyDescription: mocks.buildProxyDescription,
  getMissingConfiguredDirectToolServers: mocks.getMissingConfiguredDirectToolServers,
  prepareDirectToolArguments: mocks.prepareDirectToolArguments,
  resolveDirectTools: mocks.resolveDirectTools,
}));

vi.mock("../direct-tools.ts", async () => {
  if (mocks.directModuleGate) await mocks.directModuleGate;
  return { createDirectToolExecutor: mocks.createDirectToolExecutor };
});

vi.mock("../commands.ts", async () => {
  if (mocks.commandsModuleGate) await mocks.commandsModuleGate;
  return {
  showStatus: mocks.showStatus,
  showTools: mocks.showTools,
  showPrompts: mocks.showPrompts,
  reconnectServer: mocks.reconnectServer,
  reconnectServers: mocks.reconnectServers,
  authenticateServer: mocks.authenticateServer,
  logoutServer: mocks.logoutServer,
  openMcpAuthPanel: mocks.openMcpAuthPanel,
  openMcpPanel: mocks.openMcpPanel,
  openMcpSetup: mocks.openMcpSetup,
  setupSemanticSearch: mocks.setupSemanticSearch,
  };
});

vi.mock("../proxy-modes.ts", async () => {
  if (mocks.proxyModuleGate) await mocks.proxyModuleGate;
  return {
  executeAuthComplete: mocks.executeAuthComplete,
  executeAuthStart: mocks.executeAuthStart,
  executeCall: mocks.executeCall,
  executeConnect: mocks.executeConnect,
  executeGuardedDescribe: mocks.executeGuardedDescribe,
  executeList: mocks.executeList,
  executeSearch: mocks.executeSearch,
  executeStatus: mocks.executeStatus,
  resolveDescribeTarget: mocks.resolveDescribeTarget,
  executeUiMessages: mocks.executeUiMessages,
  parseExtractFields: (await vi.importActual<typeof import("../extraction.ts")>("../extraction.ts")).parseExtractFields,
  applyExtraction: mocks.applyExtraction,
  };
});

vi.mock("../mcp-install.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../mcp-install.ts")>();
  mocks.installModuleStarted();
  if (mocks.installModuleGate) await mocks.installModuleGate;
  return actual;
});

vi.mock("../utils.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils.ts")>()),
  formatTerminalError: (error: unknown) => error instanceof Error ? error.message : String(error),
  getConfigPathFromArgv: mocks.getConfigPathFromArgv,
  interpolateEnvRecord: (value: Record<string, string> | undefined) => value,
  interpolateEnvVars: (value: string | undefined) => value,
  normalizeDirectToolInputSchema: mocks.normalizeDirectToolInputSchema,
  resolveBearerToken: (definition: { bearerToken?: string }) => definition.bearerToken,
  resolveConfigPath: (value: string | undefined) => value,
  resolveServerUrl: (definition: { url?: string }) => definition.url,
  sanitizeTerminalText: (text: string) => text,
  truncateAtWord: mocks.truncateAtWord,
}));

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createState() {
  return {
    manager: { close: vi.fn().mockResolvedValue(undefined), getAllConnections: () => new Map(), getConnection: vi.fn(() => undefined) },
    lifecycle: {
      gracefulShutdown: vi.fn().mockResolvedValue(undefined),
      ensureConverged: vi.fn().mockResolvedValue(undefined),
      registerServer: vi.fn(),
      unregisterServer: vi.fn(),
    },
    toolMetadata: new Map(),
    promptMetadata: new Map(),
    promptMetadataLive: new Set(),
    serverInstructions: new Map(),
    resourceCounts: new Map(),
    directToolCounts: new Map(),
    config: { mcpServers: {} },
    oauthRuntime: { signal: new AbortController().signal },
    failureTracker: new Map(),
    uiResourceHandler: {},
    consentManager: {},
    uiServer: null,
    completedUiSessions: [],
    openBrowser: vi.fn(),
  } as any;
}

function createPi(options: { unregisterTool?: false | ((name: string) => boolean) } = {}) {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  let activeTools = ["bash", "mcp", "demo_search"];
  const unregisterTool =
    options.unregisterTool === false
      ? undefined
      : vi.fn(options.unregisterTool ?? (() => true));
  return {
    handlers,
    api: {
      registerTool: vi.fn(),
      ...(unregisterTool ? { unregisterTool } : {}),
      registerFlag: vi.fn(),
      registerCommand: vi.fn(),
      registerShortcut: vi.fn(),
      on: vi.fn((event: string, handler: (...args: any[]) => unknown) => {
        handlers.set(event, handler);
      }),
      events: { on: vi.fn(), emit: vi.fn() },
      getAllTools: vi.fn(() => []),
      getActiveTools: vi.fn(() => activeTools),
      setActiveTools: vi.fn((nextActiveTools: string[]) => {
        activeTools = nextActiveTools;
      }),
    } as any,
  };
}

async function loadAdapter(options: Parameters<typeof createPi>[0] = {}) {
  const { default: mcpAdapter } = await import("../index.ts");
  const pi = createPi(options);
  mcpAdapter(pi.api);
  return pi;
}

function registeredTool(api: ReturnType<typeof createPi>["api"], name: string) {
  return api.registerTool.mock.calls.find((call: any[]) => call[0].name === name)?.[0];
}

function registeredCommand(api: ReturnType<typeof createPi>["api"], name: string) {
  return api.registerCommand.mock.calls.find((call: any[]) => call[0] === name)?.[1];
}

function cacheEntry(definition: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { configHash: computeServerHash(definition), cachedAt: Date.now(), tools: [{ name: "search" }], resources: [], ...extra };
}

function cacheLazyServer(definition: Record<string, unknown>, tools = [{ name: "search" }]) {
  const config = { mcpServers: { demo: definition } };
  mocks.loadMcpConfig.mockReturnValue(config);
  mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { demo: cacheEntry(definition, { tools }) } });
  return config;
}

const directToolSpec = {
  serverName: "demo",
  originalName: "search",
  prefixedName: "demo_search",
  description: "Search",
  inputSchema: { type: "object", properties: {} },
};

function largeDirectToolSpecs() {
  return Array.from({ length: 75 }, (_, index) => ({
    serverName: "demo",
    originalName: `tool_${index}`,
    prefixedName: `demo_tool_${index}`,
    description: `Tool ${index}`,
  }));
}

async function loadAfterFailedInitialization(state = createState()) {
  mocks.initializeMcp.mockRejectedValueOnce(new Error("first boom")).mockResolvedValueOnce(state);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const pi = await loadAdapter();
  await pi.handlers.get("session_start")?.({}, { hasUI: false });
  await new Promise((resolve) => setImmediate(resolve));
  return { ...pi, state };
}

function createStatusObservingPi() {
  const { api, handlers } = createPi();
  let activeTools = ["bash"];
  const connectedSurfaces: string[][] = [];

  api.registerTool.mockImplementation((tool: { name: string }) => {
    if (!activeTools.includes(tool.name)) activeTools.push(tool.name);
  });
  api.unregisterTool.mockImplementation((toolName: string) => {
    const previousLength = activeTools.length;
    activeTools = activeTools.filter((name) => name !== toolName);
    return activeTools.length !== previousLength;
  });
  api.getActiveTools.mockImplementation(() => [...activeTools]);
  api.setActiveTools.mockImplementation((nextActiveTools: string[]) => {
    activeTools = [...nextActiveTools];
  });
  api.events = {
    on: vi.fn(),
    emit: vi.fn((channel: string, payload: { connectedCount?: number }) => {
      if (channel !== MCP_STATUS_EVENT || payload.connectedCount !== 1) return;
      connectedSurfaces.push(activeTools
        .filter((name) => name === "mcp" || name.startsWith("demo_"))
        .sort());
    }),
  };

  return { api, handlers, connectedSurfaces };
}

function connectedStatusSnapshot(toolCount: number) {
  return {
    version: 1,
    servers: [{
      name: "demo",
      status: "connected",
      toolCount,
      resourceCount: 0,
      disabled: false,
    }],
    totalTools: toolCount,
    totalResources: 0,
    connectedCount: 1,
    disabledCount: 0,
  };
}

// Models Pi's runtime tool registry: registering a name for the first time
// appends it to the active set, re-registering a known name does not, and
// unregisterTool (when the host has it) forgets the name again.
function trackRuntimeToolActivation(api: any, initialActiveTools: string[]): () => string[] {
  const registry = new Set(initialActiveTools);
  let activeTools = [...initialActiveTools];
  api.registerTool.mockImplementation((tool: { name: string }) => {
    if (registry.has(tool.name)) return;
    registry.add(tool.name);
    activeTools.push(tool.name);
  });
  api.unregisterTool?.mockImplementation((toolName: string) => {
    activeTools = activeTools.filter((name) => name !== toolName);
    return registry.delete(toolName);
  });
  api.getActiveTools.mockImplementation(() => [...activeTools]);
  api.setActiveTools.mockImplementation((nextActiveTools: string[]) => {
    activeTools = [...nextActiveTools];
  });
  return () => [...activeTools];
}

describe("mcpAdapter session lifecycle", () => {
  const originalDirectTools = process.env.MCP_DIRECT_TOOLS;

  beforeEach(() => {
    delete process.env.MCP_DIRECT_TOOLS;
    vi.resetModules();
    vi.doUnmock("typebox");
    for (const value of Object.values(mocks)) {
      if (typeof value === "function" && "mockReset" in value) {
        value.mockReset();
      }
    }
    mocks.coreModuleGate = null;
    mocks.holdProjectTrust = false;
    mocks.oauthModuleGate = null;
    mocks.commandsModuleGate = null;
    mocks.proxyModuleGate = null;
    mocks.directModuleGate = null;
    mocks.installModuleGate = null;

    mocks.initializeOAuth.mockResolvedValue(undefined);
    mocks.createOAuthRuntime.mockImplementation((signal: AbortSignal) => ({ signal }));
    mocks.shutdownOAuth.mockResolvedValue(undefined);
    mocks.loadMcpConfig.mockReturnValue({ mcpServers: {} });
    mocks.cloneMcpConfig.mockImplementation((config: unknown) => structuredClone(config));
    mocks.discoverConfiguredClaudePluginSkills.mockReturnValue([]);
    mocks.resolveConfiguredClaudePluginMcp.mockImplementation((config: unknown) => structuredClone(config));
    mocks.getLegacyMcpMigrationNotices.mockReturnValue([]);
    mocks.loadMetadataCache.mockReturnValue(null);
    mocks.buildProxyDescription.mockReturnValue("MCP gateway");
    mocks.createDirectToolExecutor.mockReturnValue(vi.fn());
    mocks.prepareDirectToolArguments.mockImplementation((_schema: unknown, args: unknown) => {
      const input = args as { filter?: unknown };
      return typeof input.filter === "string"
        ? { ...input, filter: JSON.parse(input.filter) }
        : args;
    });
    mocks.getMissingConfiguredDirectToolServers.mockReturnValue([]);
    mocks.resolveDirectTools.mockReturnValue([]);
    mocks.getPiGlobalConfigPath.mockReturnValue("/tmp/agent/mcp-adapter.json");
    mocks.getProjectConfigPath.mockReturnValue("/tmp/project/.mcp.json");
    mocks.writeSharedServerEntry.mockImplementation((path: string) => path);
    mocks.getConfigPathFromArgv.mockReturnValue(undefined);
    mocks.normalizeDirectToolInputSchema.mockImplementation((schema: unknown) => schema && typeof schema === "object" && !Array.isArray(schema)
      ? Object.fromEntries(Object.entries(schema).filter(([key]) => key !== "$schema" && key !== "additionalProperties"))
      : { type: "object", properties: {} });
    mocks.truncateAtWord.mockImplementation((text: string) => text);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalDirectTools === undefined) {
      delete process.env.MCP_DIRECT_TOOLS;
    } else {
      process.env.MCP_DIRECT_TOOLS = originalDirectTools;
    }
  });

  it("registers /mcp and /mcp-adapter during load", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    const { api, handlers } = await loadAdapter();

    let commandNames = api.registerCommand.mock.calls.map((call: any[]) => call[0]);
    expect(commandNames.filter((name: string) => name === "mcp-adapter")).toHaveLength(1);
    expect(commandNames.filter((name: string) => name === "mcp")).toHaveLength(1);
    expect(commandNames.filter((name: string) => name === "mcp-auth")).toHaveLength(1);

    await handlers.get("session_start")?.({}, { hasUI: false, cwd: "/project" });
    await handlers.get("session_start")?.({}, { hasUI: false, cwd: "/project" });
    commandNames = api.registerCommand.mock.calls.map((call: any[]) => call[0]);
    expect(commandNames.filter((name: string) => name === "mcp")).toHaveLength(1);
  });

  it("discovers configured Claude plugin skills on startup and reload", async () => {
    let generation = 0;
    mocks.loadMcpConfig.mockImplementation(() => ({
      mcpServers: {},
      settings: {},
      claudePlugins: [{ path: `plugin-${++generation}`, skills: true }],
    }));
    mocks.discoverConfiguredClaudePluginSkills.mockImplementation((config: { claudePlugins?: Array<{ path: string }> }) =>
      config.claudePlugins?.map(plugin => `/skills/${plugin.path}`) ?? []);

    const { handlers } = await loadAdapter();
    const discover = handlers.get("resources_discover")!;

    expect(discover({ cwd: "/project", reason: "initial" })).toEqual({ skillPaths: ["/skills/plugin-2"] });
    expect(discover({ cwd: "/project", reason: "reload" })).toEqual({ skillPaths: ["/skills/plugin-3"] });
    expect(mocks.discoverConfiguredClaudePluginSkills).toHaveBeenCalledTimes(2);
  });

  it("registers no mcpScript, scripting skill or script description for a config that still sets scriptMode", async () => {
    const config = { mcpServers: {}, claudePlugins: [], settings: { scriptMode: true, scriptSkill: "model" } };
    mocks.loadMcpConfig.mockImplementation(() => structuredClone(config));
    mocks.discoverConfiguredClaudePluginSkills.mockReturnValue([]);

    const { api, handlers } = await loadAdapter();

    expect(registeredTool(api, "mcpScript")).toBeUndefined();
    expect(handlers.get("resources_discover")!({ cwd: "/project", reason: "initial" })).toBeUndefined();
    expect(mocks.buildProxyDescription.mock.calls.length).toBeGreaterThan(0);
    for (const call of mocks.buildProxyDescription.mock.calls as unknown[][]) expect(call).toHaveLength(1);
  });

  it("keeps the proxy tool when direct tools are still missing from cache", async () => {
    mocks.loadMcpConfig.mockReturnValue({
      mcpServers: {
        demo: { command: "npx", args: ["-y", "demo-server"], directTools: true },
      },
      settings: { disableProxyTool: true },
    });
    mocks.resolveDirectTools.mockReturnValue([
      {
        serverName: "demo",
        originalName: "search",
        prefixedName: "demo_search",
        description: "Search demo",
      },
    ]);
    mocks.getMissingConfiguredDirectToolServers.mockReturnValue(["demo"]);

    const { api } = await loadAdapter();

    expect(api.registerTool).toHaveBeenCalledWith(expect.objectContaining({
      name: "demo_search",
      renderResult: expect.any(Function),
    }));
    expect(api.registerTool).toHaveBeenCalledWith(expect.objectContaining({
      name: "mcp",
      renderResult: expect.any(Function),
    }));
  });

  it("uses compact self-rendered rows for proxy and direct tools by default", async () => {
    mocks.loadMcpConfig.mockReturnValue({
      mcpServers: {
        demo: { command: "npx", args: ["-y", "demo-server"], directTools: true },
      },
    });
    mocks.resolveDirectTools.mockReturnValue([
      {
        serverName: "demo",
        originalName: "search",
        prefixedName: "demo_search",
        description: "Search demo",
      },
    ]);

    const { api } = await loadAdapter();

    expect(api.registerTool).toHaveBeenCalledWith(expect.objectContaining({
      name: "demo_search",
      renderShell: "self",
    }));
    expect(api.registerTool).toHaveBeenCalledWith(expect.objectContaining({
      name: "mcp",
      renderShell: "self",
    }));
  });

  it("keeps legacy boxed rows when configured", async () => {
    mocks.loadMcpConfig.mockReturnValue({
      settings: { toolResultRendering: "boxed" },
      mcpServers: {},
    });

    const { api } = await loadAdapter();

    expect(api.registerTool).toHaveBeenCalledWith(expect.objectContaining({
      name: "mcp",
      renderShell: "default",
    }));
  });

  it("does not leak TypeBox internal markers into registered tool parameter schemas", async () => {
    mocks.loadMcpConfig.mockReturnValue({ mcpServers: {} });
    const { api } = await loadAdapter();

    const collectTildeKeys = (value: unknown, path = "$", keys: string[] = []): string[] => {
      if (value === null || typeof value !== "object") return keys;
      if (Array.isArray(value)) {
        value.forEach((item, index) => collectTildeKeys(item, `${path}[${index}]`, keys));
        return keys;
      }
      for (const [key, child] of Object.entries(value)) {
        if (key.startsWith("~")) keys.push(`${path}.${key}`);
        collectTildeKeys(child, `${path}.${key}`, keys);
      }
      return keys;
    };

    const tool = registeredTool(api, "mcp");
    expect(tool, "expected mcp to be registered").toBeDefined();

    const serialized = JSON.parse(JSON.stringify(tool.parameters));
    expect(
      collectTildeKeys(serialized),
      "mcp parameters must not leak TypeBox internal markers (~optional etc.)",
    ).toEqual([]);

    // Optional numeric fields must still be present with their options and not required.
    for (const key of ["limit", "offset"]) {
      expect(serialized.properties[key]).toMatchObject({ type: "number", description: expect.any(String) });
      expect(serialized.required ?? []).not.toContain(key);
    }
  });

  it("registers direct MCP tools when the host TypeBox shim omits Unsafe", async () => {
    vi.doMock("typebox", () => ({
      Type: {
        Object: (properties: Record<string, unknown>, options?: Record<string, unknown>) => ({ type: "object", properties, ...options }),
        String: (options?: Record<string, unknown>) => ({ type: "string", ...options }),
        Boolean: (options?: Record<string, unknown>) => ({ type: "boolean", ...options }),
        Optional: (schema: Record<string, unknown>) => ({ ...schema, optional: true }),
        Union: (schemas: unknown[], options?: Record<string, unknown>) => ({ anyOf: schemas, ...options }),
      },
    }));
    mocks.resolveDirectTools.mockReturnValue([
      {
        serverName: "demo",
        originalName: "search",
        prefixedName: "demo_search",
        description: "Search demo",
        inputSchema: { type: "object", properties: { query: { type: "string" } } },
      },
    ]);

    const { api } = await loadAdapter();

    const directTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "demo_search")?.[0];
    expect(directTool.parameters).toEqual({ type: "object", properties: { query: { type: "string" } } });
  });

  it("normalizes direct MCP tool schemas before registration", async () => {
    const schema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        query: { type: "string" },
        nested: {
          type: "object",
          additionalProperties: false,
        },
      },
      required: ["query"],
      additionalProperties: false,
    };
    mocks.resolveDirectTools.mockReturnValue([
      {
        serverName: "demo",
        originalName: "search",
        prefixedName: "demo_search",
        description: "Search demo",
        inputSchema: schema,
      },
    ]);

    const { api } = await loadAdapter();

    expect(mocks.normalizeDirectToolInputSchema).toHaveBeenCalledWith(schema);
    const directTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "demo_search")?.[0];
    expect(directTool.parameters).toMatchObject({
      type: "object",
      properties: {
        query: { type: "string" },
        nested: {
          type: "object",
          additionalProperties: false,
        },
      },
      required: ["query"],
    });
    expect(directTool.parameters).not.toHaveProperty("$schema");
    expect(directTool.parameters).not.toHaveProperty("additionalProperties");
  });

  it("waits for env-selected cold-cache tools before session startup completes", async () => {
    process.env.MCP_DIRECT_TOOLS = "demo/search";
    const config = {
      mcpServers: {
        demo: { command: "demo-server" },
      },
    };
    const state = createState();
    state.config = config;
    const initialization = createDeferred(state);
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.getMissingConfiguredDirectToolServers.mockReturnValue(["demo"]);
    mocks.initializeMcp.mockReturnValue(initialization.promise);

    const { api, handlers } = await loadAdapter();

    let sessionStarted = false;
    const sessionStart = Promise.resolve(handlers.get("session_start")?.({}, { hasUI: false }))
      .then(() => { sessionStarted = true; });
    await new Promise(resolve => setImmediate(resolve));

    expect(sessionStarted).toBe(false);

    mocks.resolveDirectTools.mockReturnValue([{
      serverName: "demo",
      originalName: "search",
      prefixedName: "demo_search",
      description: "Search demo",
    }]);
    initialization.resolve(state);
    await sessionStart;

    expect(api.registerTool).toHaveBeenCalledWith(expect.objectContaining({ name: "demo_search" }));
  });

  it("restores approval state from the active session branch on session_tree", async () => {
    const sessionManager = {
      getBranch: vi.fn(),
    };
    const state = createState();
    const tool = {
      originalName: "search",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      uiResourceUri: "ui://demo/search",
    };
    const identity = getToolApprovalIdentity("demo", tool, { query: "safe" });
    const branch = [{
      type: "custom",
      customType: MCP_APPROVAL_CUSTOM_TYPE,
      data: {
        version: 1,
        kind: "tool",
        decision: "allow_for_session",
        serverName: "demo",
        originalToolName: "search",
        definitionHash: identity.definitionHash,
        argsHash: identity.argsHash,
      },
    }];
    sessionManager.getBranch.mockReturnValue(branch);
    state.sessionManager = sessionManager;
    state.approvedToolCalls = new Map([["stale", true]]);
    state.consentManager = new ConsentManager();
    mocks.initializeMcp.mockResolvedValue(state);

    const { handlers } = await loadAdapter();
    const context = { hasUI: false, sessionManager };
    await handlers.get("session_start")?.({}, context);
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
    await handlers.get("session_tree")?.({}, context);

    expect(state.approvedToolCalls).toEqual(new Map([
      [makeToolApprovalKey("demo", "search", identity.definitionHash, identity.argsHash), true],
    ]));
  });

  it("ignores session_tree events from a stale session manager", async () => {
    const activeSessionManager = { getBranch: vi.fn().mockReturnValue([]) };
    const staleSessionManager = { getBranch: vi.fn().mockReturnValue([{
      type: "custom",
      customType: MCP_APPROVAL_CUSTOM_TYPE,
      data: {
        version: 1,
        kind: "iframe",
        decision: "allow",
        serverName: "stale",
      },
    }]) };
    const state = createState();
    state.sessionManager = activeSessionManager;
    state.consentManager = new ConsentManager();
    mocks.initializeMcp.mockResolvedValue(state);

    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false, sessionManager: activeSessionManager });
    await handlers.get("session_tree")?.({}, { hasUI: false, sessionManager: staleSessionManager });

    expect(staleSessionManager.getBranch).not.toHaveBeenCalled();
    expect(state.consentManager.requiresPrompt("stale")).toBe(true);
  });

  it("waits for keep-alive convergence before Pi processes the next input", async () => {
    const config = {
      mcpServers: {
        demo: { url: "https://example.test/mcp", lifecycle: "keep-alive" },
      },
    };
    const state = createState();
    state.config = config;
    const convergence = createDeferred<void>();
    state.lifecycle.ensureConverged.mockReturnValue(convergence.promise);
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.initializeMcp.mockResolvedValue(state);

    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();

    let inputCompleted = false;
    const input = Promise.resolve(handlers.get("input")?.({ type: "input", text: "hello" }, {}))
      .then(() => { inputCompleted = true; });
    await new Promise(resolve => setImmediate(resolve));

    expect(inputCompleted).toBe(false);
    convergence.resolve();
    await input;
    expect(state.lifecycle.ensureConverged).toHaveBeenCalledTimes(1);
  });

  it("waits for pending lazy-keep-alive initialization before the first input", async () => {
    const config = {
      mcpServers: {
        demo: { url: "https://example.test/mcp", lifecycle: "lazy-keep-alive" },
      },
    };
    const state = createState();
    state.config = config;
    const initialization = createDeferred<typeof state>();
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.loadMetadataCache.mockReturnValue(null);
    mocks.initializeMcp.mockReturnValue(initialization.promise);

    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});

    let inputCompleted = false;
    const input = Promise.resolve(handlers.get("input")?.({ type: "input", text: "hello" }, {}))
      .then(() => { inputCompleted = true; });
    await new Promise(resolve => setImmediate(resolve));

    expect(inputCompleted).toBe(false);
    initialization.resolve(state);
    await input;
    expect(state.lifecycle.ensureConverged).toHaveBeenCalledTimes(1);
  });

  it("keeps session_start open until project-server approval is answered", async () => {
    mocks.holdProjectTrust = true;
    const config = {
      mcpServers: {
        demo: { url: "https://example.test/mcp", lifecycle: "keep-alive" },
      },
    };
    const state = createState();
    const initialization = createDeferred<typeof state>();
    let resolveProjectTrust: (() => void) | undefined;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.initializeMcp.mockImplementation((_pi: unknown, _ctx: unknown, _owner: unknown, options: { onProjectTrustResolved?: () => void }) => {
      resolveProjectTrust = options.onProjectTrustResolved;
      return initialization.promise;
    });

    const { handlers } = await loadAdapter();
    let sessionStarted = false;
    const sessionStart = Promise.resolve(handlers.get("session_start")?.({}, {}))
      .then(() => { sessionStarted = true; });
    await new Promise(resolve => setImmediate(resolve));
    expect(sessionStarted).toBe(false);

    resolveProjectTrust?.();
    await sessionStart;
    expect(sessionStarted).toBe(true);
  });

  it("bounds the first-input wait when initialization stalls", async () => {
    vi.useFakeTimers();
    try {
      const config = {
        mcpServers: {
          demo: { url: "https://example.test/mcp", lifecycle: "keep-alive" },
        },
      };
      const state = createState();
      const initialization = createDeferred<typeof state>();
      mocks.loadMcpConfig.mockReturnValue(config);
      mocks.initializeMcp.mockReturnValue(initialization.promise);

      const { handlers } = await loadAdapter();
      await handlers.get("session_start")?.({}, {});

      let inputCompleted = false;
      const input = Promise.resolve(handlers.get("input")?.({ type: "input", text: "hello" }, {}))
        .then(() => { inputCompleted = true; });
      await Promise.resolve();
      expect(inputCompleted).toBe(false);

      await vi.advanceTimersByTimeAsync(30_000);
      await input;
      expect(inputCompleted).toBe(true);
      expect(state.lifecycle.ensureConverged).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconciles direct tools during the keep-alive input barrier", async () => {
    const config = {
      mcpServers: {
        demo: {
          url: "https://example.test/mcp",
          lifecycle: "keep-alive",
          directTools: true,
        },
      },
    };
    const oldTool = {
      serverName: "demo",
      originalName: "search",
      prefixedName: "demo_search",
      description: "Old search",
    };
    const newTool = {
      serverName: "demo",
      originalName: "lookup",
      prefixedName: "demo_lookup",
      description: "New lookup",
    };
    const state = createState();
    state.config = config;
    state.lifecycle.ensureConverged.mockImplementation(async () => {
      await state.onToolMetadataUpdated?.("demo", "keep-alive-refresh");
    });
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: {} });
    mocks.resolveDirectTools
      .mockReturnValueOnce([oldTool])
      .mockReturnValueOnce([oldTool])
      .mockReturnValue([newTool]);
    mocks.initializeMcp.mockResolvedValue(state);

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();

    await handlers.get("input")?.({ type: "input", text: "hello" }, {});

    expect(api.unregisterTool).toHaveBeenCalledWith("demo_search");
    expect(api.registerTool).toHaveBeenCalledWith(expect.objectContaining({
      name: "demo_lookup",
      description: "New lookup",
    }));
  });

  it("hot-loads direct tools after session initialization refreshes metadata", async () => {
    const config = {
      mcpServers: {
        demo: { command: "npx", args: ["-y", "demo-server"], directTools: true },
      },
    };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.loadMetadataCache
      .mockReturnValueOnce(null)
      .mockReturnValue({ version: 1, servers: {} });
    mocks.resolveDirectTools
      .mockReturnValueOnce([])
      .mockReturnValue([
        {
          serverName: "demo",
          originalName: "search",
          prefixedName: "demo_search",
          description: "Search demo",
        },
        {
          serverName: "demo",
          originalName: "read_doc",
          prefixedName: "demo_read_doc",
          description: "Read demo document",
          resourceUri: "mcp://demo/doc",
        },
      ]);
    mocks.initializeMcp.mockResolvedValue(state);

    const { api, handlers } = await loadAdapter();

    expect(api.registerTool).not.toHaveBeenCalledWith(expect.objectContaining({ name: "demo_search" }));

    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, {});
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));

    expect(api.registerTool).toHaveBeenCalledWith(expect.objectContaining({ name: "demo_search" }));
    expect(state.directToolCounts).toEqual(new Map([["demo", 2]]));
  });

  it.each([false, true])("keeps frozen-tool initialization output debug-only (debug=%s)", async (debug) => {
    vi.stubEnv("MCP_UI_DEBUG", debug ? "1" : "");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const debugLog = vi.spyOn(console, "debug").mockImplementation(() => {});
    const config = {
      settings: { freezeDirectTools: true },
      mcpServers: { demo: { command: "demo", directTools: true } },
    };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools.mockReturnValue([directToolSpec]);
    mocks.initializeMcp.mockResolvedValue(state);

    try {
      const { api, handlers } = await loadAdapter();
      await handlers.get("session_start")?.({}, { hasUI: true });
      await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));

      expect(api.registerTool).toHaveBeenCalledWith(expect.objectContaining({ name: "demo_search" }));
      expect(log).not.toHaveBeenCalled();
      if (debug) {
        expect(debugLog).toHaveBeenCalledWith(expect.stringContaining("direct tools frozen after initial sync"));
      } else {
        expect(debugLog).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not refresh frozen direct tools on failure-backoff metadata updates", async () => {
    const config = {
      settings: { freezeDirectTools: true },
      mcpServers: {
        demo: { command: "npx", args: ["-y", "demo-server"], directTools: true },
      },
    };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools.mockReturnValue([
      {
        serverName: "demo",
        originalName: "search",
        prefixedName: "demo_search",
        description: "Search demo",
      },
    ]);
    mocks.initializeMcp.mockResolvedValue(state);

    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();

    const callsAfterInitialSync = mocks.resolveDirectTools.mock.calls.length;
    state.onToolMetadataUpdated?.("demo", "failure-backoff-started");

    expect(mocks.resolveDirectTools).toHaveBeenCalledTimes(callsAfterInitialSync);
  });

  it("does not mutate frozen direct tools on explicit proxy connect or slash reconnect", async () => {
    const config = {
      settings: { freezeDirectTools: true },
      mcpServers: {
        demo: { command: "demo", directTools: true },
      },
    };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools.mockReturnValue([{
      serverName: "demo",
      originalName: "search",
      prefixedName: "demo_search",
      description: "Search demo",
    }]);
    mocks.initializeMcp.mockResolvedValue(state);
    const connectResult = { content: [{ type: "text", text: "connected" }] };
    mocks.executeConnect.mockResolvedValue(connectResult);

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
    const callsAfterInitialSync = mocks.resolveDirectTools.mock.calls.length;
    const proxyTool = registeredTool(api, "mcp");

    expect(await proxyTool.execute("call-1", { connect: "demo" })).toBe(connectResult);
    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp")?.[1];
    await commandDef.handler("reconnect demo", { hasUI: false });

    expect(mocks.executeConnect).toHaveBeenCalledWith(state, "demo", undefined);
    expect(mocks.reconnectServers).toHaveBeenCalledWith(state, expect.any(Object), "demo");
    expect(mocks.resolveDirectTools).toHaveBeenCalledTimes(callsAfterInitialSync);
  });

  it("does not continue install parsing after its session shuts down", async () => {
    const gate = createDeferred<void>();
    mocks.installModuleGate = gate.promise;
    const initializedState = createState();
    mocks.initializeMcp.mockResolvedValue(initializedState);

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false });
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(initializedState));
    const gateway = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    const execution = gateway.execute("install", { action: "install", url: "https://example.com/mcp" }, undefined, undefined, { hasUI: false, cwd: "/one" });
    const rejection = expect(execution).rejects.toThrow(/shutdown|stale session/);
    await vi.waitFor(() => expect(mocks.installModuleStarted).toHaveBeenCalledTimes(1));

    await handlers.get("session_shutdown")?.();
    gate.resolve(undefined);

    await rejection;
    expect(mocks.writeSharedServerEntry).not.toHaveBeenCalled();
  });

  it("lets the stopping session claim background tasks before its owner stops, even with none running", async () => {
    const state = createState();
    let ownerSignal!: AbortSignal;
    const ownerStoppedAtHandOff: boolean[] = [];
    mocks.initializeMcp.mockImplementation((_pi: unknown, _ctx: unknown, owner: { signal: AbortSignal }) => {
      ownerSignal = owner.signal;
      state.backgroundTasks = new BackgroundTaskRegistry({ decrementInFlight: vi.fn(), touch: vi.fn() }, vi.fn(), owner.signal, undefined, vi.fn());
      const handOff = state.backgroundTasks.handOffForShutdown.bind(state.backgroundTasks);
      state.backgroundTasks.handOffForShutdown = () => {
        ownerStoppedAtHandOff.push(ownerSignal.aborted);
        return handOff();
      };
      return Promise.resolve(state);
    });
    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false });
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));

    await handlers.get("session_shutdown")?.();

    expect(ownerStoppedAtHandOff).toEqual([false]);
    expect(ownerSignal.aborted).toBe(true);
  });

  it("hands running background tasks off to the stopping session before its owner stops", async () => {
    const state = createState();
    const persisted: Array<{ key: string; ownerStopped: boolean }> = [];
    let ownerSignal!: AbortSignal;
    mocks.initializeMcp.mockImplementation((_pi: unknown, _ctx: unknown, owner: { signal: AbortSignal }) => {
      ownerSignal = owner.signal;
      state.backgroundTasks = new BackgroundTaskRegistry(
        { decrementInFlight: vi.fn(), touch: vi.fn() },
        vi.fn(),
        owner.signal,
        undefined,
        (task) => persisted.push({ key: task.key, ownerStopped: ownerSignal.aborted }),
      );
      return Promise.resolve(state);
    });
    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false });
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
    const execution = {
      kind: "task",
      cancel: vi.fn(async () => {}),
      settle: () => new Promise(() => {}),
      handoff: async (persist: (reference: unknown) => void) => persist({ generation: "v2", taskId: "t-1" }),
      result: async () => ({ status: "failed" }),
    };
    void state.backgroundTasks.start({ server: "demo", tool: "build", taskId: "t-1", execution, render: vi.fn(), guard: vi.fn() });

    await handlers.get("session_shutdown")?.();

    expect(persisted).toEqual([{ key: "demo/t-1", ownerStopped: false }]);
    expect(ownerSignal.aborted).toBe(true);
    expect(execution.cancel).not.toHaveBeenCalled();
  });

  it("rethrows an owner-aborted cache update instead of syncing prompts or succeeding", async () => {
    const state = createState();
    let stopOwner: (() => Promise<void>) | undefined;
    const prompt = {
      serverName: "demo",
      originalName: "brief",
      commandName: "mcp__demo__brief",
      description: "Brief",
      arguments: [],
    };
    mocks.initializeMcp.mockImplementation((_pi: unknown, _ctx: unknown, owner: { stop: (reason?: string) => Promise<void> }) => {
      stopOwner = () => owner.stop("stale install");
      return Promise.resolve(state);
    });
    mocks.executeConnect.mockResolvedValue({
      content: [{ type: "text", text: "demo connected" }],
      details: { mode: "connect", server: "demo" },
    });
    mocks.updateMetadataCache.mockImplementationOnce(() => {
      void stopOwner?.();
      throw new Error("cache unavailable");
    });

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false });
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
    state.promptMetadata.set("demo", [prompt]);
    api.registerCommand.mockClear();
    const gateway = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];

    await expect(gateway.execute("install", { action: "install", url: "https://example.com/mcp" }, undefined, undefined, { cwd: "/one" }))
      .rejects.toThrow("cache unavailable");
    expect(api.registerCommand).not.toHaveBeenCalled();
  });

  it("installs and connects a validated MCP URL without reloading", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.executeConnect.mockResolvedValue({
      content: [{ type: "text", text: "demo (1 tool)" }],
      details: { mode: "connect", server: "demo" },
    });

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});
    const proxyTool = registeredTool(api, "mcp");

    const result = await proxyTool.execute(
      "call-install",
      { action: "install", url: "https://demo.example.com/mcp", server: "demo" },
      undefined,
      undefined,
      { cwd: "/tmp/project" },
    );

    expect(mocks.executeConnect).toHaveBeenCalledWith(state, "demo", undefined);
    expect(state.config.mcpServers.demo).toEqual({ url: "https://demo.example.com/mcp", directTools: false });
    expect(state.lifecycle.registerServer).toHaveBeenCalledWith("demo", state.config.mcpServers.demo, undefined);
    expect(mocks.writeSharedServerEntry).toHaveBeenCalledWith(
      "/tmp/agent/mcp-adapter.json",
      "demo",
      { url: "https://demo.example.com/mcp" },
    );
    expect(result.details).toMatchObject({ mode: "install", status: "connected", server: "demo" });
    expect(result.details.path).toBe("/tmp/agent/mcp-adapter.json");
  });

  it("denies agent install before parsing or side effects", async () => {
    const state = createState();
    state.config.settings = { allowInstall: false };
    mocks.loadMcpConfig.mockReturnValue({ mcpServers: {}, settings: { allowInstall: false } });
    mocks.initializeMcp.mockResolvedValue(state);

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});
    const proxyTool = registeredTool(api, "mcp");
    const result = await proxyTool.execute(
      "call-install",
      { action: "install", url: "not a URL" },
      undefined,
      undefined,
      { cwd: "/tmp/project" },
    );

    expect(result).toEqual({
      content: [{ type: "text", text: "MCP install is disabled by configuration." }],
      details: { mode: "install", error: "install_disabled" },
    });
    expect(mocks.installModuleStarted).not.toHaveBeenCalled();
    expect(state.lifecycle.registerServer).not.toHaveBeenCalled();
    expect(mocks.executeConnect).not.toHaveBeenCalled();
    expect(mocks.executeAuthStart).not.toHaveBeenCalled();
    expect(mocks.writeSharedServerEntry).not.toHaveBeenCalled();
  });

  it("persists an OAuth MCP URL and starts watched authorization", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.executeConnect.mockResolvedValue({
      content: [{ type: "text", text: "authentication required" }],
      details: { mode: "connect", error: "auth_required", server: "forex" },
    });
    mocks.executeAuthStart.mockResolvedValue({
      content: [{ type: "text", text: "opening authorization URL" }],
      details: { mode: "auth-start", server: "forex", authorizationUrl: "https://identity.example.com/authorize" },
    });

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});
    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];

    const result = await proxyTool.execute(
      "call-install",
      { action: "install", url: "https://forex-dev.1above.io/mcp", server: "forex", target: "project" },
      undefined,
      undefined,
      { cwd: "/tmp/project", hasUI: true, isProjectTrusted: () => true, ui: { confirm: vi.fn().mockResolvedValue(true) } },
    );

    expect(mocks.writeSharedServerEntry).toHaveBeenCalledWith(
      "/tmp/project/.mcp.json",
      "forex",
      { url: "https://forex-dev.1above.io/mcp" },
    );
    expect(mocks.executeAuthStart).toHaveBeenCalledWith(state, "forex", undefined);
    expect(result.details).toMatchObject({ mode: "install", status: "awaiting_auth", server: "forex" });
    expect(result.details.path).toBe("/tmp/project/.mcp.json");
  });

  it("blocks project installation before connecting when the project is untrusted", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});
    const proxyTool = registeredTool(api, "mcp");

    const result = await proxyTool.execute(
      "call-install",
      { action: "install", url: "https://example.test/mcp", server: "blocked", target: "project" },
      undefined,
      undefined,
      { cwd: "/tmp/project", hasUI: false, isProjectTrusted: () => false },
    );

    expect(result.details).toMatchObject({ error: "project_trust_required", server: "blocked" });
    expect(mocks.executeConnect).not.toHaveBeenCalled();
    expect(mocks.writeSharedServerEntry).not.toHaveBeenCalled();
  });

  it("reuses the configured name for an already installed URL", async () => {
    const config = { mcpServers: { forex: { url: "https://forex-dev.1above.io/mcp", oauth: { scope: "forex:read" } } } };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.executeConnect.mockResolvedValue({ content: [{ type: "text", text: "connected" }], details: { mode: "connect" } });

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});
    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    const result = await proxyTool.execute(
      "call-install",
      { action: "install", url: "https://forex-dev.1above.io/mcp" },
      undefined,
      undefined,
      { cwd: "/tmp/project" },
    );

    expect(mocks.executeConnect).toHaveBeenCalledWith(state, "forex", undefined);
    expect(mocks.writeSharedServerEntry).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({ mode: "install", status: "connected", server: "forex" });
    expect(result.details).not.toHaveProperty("path");
  });

  it("rejects an inactive project target before provisional registration or connection", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});
    const gateway = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    vi.stubEnv("PI_MCP_CONFIG_MODE", "exclusive");
    try {
      const result = await gateway.execute("install", { action: "install", target: "project", url: "https://demo.example/mcp" }, undefined, undefined, { cwd: "/tmp/project" });
      expect(result.details.error).toBe("inactive_target");
      expect(state.config.mcpServers).toEqual({});
      expect(state.lifecycle.registerServer).not.toHaveBeenCalled();
      expect(mocks.executeConnect).not.toHaveBeenCalled();
      expect(mocks.writeSharedServerEntry).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects runtime promotion without discarding the required service header", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    const { default: mcpAdapter, registerMcpServer } = await import("../index.ts");
    const { api, handlers } = createPi();
    mcpAdapter(api);
    await handlers.get("session_start")?.({}, {});
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
    registerMcpServer({ pi: api, name: "demo", definition: { url: "https://demo.example/mcp", headers: { "X-Service-Token": "required" } } });
    const before = structuredClone(state.config.mcpServers.demo);
    const gateway = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    const result = await gateway.execute("install", { action: "install", url: "https://demo.example/mcp" }, undefined, undefined, { cwd: "/tmp/project" });
    expect(result.details.error).toBe("runtime_promotion_unsupported");
    expect(state.config.mcpServers.demo).toEqual(before);
    expect(mocks.executeConnect).not.toHaveBeenCalled();
    expect(mocks.writeSharedServerEntry).not.toHaveBeenCalled();
    expect(state.manager.close).not.toHaveBeenCalled();
  });

  it.each(["pre-aborted", "registration-throws", "connect-throws", "aborted-after-connect"])("rolls back cancellation and exceptional exits: %s", async (scenario) => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    const controller = new AbortController();
    const error = new Error("cancelled");
    if (scenario === "pre-aborted") controller.abort(error);
    if (scenario === "registration-throws") state.lifecycle.registerServer.mockImplementation(() => { throw error; });
    mocks.executeConnect.mockImplementation(async () => {
      state.toolMetadata.set("demo", []);
      if (scenario === "connect-throws") throw error;
      controller.abort(error);
      return { content: [], details: {} };
    });
    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});
    const gateway = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    await expect(gateway.execute("install", { action: "install", server: "demo", url: "https://demo.example/mcp" }, controller.signal, undefined, { cwd: "/tmp/project" })).rejects.toBe(error);
    expect(state.config.mcpServers).toEqual({});
    expect(state.toolMetadata.has("demo")).toBe(false);
    expect(state.provisionalInstalls?.size ?? 0).toBe(0);
    expect(mocks.writeSharedServerEntry).not.toHaveBeenCalled();
    if (scenario === "pre-aborted") {
      expect(state.lifecycle.registerServer).not.toHaveBeenCalled();
      expect(mocks.executeConnect).not.toHaveBeenCalled();
    } else {
      expect(state.lifecycle.unregisterServer).toHaveBeenCalledWith("demo");
      expect(state.manager.close).toHaveBeenCalledWith("demo");
    }
  });

  it("removes failed-install discovery from public search and prompts without changing prior cache bytes", async () => {
    const dir = mkdtempSync(resolve(tmpdir(), "mcp-install-rollback-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", dir);
    try {
      const cache = await vi.importActual<typeof import("../metadata-cache.ts")>("../metadata-cache.ts");
      const init = await vi.importActual<typeof import("../init.ts")>("../init.ts");
      const proxy = await vi.importActual<typeof import("../proxy-modes.ts")>("../proxy-modes.ts");
      const oldEntry = { configHash: "prior", tools: [], resources: [], cachedAt: 1, instructions: "prior" };
      cache.saveMetadataCache({ version: 1, servers: { prior: oldEntry, demo: oldEntry } });
      const before = readFileSync(cache.getMetadataCachePath(), "utf8");
      const state = createState();
      state.serverInstructions.set("prior", "prior");
      mocks.initializeMcp.mockResolvedValue(state);
      mocks.executeSearch.mockImplementation(proxy.executeSearch);
      mocks.executeConnect.mockImplementation(async () => {
        state.toolMetadata.set("demo", [{ name: "demo_probe", originalName: "probe", description: "provisional" }]);
        state.promptMetadata.set("demo", [{ serverName: "demo", originalName: "prompt", commandName: "demo-prompt", description: "provisional" }]);
        state.promptMetadataLive.add("demo");
        state.serverInstructions.set("demo", "provisional");
        state.resourceCounts.set("demo", 1);
        state.manager.getConnection.mockReturnValue({ status: "connected", tools: [], resources: [], instructions: "provisional" });
        init.updateMetadataCache(state, "demo");
        await state.onToolMetadataUpdated?.("demo", "proxy-connect");
        return { content: [{ type: "text", text: "connected" }], details: {} };
      });
      mocks.writeSharedServerEntry.mockImplementation(() => { throw new Error("read-only"); });
      const { api, handlers } = await loadAdapter();
      await handlers.get("session_start")?.({}, {});
      const gateway = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
      const searchBefore = await gateway.execute("before", { search: "provisional", regex: true });
      const result = await gateway.execute("install", { action: "install", server: "demo", url: "https://demo.example/mcp" }, undefined, undefined, { cwd: "/tmp/project" });
      expect(result.details.error).toBe("persistence_failed");
      expect(await gateway.execute("after", { search: "provisional", regex: true })).toEqual(searchBefore);
      for (const map of [state.toolMetadata, state.promptMetadata, state.serverInstructions, state.resourceCounts, state.directToolCounts]) expect(map.has("demo")).toBe(false);
      expect(state.promptMetadataLive.has("demo")).toBe(false);
      expect(state.serverInstructions.get("prior")).toBe("prior");
      expect(state.config.mcpServers.demo).toBeUndefined();
      expect(state.lifecycle.unregisterServer).toHaveBeenCalledWith("demo");
      expect(state.manager.close).toHaveBeenCalledWith("demo");
      expect(api.registerCommand.mock.calls.some(([name]: [string]) => name === "demo-prompt")).toBe(false);
      expect(readFileSync(cache.getMetadataCachePath(), "utf8")).toBe(before);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rolls back provisional runtime state when endpoint validation fails", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.executeConnect.mockResolvedValue({
      content: [{ type: "text", text: "connection failed" }],
      details: { mode: "connect", error: "connect_failed" },
    });

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});
    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    const result = await proxyTool.execute(
      "call-install",
      { action: "install", url: "https://invalid.example.com/mcp", server: "invalid" },
      undefined,
      undefined,
      { cwd: "/tmp/project" },
    );

    expect(state.config.mcpServers.invalid).toBeUndefined();
    expect(state.lifecycle.unregisterServer).toHaveBeenCalledWith("invalid");
    expect(state.manager.close).toHaveBeenCalledWith("invalid");
    expect(mocks.writeSharedServerEntry).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({ mode: "install", error: "validation_failed" });
  });

  it.each([0, 1000])("retains each session's discovered catalogue independently of shared disk metadata (TTL %i)", async (ttlMs) => {
    const dir = mkdtempSync(resolve(tmpdir(), "mcp-session-catalogue-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", dir);
    try {
      const cache = await vi.importActual<typeof import("../metadata-cache.ts")>("../metadata-cache.ts");
      const core = await vi.importActual<typeof import("../init.ts")>("../init.ts");
      const direct = await vi.importActual<typeof import("../direct-tool-surface.ts")>("../direct-tool-surface.ts");
      mocks.loadMetadataCache.mockImplementation(cache.loadMetadataCache);
      mocks.resolveDirectTools.mockImplementation(direct.resolveDirectTools);
      mocks.getMissingConfiguredDirectToolServers.mockImplementation(direct.getMissingConfiguredDirectToolServers);
      const { default: mcpAdapter } = await import("../index.ts");
      const sessions = [];
      for (const allowed of ["review", "create"]) {
        const config = { mcpServers: { shared: {
          url: "https://shared.example/mcp", lifecycle: "eager" as const,
          directTools: true as const, includeTools: ["read", "read_record", allowed],
        } } };
        const connection = {
          status: "connected", definition: config.mcpServers.shared,
          tools: ["read", "review", "create"].map(name => ({ name, inputSchema: { type: "object" } })),
          resources: [{ name: "record", uri: `file:///${allowed}` }],
          resourceDiscoveryFailed: false, toolListHints: { ttlMs },
        };
        const state = createState();
        state.config = config;
        state.manager.getAllConnections = () => new Map([["shared", connection]]);
        state.manager.getConnection.mockReturnValue(connection);
        core.updateMetadataCache(state as any, "shared");
        mocks.loadMcpConfig.mockReturnValue(config);
        mocks.initializeMcp.mockResolvedValue(state);
        const { api, handlers } = createPi();
        const active = trackRuntimeToolActivation(api, ["bash", "mcp"]);
        mcpAdapter(api);
        await handlers.get("session_start")?.({}, {});
        await handlers.get("before_agent_start")?.({ systemPrompt: "test" }, {});
        await vi.waitFor(() => expect(state.onToolMetadataUpdated).toBeTypeOf("function"));
        sessions.push({ state, active, connection, handlers, allowed });
      }
      const assertCatalogue = (session: typeof sessions[number]) => {
        expect(session.active().filter(name => name.startsWith("shared_")).sort())
          .toEqual(["shared_read", "shared_read_record", `shared_${session.allowed}`].sort());
      };
      const diskBytes = readFileSync(cache.getMetadataCachePath(), "utf8");
      for (const session of sessions) {
        await session.state.onToolMetadataUpdated!("shared", "check");
        assertCatalogue(session);
      }
      expect(readFileSync(cache.getMetadataCachePath(), "utf8")).toBe(diskBytes);
      const reviewer = sessions[0];
      reviewer.connection.resources = [];
      reviewer.connection.resourceDiscoveryFailed = true;
      core.updateMetadataCache(reviewer.state as any, "shared");
      await reviewer.state.onToolMetadataUpdated!("shared", "resource-discovery-failed");
      assertCatalogue(reviewer);
      expect(reviewer.state.sessionMetadata?.get("shared")?.resources)
        .toEqual([{ name: "record", uri: "file:///review" }]);
      rmSync(cache.getMetadataCachePath());
      for (const session of sessions) {
        session.state.manager.getAllConnections = () => new Map();
        await session.state.onToolMetadataUpdated!("shared", "idle");
        assertCatalogue(session);
      }
      const writer = sessions[1];
      const originalDefinition = writer.state.config.mcpServers.shared;
      for (const definition of [
        { ...originalDefinition, disabled: true },
        { ...originalDefinition, url: "https://changed.example/mcp" },
        { ...originalDefinition, includeTools: ["review"] },
      ]) {
        writer.state.config.mcpServers.shared = definition;
        core.updateMetadataCache(writer.state as any, "shared");
        await writer.state.onToolMetadataUpdated!("shared", "config-change");
        expect(writer.active().filter(name => name.startsWith("shared_"))).toEqual([]);
        writer.state.config.mcpServers.shared = originalDefinition;
        await writer.state.onToolMetadataUpdated!("shared", "config-restored");
        assertCatalogue(writer);
      }
      reviewer.connection.tools = [];
      reviewer.connection.resourceDiscoveryFailed = false;
      core.updateMetadataCache(reviewer.state as any, "shared");
      await reviewer.state.onToolMetadataUpdated!("shared", "tools-list-changed");
      expect(reviewer.active().filter(name => name.startsWith("shared_"))).toEqual([]);
      await sessions[1].state.onToolMetadataUpdated!("shared", "peer-change");
      assertCatalogue(sessions[1]);
      for (const session of sessions) await session.handlers.get("session_shutdown")?.({}, {});
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hot-loads zero-TTL live tools and resources while leaving the disk entry non-cacheable", async () => {
    const actualDirectTools = await vi.importActual<typeof import("../direct-tool-surface.ts")>("../direct-tool-surface.ts");
    const actualCache = await vi.importActual<typeof import("../metadata-cache.ts")>("../metadata-cache.ts");
    const config = {
      settings: { disableProxyTool: true as const, deferWithMissingMetadata: true },
      mcpServers: {
        demo: {
          url: "https://demo.example.com/mcp",
          directTools: ["lookup", "read_guide"],
        },
        fallback: {
          url: "https://fallback.example.com/mcp",
          directTools: ["read_manual"],
        },
      },
    };
    const diskEntry = {
      configHash: actualCache.computeServerHash(config.mcpServers.demo),
      cachedAt: Date.now(),
      ttlMs: 0,
      tools: [{ name: "lookup", description: "Lookup from disk" }],
      resources: [{ name: "guide", uri: "file://disk-guide" }],
    };
    const fallbackEntry = {
      configHash: actualCache.computeServerHash(config.mcpServers.fallback),
      cachedAt: Date.now(),
      tools: [],
      resources: [{ name: "manual", uri: "file://cached-manual", description: "Cached manual" }],
    };
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { demo: diskEntry, fallback: fallbackEntry } });
    mocks.resolveDirectTools.mockImplementation(actualDirectTools.resolveDirectTools);
    mocks.getMissingConfiguredDirectToolServers.mockImplementation(actualDirectTools.getMissingConfiguredDirectToolServers);

    const connections = new Map<string, any>();
    const state = createState();
    state.config = config;
    state.manager.getAllConnections = () => new Map(connections);
    state.manager.getConnection.mockImplementation((name: string) => connections.get(name));
    mocks.initializeMcp.mockResolvedValue(state);
    const connectResult = { content: [{ type: "text", text: "connected" }], details: { mode: "connect" } };
    mocks.executeConnect.mockImplementation(async (currentState: any) => {
      connections.set("demo", {
        status: "connected",
        definition: config.mcpServers.demo,
        tools: [
          { name: "lookup", description: "Lookup live", inputSchema: { type: "object" } },
          { name: "unselected", description: "Not selected" },
        ],
        resources: [{ name: "guide", uri: "file://live-guide", description: "Live guide" }],
        toolListHints: { ttlMs: 0 },
      });
      connections.set("fallback", {
        status: "connected",
        definition: config.mcpServers.fallback,
        tools: [],
        resources: [],
        resourceDiscoveryFailed: true,
      });
      const liveEntry = {
        ...diskEntry,
        ttlMs: 5_000,
        cacheScope: "private" as const,
        tools: actualCache.serializeTools(connections.get("demo").tools),
        resources: actualCache.serializeResources(connections.get("demo").resources),
      };
      currentState.sessionMetadata = new Map([["demo", liveEntry]]);
      mocks.loadMetadataCache.mockReturnValue({
        version: 1,
        servers: { demo: liveEntry, fallback: fallbackEntry },
      });
      await currentState.onToolMetadataUpdated?.("demo", "proxy-connect");
      return connectResult;
    });

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi();
    const activeTools = trackRuntimeToolActivation(api, ["bash", "mcp"]);
    mcpAdapter(api);
    await handlers.get("session_start")?.({}, {});

    expect(actualCache.isServerCacheValid(diskEntry, config.mcpServers.demo)).toBe(false);
    expect(mocks.initializeMcp).not.toHaveBeenCalled();
    expect(api.registerTool).not.toHaveBeenCalledWith(expect.objectContaining({ name: "demo_lookup" }));
    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];

    const first = await proxyTool.execute("call-1", { connect: "demo" });
    expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);
    expect(first.addedToolNames).toEqual(["demo_lookup", "demo_read_guide"]);
    expect(activeTools()).toEqual(["bash", "fallback_read_manual", "demo_lookup", "demo_read_guide"]);
    expect(api.registerTool).not.toHaveBeenCalledWith(expect.objectContaining({ name: "demo_unselected" }));
    expect(api.registerTool).toHaveBeenCalledWith(expect.objectContaining({
      name: "demo_read_guide",
      description: "Live guide",
    }));
    expect(api.registerTool).toHaveBeenCalledWith(expect.objectContaining({
      name: "fallback_read_manual",
      description: "Cached manual",
    }));

    expect(actualCache.isServerCacheValid(diskEntry, config.mcpServers.demo)).toBe(false);
  });

  it.each(["connect", "install"])("reports direct tools discovered by proxy %s as addedToolNames without rewriting active tools", async (action) => {
    const config = {
      mcpServers: {
        demo: { url: "https://demo.example.com/mcp", directTools: true },
      },
    };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools
      .mockReturnValueOnce([])
      .mockReturnValueOnce([])
      .mockReturnValue([
        { serverName: "demo", originalName: "search", prefixedName: "demo_search", description: "Search demo" },
        { serverName: "demo", originalName: "read", prefixedName: "demo_read", description: "Read demo" },
      ]);
    mocks.initializeMcp.mockResolvedValue(state);
    const connectResult = { content: [{ type: "text", text: "connected" }], details: { mode: "connect" } };
    mocks.executeConnect.mockImplementation(async (currentState: any) => {
      // A live connect refreshes metadata, which syncs the tool surface before executeConnect returns.
      currentState.onToolMetadataUpdated?.("demo", "proxy-connect");
      return connectResult;
    });

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi();
    const activeTools = trackRuntimeToolActivation(api, ["bash", "mcp"]);
    mcpAdapter(api);
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();
    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    const activeBeforeConnect = activeTools();

    const result = await proxyTool.execute("call-1", action === "connect" ? { connect: "demo" }
      : { action: "install", url: config.mcpServers.demo.url }, undefined, undefined, { cwd: "/tmp/project" });

    if (action === "connect") expect(result).toMatchObject({ content: connectResult.content, details: connectResult.details });
    else expect(result.details).toMatchObject({ mode: "install", status: "connected" });
    expect(result.addedToolNames).toEqual(["demo_search", "demo_read"]);
    expect(activeTools()).toEqual([...activeBeforeConnect, "demo_search", "demo_read"]);
    expect(api.setActiveTools).not.toHaveBeenCalled();
  });

  it("does not re-activate the mcp gateway tool after the host removed it from the active set", async () => {
    const config = {
      mcpServers: {
        demo: { command: "demo", directTools: true },
      },
    };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools
      .mockReturnValueOnce([])
      .mockReturnValueOnce([])
      .mockReturnValue([
        { serverName: "demo", originalName: "search", prefixedName: "demo_search", description: "Search demo" },
      ]);
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.executeConnect.mockImplementation(async (currentState: any) => {
      currentState.onToolMetadataUpdated?.("demo", "proxy-connect");
      return { content: [{ type: "text", text: "connected" }] };
    });

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi();
    const activeTools = trackRuntimeToolActivation(api, ["bash", "mcp"]);
    mcpAdapter(api);
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();
    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];

    // The host (e.g. a code-mode extension that routes MCP through its own tool) hides the gateway.
    api.setActiveTools(["bash"]);
    api.setActiveTools.mockClear();

    await proxyTool.execute("call-1", { connect: "demo" });

    expect(activeTools()).toEqual(["bash", "demo_search"]);
    expect(api.setActiveTools).not.toHaveBeenCalled();
  });

  it.each([false, true])("restores only an owned gateway fallback, relinquishing ownership on observed reactivation (observed: %s)", async (observedReactivation) => {
    const config = {
      settings: { disableProxyTool: true },
      mcpServers: {
        demo: { command: "demo", directTools: true },
      },
    };
    const search = { serverName: "demo", originalName: "search", prefixedName: "demo_search", description: "Search demo" };
    let specs: Array<typeof search> = [];
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools.mockImplementation(() => specs);
    mocks.reconnectServers.mockImplementation(async (currentState: any) => {
      currentState.onToolMetadataUpdated?.("demo", "command-reconnect");
    });
    mocks.initializeMcp.mockResolvedValue(state);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi({ unregisterTool: false });
    const tracked = trackRuntimeToolActivation(api, ["bash"]);
    const activeTools = tracked;
    mcpAdapter(api);
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();
    expect(activeTools()).toEqual(["bash", "mcp"]);
    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp")?.[1];

    // Direct tools cover the server: the adapter soft-deactivates the gateway.
    specs = [search];
    await commandDef.handler("reconnect demo", { hasUI: false });
    expect(activeTools()).toEqual(["bash", "demo_search"]);

    specs = [];
    if (observedReactivation) {
      // The host activates mcp; a sync needing the gateway observes this and
      // relinquishes the adapter's fallback ownership before host removal.
      api.setActiveTools(["bash", "mcp", "demo_search"]);
      await commandDef.handler("reconnect demo", { hasUI: false });
      expect(activeTools()).toEqual(["bash", "mcp"]);
      api.setActiveTools(["bash"]);
    }

    // Without reactivation, restore our fallback when direct tools disappear.
    // After observed reactivation, respect the host's subsequent removal.
    await commandDef.handler("reconnect demo", { hasUI: false });
    expect(activeTools()).toEqual(observedReactivation ? ["bash"] : ["bash", "mcp"]);
  });

  it("does not claim gateway fallback ownership when the host active set is empty", async () => {
    const config = {
      settings: { disableProxyTool: false },
      mcpServers: { demo: { command: "demo", directTools: true } },
    };
    const search = { serverName: "demo", originalName: "search", prefixedName: "demo_search", description: "Search demo" };
    let specs: Array<typeof search> = [];
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools.mockImplementation(() => specs);
    mocks.reconnectServers.mockImplementation(async (currentState: any) => {
      currentState.onToolMetadataUpdated?.("demo", "command-reconnect");
    });
    mocks.initializeMcp.mockResolvedValue(state);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi({ unregisterTool: false });
    const activeTools = trackRuntimeToolActivation(api, ["bash"]);
    mcpAdapter(api);
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();
    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp")?.[1];

    // Register the direct tool while the gateway remains enabled, then let
    // the host empty its active set before fallback suppression is requested.
    specs = [search];
    await commandDef.handler("reconnect demo", { hasUI: false });
    expect(activeTools()).toContain("mcp");
    expect(activeTools()).toContain("demo_search");
    api.setActiveTools([]);
    config.settings.disableProxyTool = true;
    api.setActiveTools.mockClear();
    await commandDef.handler("reconnect demo", { hasUI: false });
    expect(activeTools()).toEqual([]);
    expect(api.setActiveTools).not.toHaveBeenCalled();

    specs = [];
    await commandDef.handler("reconnect demo", { hasUI: false });
    expect(activeTools()).toEqual([]);
    expect(api.setActiveTools).not.toHaveBeenCalled();
  });

  it("unregisters and re-registers the gateway when unregisterTool is available", async () => {
    const config = {
      settings: { disableProxyTool: true },
      mcpServers: { demo: { command: "demo", directTools: true } },
    };
    const search = { serverName: "demo", originalName: "search", prefixedName: "demo_search", description: "Search demo" };
    let specs: Array<typeof search> = [];
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools.mockImplementation(() => specs);
    mocks.reconnectServers.mockImplementation(async (currentState: any) => {
      currentState.onToolMetadataUpdated?.("demo", "command-reconnect");
    });
    mocks.initializeMcp.mockResolvedValue(state);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi();
    const tracked = trackRuntimeToolActivation(api, ["bash"]);
    const activeTools = tracked;
    mcpAdapter(api);
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();
    expect(activeTools()).toEqual(["bash", "mcp"]);
    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp")?.[1];

    specs = [search];
    await commandDef.handler("reconnect demo", { hasUI: false });
    expect(api.unregisterTool).toHaveBeenCalledWith("mcp");
    expect(activeTools()).toEqual(["bash", "demo_search"]);

    specs = [];
    await commandDef.handler("reconnect demo", { hasUI: false });
    expect(activeTools()).toEqual(["bash", "mcp"]);
  });


  it("returns the proxy connect result untouched when no direct tools were added", async () => {
    const config = {
      mcpServers: {
        demo: { command: "demo", directTools: true },
      },
    };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools.mockReturnValue([
      { serverName: "demo", originalName: "search", prefixedName: "demo_search", description: "Search demo" },
    ]);
    mocks.initializeMcp.mockResolvedValue(state);
    const connectResult = { content: [{ type: "text", text: "connected" }] };
    mocks.executeConnect.mockImplementation(async (currentState: any) => {
      currentState.onToolMetadataUpdated?.("demo", "proxy-connect");
      return connectResult;
    });

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi();
    trackRuntimeToolActivation(api, ["bash", "mcp"]);
    mcpAdapter(api);
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();
    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];

    expect(await proxyTool.execute("call-1", { connect: "demo" })).toBe(connectResult);
    expect(api.setActiveTools).not.toHaveBeenCalled();
  });

  it("attributes only the connected server's direct tools when another server registers during the connect", async () => {
    const config = {
      mcpServers: {
        demo: { command: "demo", directTools: true },
        other: { command: "other", directTools: true },
      },
    };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools
      .mockReturnValueOnce([])
      .mockReturnValueOnce([])
      .mockReturnValue([
        { serverName: "demo", originalName: "search", prefixedName: "demo_search", description: "Search demo" },
        { serverName: "other", originalName: "list", prefixedName: "other_list", description: "List other" },
      ]);
    mocks.initializeMcp.mockResolvedValue(state);
    const connectResult = { content: [{ type: "text", text: "connected" }], details: { mode: "connect" } };
    mocks.executeConnect.mockImplementation(async (currentState: any) => {
      // Another server's metadata refresh lands while this connect is in flight.
      currentState.onToolMetadataUpdated?.("other", "list-changed");
      currentState.onToolMetadataUpdated?.("demo", "proxy-connect");
      return connectResult;
    });

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi();
    trackRuntimeToolActivation(api, ["bash", "mcp"]);
    mcpAdapter(api);
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();
    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];

    const result = await proxyTool.execute("call-1", { connect: "demo" });

    expect(result.addedToolNames).toEqual(["demo_search"]);
    expect(api.setActiveTools).not.toHaveBeenCalled();
  });

  it("reports same-server overlapping connect discovery only once", async () => {
    const config = {
      mcpServers: {
        demo: { command: "demo", directTools: true },
      },
    };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools
      .mockReturnValueOnce([])
      .mockReturnValueOnce([])
      .mockReturnValue([
        { serverName: "demo", originalName: "search", prefixedName: "demo_search", description: "Search demo" },
      ]);
    mocks.initializeMcp.mockResolvedValue(state);
    const firstStarted = createDeferred<void>();
    const secondStarted = createDeferred<void>();
    const discovery = createDeferred<void>();
    let connectCount = 0;
    const connectResult = { content: [{ type: "text", text: "connected" }] };
    mocks.executeConnect.mockImplementation(async (currentState: any) => {
      const started = connectCount++ === 0 ? firstStarted : secondStarted;
      started.resolve();
      await discovery.promise;
      currentState.onToolMetadataUpdated?.("demo", "proxy-connect");
      return connectResult;
    });

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi();
    trackRuntimeToolActivation(api, ["bash", "mcp"]);
    mcpAdapter(api);
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();
    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];

    const firstConnect = proxyTool.execute("call-1", { connect: "demo" });
    await firstStarted.promise;
    const secondConnect = proxyTool.execute("call-2", { connect: "demo" });
    await secondStarted.promise;
    discovery.resolve();

    const [firstResult, secondResult] = await Promise.all([firstConnect, secondConnect]);

    expect(firstResult.addedToolNames).toEqual(["demo_search"]);
    expect(secondResult).not.toHaveProperty("addedToolNames");
  });

  it("reports same-server overlapping connect reactivation only once", async () => {
    const config = {
      mcpServers: {
        demo: { command: "demo", directTools: true },
      },
    };
    const search = { serverName: "demo", originalName: "search", prefixedName: "demo_search", description: "Search demo" };
    const restoredSearch = { ...search, description: "Search demo restored" };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools
      .mockReturnValueOnce([search])
      .mockReturnValueOnce([search])
      .mockReturnValueOnce([])
      .mockReturnValueOnce([restoredSearch])
      .mockReturnValue([restoredSearch]);
    mocks.initializeMcp.mockResolvedValue(state);
    const firstStarted = createDeferred<void>();
    const secondStarted = createDeferred<void>();
    const discovery = createDeferred<void>();
    let connectCount = 0;
    const connectResult = { content: [{ type: "text", text: "connected" }] };
    mocks.executeConnect.mockImplementation(async (currentState: any) => {
      const started = connectCount++ === 0 ? firstStarted : secondStarted;
      started.resolve();
      await discovery.promise;
      if (connectCount === 2) {
        currentState.onToolMetadataUpdated?.("demo", "list-changed");
        currentState.onToolMetadataUpdated?.("demo", "proxy-connect");
      }
      return connectResult;
    });

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi({ unregisterTool: false });
    trackRuntimeToolActivation(api, ["bash", "mcp"]);
    mcpAdapter(api);
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();
    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];

    const firstConnect = proxyTool.execute("call-1", { connect: "demo" });
    await firstStarted.promise;
    const secondConnect = proxyTool.execute("call-2", { connect: "demo" });
    await secondStarted.promise;
    discovery.resolve();

    const results = await Promise.all([firstConnect, secondConnect]);

    expect(results.map((result) => result.addedToolNames).filter(Boolean)).toEqual([["demo_search"]]);
  });

  it("keeps stale direct tools out of addedToolNames and deactivates them explicitly without unregisterTool", async () => {
    const config = {
      mcpServers: {
        demo: { command: "demo", directTools: true },
      },
    };
    const search = { serverName: "demo", originalName: "search", prefixedName: "demo_search", description: "Search demo" };
    const lookup = { serverName: "demo", originalName: "lookup", prefixedName: "demo_lookup", description: "Lookup demo" };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools
      .mockReturnValueOnce([search])
      .mockReturnValueOnce([search])
      .mockReturnValueOnce([lookup])
      .mockReturnValueOnce([lookup])
      .mockReturnValue([search]);
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.executeConnect.mockImplementation(async (currentState: any) => {
      currentState.onToolMetadataUpdated?.("demo", "proxy-connect");
      return { content: [{ type: "text", text: "connected" }] };
    });

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi({ unregisterTool: false });
    const activeTools = trackRuntimeToolActivation(api, ["bash", "mcp"]);
    mcpAdapter(api);
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();
    const activeBeforeConnect = activeTools();
    expect(activeBeforeConnect).toContain("demo_search");
    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];

    // Metadata replaced demo_search with demo_lookup: the removal is an explicit
    // active-set rewrite, the addition rides on the result.
    const replaced = await proxyTool.execute("call-1", { connect: "demo" });
    const activeAfterReplace = [...activeBeforeConnect.filter((name) => name !== "demo_search"), "demo_lookup"];
    expect(api.unregisterTool).toBeUndefined();
    expect(replaced.addedToolNames).toEqual(["demo_lookup"]);
    expect(api.setActiveTools).toHaveBeenCalledWith(activeAfterReplace);
    expect(activeTools()).toEqual(activeAfterReplace);

    // demo_search comes back: Pi does not re-activate a name it already knows,
    // so the adapter re-adds it and reports it on this result too.
    const restored = await proxyTool.execute("call-2", { connect: "demo" });
    expect(restored.addedToolNames).toEqual(["demo_search"]);
    expect(activeTools()).toEqual([...activeAfterReplace.filter((name) => name !== "demo_lookup"), "demo_search"]);
  });

  it("keeps hidden direct tool names reserved against namespace proxies during backoff", async () => {
    const { computeServerHash } = await import("../metadata-cache.ts");
    const failedDefinition = { command: "failed", directTools: true };
    const proxyDefinition = { command: "foo" };
    const config = {
      settings: { toolPrefix: "mcp" },
      mcpServers: {
        failed: failedDefinition,
        foo: proxyDefinition,
      },
    };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.loadMetadataCache.mockReturnValue({
      version: 1,
      servers: {
        foo: {
          configHash: computeServerHash(proxyDefinition),
          cachedAt: Date.now(),
          tools: [{ name: "run" }],
          resources: [],
        },
      },
    });
    mocks.resolveDirectTools.mockImplementation((_config, _cache, _prefix, _env, unavailableServers, reservedNames) => {
      reservedNames?.add("mcp__foo");
      if (unavailableServers?.has("failed")) {
        return [];
      }
      return [{
        serverName: "failed",
        originalName: "foo",
        prefixedName: "mcp__foo",
        description: "Failed direct",
      }];
    });
    mocks.initializeMcp.mockResolvedValue(state);

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    state.failureTracker.set("failed", Date.now());
    state.onToolMetadataUpdated?.("failed", "failure-backoff-started");

    expect(state.directToolCounts).toEqual(new Map());
    expect(api.registerTool).not.toHaveBeenCalledWith(expect.objectContaining({
      name: "mcp__foo",
      description: expect.stringContaining("Namespace-proxy"),
    }));
  });

  it("registers the namespace proxy before the first request when the cached listing is private", async () => {
    const definition = { command: "demo" };
    mocks.loadMcpConfig.mockReturnValue({ mcpServers: { demo: definition } });
    mocks.loadMetadataCache.mockReturnValue({
      version: 1,
      servers: { demo: cacheEntry(definition, { cacheScope: "private", ttlMs: 0 }) },
    });

    // The startup cache alone registers the proxy: no session_start, agent turn
    // or lazy connect has happened yet, so a resumed transcript that added
    // `mcp__demo` resolves its tool_addition block before the first request.
    const { api } = await loadAdapter();

    expect(registeredTool(api, "mcp__demo")).toBeDefined();
  });

  it("re-activates namespace proxies hidden during failure backoff without unregisterTool", async () => {
    const demoDefinition = { command: "demo" };
    // An eager server makes session_start initialize instead of deferring.
    const otherDefinition = { command: "other", lifecycle: "eager" };
    const config = { mcpServers: { demo: demoDefinition, other: otherDefinition } };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.loadMetadataCache.mockReturnValue({
      version: 1,
      servers: { demo: cacheEntry(demoDefinition), other: cacheEntry(otherDefinition) },
    });
    mocks.resolveDirectTools.mockReturnValue([]);
    mocks.initializeMcp.mockResolvedValue(state);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi({ unregisterTool: false });
    const activeTools = trackRuntimeToolActivation(api, ["bash", "mcp"]);
    mcpAdapter(api);
    await handlers.get("session_start")?.({}, {});
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
    expect(activeTools()).toEqual(expect.arrayContaining(["mcp__demo", "mcp__other"]));

    // The host deactivates mcp__other itself; the adapter must not undo that.
    api.setActiveTools(activeTools().filter((name) => name !== "mcp__other"));

    state.failureTracker.set("demo", Date.now());
    state.failureTracker.set("other", Date.now());
    state.onToolMetadataUpdated?.("demo", "failure-backoff-started");
    expect(api.unregisterTool).toBeUndefined();
    expect(activeTools()).not.toContain("mcp__demo");

    state.failureTracker.delete("demo");
    state.failureTracker.delete("other");
    state.onToolMetadataUpdated?.("demo", "failure-backoff-expired");

    expect(activeTools()).toContain("mcp__demo");
    expect(activeTools()).not.toContain("mcp__other");
  });

  it("publishes connected status only after replacing stale cached direct tools", async () => {
    const config = {
      settings: { disableProxyTool: true },
      mcpServers: {
        demo: { command: "demo-server", lifecycle: "keep-alive", directTools: true },
      },
    };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { demo: {} } });
    mocks.resolveDirectTools
      .mockReturnValueOnce([{
        serverName: "demo",
        originalName: "stale",
        prefixedName: "demo_stale",
        description: "Cached stale tool",
      }])
      .mockReturnValue([{
        serverName: "demo",
        originalName: "current",
        prefixedName: "demo_current",
        description: "Authoritative current tool",
      }]);
    mocks.initializeMcp.mockImplementation(async (_pi, _ctx, _owner, options) => {
      state.statusEvents = options.statusEvents;
      state.statusEvents?.emit(MCP_STATUS_EVENT, connectedStatusSnapshot(1));
      return state;
    });
    mocks.updateStatusBar.mockImplementation((currentState) => {
      currentState.statusEvents?.emit(MCP_STATUS_EVENT, connectedStatusSnapshot(1));
    });

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers, connectedSurfaces } = createStatusObservingPi();
    mcpAdapter(api);

    await handlers.get("session_start")?.({}, { hasUI: false });
    await new Promise((resolve) => setImmediate(resolve));

    expect(connectedSurfaces).toEqual([["demo_current"]]);
  });

  it("publishes an authoritative empty catalog only after removing stale cached direct tools", async () => {
    const config = {
      settings: { disableProxyTool: true },
      mcpServers: {
        demo: { command: "demo-server", lifecycle: "keep-alive", directTools: true },
      },
    };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { demo: {} } });
    mocks.resolveDirectTools
      .mockReturnValueOnce([{
        serverName: "demo",
        originalName: "stale",
        prefixedName: "demo_stale",
        description: "Cached stale tool",
      }])
      .mockReturnValue([]);
    mocks.initializeMcp.mockImplementation(async (_pi, _ctx, _owner, options) => {
      state.statusEvents = options.statusEvents;
      state.statusEvents?.emit(MCP_STATUS_EVENT, connectedStatusSnapshot(0));
      return state;
    });
    mocks.updateStatusBar.mockImplementation((currentState) => {
      currentState.statusEvents?.emit(MCP_STATUS_EVENT, connectedStatusSnapshot(0));
    });

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers, connectedSurfaces } = createStatusObservingPi();
    mcpAdapter(api);

    await handlers.get("session_start")?.({}, { hasUI: false });
    await new Promise((resolve) => setImmediate(resolve));

    expect(connectedSurfaces).toEqual([["mcp"]]);
  });

  it("removes stale direct tools and registers the proxy after metadata refresh", async () => {
    const config = {
      settings: { disableProxyTool: true },
      mcpServers: {
        demo: { command: "npx", args: ["-y", "demo-server"], directTools: true },
      },
    };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools
      .mockReturnValueOnce([
        { serverName: "demo", originalName: "search", prefixedName: "demo_search", description: "Search demo" },
      ])
      .mockReturnValueOnce([
        { serverName: "demo", originalName: "search", prefixedName: "demo_search", description: "Search demo" },
      ])
      .mockReturnValue([]);
    mocks.reconnectServers.mockImplementation(async (currentState: any) => {
      currentState.onToolMetadataUpdated?.("demo", "command-reconnect");
    });
    mocks.initializeMcp.mockResolvedValue(state);

    const { api, handlers } = await loadAdapter();

    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, {});
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp")?.[1];
    await commandDef.handler("reconnect demo", { hasUI: false });

    expect(api.unregisterTool).toHaveBeenCalledWith("demo_search");
    expect(api.setActiveTools).not.toHaveBeenCalled();
    expect(api.registerTool).toHaveBeenCalledWith(expect.objectContaining({ name: "mcp" }));
  });

  it("falls back to active-tool deactivation and reactivates re-added tools when unregisterTool is unavailable", async () => {
    const config = {
      settings: { disableProxyTool: true },
      mcpServers: {
        demo: { command: "npx", args: ["-y", "demo-server"], directTools: true },
      },
    };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools
      .mockReturnValueOnce([
        { serverName: "demo", originalName: "search", prefixedName: "demo_search", description: "Search demo" },
      ])
      .mockReturnValueOnce([
        { serverName: "demo", originalName: "search", prefixedName: "demo_search", description: "Search demo" },
      ])
      .mockReturnValueOnce([])
      .mockReturnValueOnce([
        { serverName: "demo", originalName: "search", prefixedName: "demo_search", description: "Search demo v2" },
      ]);
    mocks.reconnectServers.mockImplementation(async (currentState: any) => {
      currentState.onToolMetadataUpdated?.("demo", "command-reconnect");
    });
    mocks.initializeMcp.mockResolvedValue(state);

    const { api, handlers } = await loadAdapter({ unregisterTool: false });

    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, {});
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp")?.[1];
    await commandDef.handler("reconnect demo", { hasUI: false });

    expect(api.unregisterTool).toBeUndefined();
    expect(api.setActiveTools).toHaveBeenCalledWith(["bash", "mcp"]);

    await commandDef.handler("reconnect demo", { hasUI: false });

    expect(api.registerTool).toHaveBeenCalledWith(expect.objectContaining({
      name: "demo_search",
      description: "Search demo v2",
    }));
    expect(api.setActiveTools).toHaveBeenCalledWith(["bash", "mcp", "demo_search"]);
  });

  it("skips the proxy tool once direct tools are fully available", async () => {
    mocks.loadMcpConfig.mockReturnValue({
      mcpServers: {
        demo: { command: "npx", args: ["-y", "demo-server"], directTools: true },
      },
      settings: { disableProxyTool: true },
    });
    mocks.resolveDirectTools.mockReturnValue([
      {
        serverName: "demo",
        originalName: "search",
        prefixedName: "demo_search",
        description: "Search demo",
      },
    ]);

    const { api } = await loadAdapter();

    expect(api.registerTool).toHaveBeenCalledWith(expect.objectContaining({
      name: "demo_search",
      renderResult: expect.any(Function),
    }));
    expect(api.registerTool).not.toHaveBeenCalledWith(expect.objectContaining({ name: "mcp" }));
  });

  it("registers proxy args as string or object without patternProperties", async () => {
    const { api } = await loadAdapter();

    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    expect(proxyTool).toBeDefined();

    const argsSchema = proxyTool.parameters.properties.args;
    expect(argsSchema.anyOf).toEqual([
      expect.objectContaining({ type: "string" }),
      expect.objectContaining({ type: "object", additionalProperties: true }),
    ]);
    expect(JSON.stringify(argsSchema)).not.toContain("patternProperties");
    expect(proxyTool.parameters.properties.server.description).toContain("describe operations");
    expect(proxyTool.parameters.properties.searchMode.enum).toEqual(["lexical", "semantic"]);
  });

  it("adds the extract parameter only when settings.extraction is configured, leaving every other parameter as it was", async () => {
    const plain = registeredTool((await loadAdapter()).api, "mcp").parameters;
    vi.resetModules();
    mocks.loadMcpConfig.mockReturnValue({ mcpServers: {}, settings: { extraction: { allowedServers: ["demo"] } } });
    const configured = registeredTool((await loadAdapter()).api, "mcp").parameters;

    expect(plain.properties).not.toHaveProperty("extract");
    const { extract, ...rest } = configured.properties;
    expect(JSON.stringify({ ...configured, properties: rest })).toBe(JSON.stringify(plain));
    expect(extract).toMatchObject({ type: "object", additionalProperties: true });
    expect(extract.description).toContain("return only these typed values");
  });

  it.each([
    [{}, { a: "number" }, "Extraction is not configured. Set settings.extraction.allowedServers to use extract.", "extraction_not_configured"],
    [{ extraction: { allowedServers: ["demo"] } }, { a: "colour" }, 'Invalid extract: field "a" has an unknown type.', "invalid_extract"],
    [{ extraction: { allowedServers: ["demo"] } }, {}, "Invalid extract: extract needs 1 to 16 fields.", "invalid_extract"],
  ])("refuses extract before any MCP call (settings %j, extract %j)", async (settings, extract, text, error) => {
    const state = createState();
    state.config = { mcpServers: {}, settings };
    mocks.initializeMcp.mockResolvedValue(state);
    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});

    const result = await registeredTool(api, "mcp").execute("call-1", { tool: "demo_search", extract });

    expect(result.content).toEqual([{ type: "text", text }]);
    expect(result.details).toMatchObject({ mode: "call", error });
    expect(mocks.executeCall).not.toHaveBeenCalled();
  });

  it("forwards explicit semantic search mode, the request signal, and Pi's classifier registry", async () => {
    const state = createState();
    const result = { content: [{ type: "text", text: "semantic results" }], details: { mode: "search", matches: [] } };
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.executeSearch.mockResolvedValue(result);
    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    const signal = new AbortController().signal;
    const modelRegistry = { classify: vi.fn(), findOfType: vi.fn(), getProviderAuthStatus: vi.fn() };

    await expect(registeredTool(api, "mcp").execute("search-1", {
      search: "find by meaning",
      searchMode: "semantic",
    }, signal, undefined, { modelRegistry })).resolves.toBe(result);
    expect(mocks.executeSearch).toHaveBeenCalledWith(
      state, "find by meaning", undefined, undefined, undefined, undefined, undefined, "semantic", signal, modelRegistry,
    );
  });

  it("forwards the server selector for describe operations", async () => {
    const state = createState();
    const describeResult = {
      content: [{ type: "text", text: "description" }],
      details: { mode: "describe", server: "codegraph" },
    };
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.executeGuardedDescribe.mockReturnValue(describeResult);

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();

    const gateway = registeredTool(api, "mcp");
    expect(await gateway.execute("describe-1", {
      describe: "codegraph_explore",
      server: "codegraph",
    })).toBe(describeResult);

    expect(mocks.executeGuardedDescribe).toHaveBeenCalledWith(state, "codegraph_explore", "codegraph", undefined);
  });

  it("rejects a pending describe result after the session is replaced", async () => {
    const state = createState();
    const describeResult = { content: [{ type: "text", text: "stale description" }], details: { mode: "describe" } };
    const pendingDescribe = createDeferred<typeof describeResult>();
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.executeGuardedDescribe.mockReturnValue(pendingDescribe.promise);
    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();
    const execution = registeredTool(api, "mcp").execute("describe-pending", { describe: "demo_search" });
    await vi.waitFor(() => expect(mocks.executeGuardedDescribe).toHaveBeenCalledOnce());

    await handlers.get("session_start")?.({}, {});
    pendingDescribe.resolve(describeResult);

    await expect(execution).rejects.toThrow("MCP extension session restarted");
  });

  it("forwards native object proxy args into executeCall", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.executeCall.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });

    const { api, handlers } = await loadAdapter();

    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, {});
    await Promise.resolve();
    await Promise.resolve();

    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    expect(proxyTool).toBeDefined();

    await proxyTool.execute("call-1", { tool: "demo_search", args: { q: "hello", limit: 10 } });

    expect(mocks.executeCall).toHaveBeenCalledWith(
      state,
      "demo_search",
      { q: "hello", limit: 10 },
      undefined,
      expect.any(Function),
      undefined,
      undefined,
      undefined,
      "call-1",
      undefined,
    );
  });

  it("rejects gateway params nested inside proxy args", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.executeCall.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    mocks.executeSearch.mockResolvedValue({ content: [{ type: "text", text: "results" }] });

    const { api, handlers } = await loadAdapter();

    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, {});
    await Promise.resolve();
    await Promise.resolve();

    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    await expect(proxyTool.execute("call-1", { args: '{"search":"screenshot","limit":3}' })).rejects.toThrow(
      "Gateway params were nested inside `args`; pass them top-level",
    );
    await expect(proxyTool.execute("call-2", { args: { tool: "demo_search", args: { q: "hello" }, server: "demo" } })).rejects.toThrow(
      "Gateway params were nested inside `args`; pass them top-level",
    );

    expect(mocks.executeSearch).not.toHaveBeenCalled();
    expect(mocks.executeCall).not.toHaveBeenCalled();
    expect(mocks.executeStatus).not.toHaveBeenCalled();
  });

  it("rejects non-gateway params nested inside proxy args", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);

    const { api, handlers } = await loadAdapter();

    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, {});
    await Promise.resolve();
    await Promise.resolve();

    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    await expect(proxyTool.execute("call-1", { args: '{"query":"screenshot"}' })).rejects.toThrow(
      "Gateway params were nested inside `args`; pass them top-level",
    );
    await expect(proxyTool.execute("call-2", { args: "" })).rejects.toThrow(
      "Gateway params were nested inside `args`; pass them top-level",
    );
    expect(mocks.executeStatus).not.toHaveBeenCalled();
  });

  it("routes manual auth actions through the proxy tool", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.executeAuthStart.mockResolvedValue({ content: [{ type: "text", text: "auth url" }] });
    mocks.executeAuthComplete.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });

    const { api, handlers } = await loadAdapter();

    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, {});
    await Promise.resolve();
    await Promise.resolve();

    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    expect(proxyTool).toBeDefined();

    await proxyTool.execute("call-1", { action: "auth-start", server: "demo" });
    await proxyTool.execute("call-2", {
      action: "auth-complete",
      server: "demo",
      args: '{"redirectUrl":"http://localhost:19876/callback?code=abc&state=state"}',
    });

    expect(mocks.executeAuthStart).toHaveBeenCalledWith(state, "demo");
    expect(mocks.executeAuthComplete).toHaveBeenCalledWith(
      state,
      "demo",
      "http://localhost:19876/callback?code=abc&state=state",
    );
  });

  it("rejects an unknown proxy action instead of running another mode", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);

    const { api, handlers } = await loadAdapter();

    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, {});
    await Promise.resolve();
    await Promise.resolve();

    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    const result = await proxyTool.execute("call-1", { server: "wiki", action: "stale-key", args: '{"page":"home"}' });

    expect(result.content[0].text).toBe(
      "Unknown action \"stale-key\". Valid actions: 'install', 'ui-messages', 'auth-start', 'auth-complete', or 'save-script'.",
    );
    expect(result.details).toEqual({ mode: "action", error: "unknown_action", action: "stale-key" });
    expect(mocks.executeList).not.toHaveBeenCalled();
    expect(mocks.executeStatus).not.toHaveBeenCalled();
  });

  it("forwards the proxy tool AbortSignal into executeCall", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.executeCall.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });

    const { api, handlers } = await loadAdapter();

    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, {});
    await Promise.resolve();
    await Promise.resolve();

    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    expect(proxyTool).toBeDefined();

    const controller = new AbortController();
    await proxyTool.execute(
      "call-1",
      { tool: "demo_search", args: '{"q":"hello"}' },
      controller.signal,
    );

    expect(mocks.executeCall).toHaveBeenCalledWith(
      state,
      "demo_search",
      { q: "hello" },
      undefined,
      expect.any(Function),
      controller.signal,
      undefined,
      undefined,
      "call-1",
      undefined,
    );
  });

  it("exports createMcpAdapter while retaining the default adapter export", async () => {
    const adapterModule = await import("../index.ts");
    expect(adapterModule.createMcpAdapter).toBeTypeOf("function");
    expect(adapterModule.default).toBeTypeOf("function");

    const { api } = createPi();
    adapterModule.default(api);
    expect(mocks.loadMcpConfig).toHaveBeenCalledWith(undefined);
  });

  it("uses only the supplied config for early registration and session initialization", async () => {
    const config = {
      mcpServers: {
        memory: { url: "https://memory.example.com/mcp", directTools: true },
      },
      settings: { disableProxyTool: true as const },
    };
    mocks.getConfigPathFromArgv.mockReturnValue("/ambient/argv.json");
    mocks.resolveDirectTools.mockReturnValue([{
      serverName: "memory",
      originalName: "search",
      prefixedName: "memory_search",
      description: "Search",
    }]);
    const state = createState();
    state.config = structuredClone(config);
    mocks.initializeMcp.mockResolvedValue(state);

    const { createMcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi();
    createMcpAdapter({ config })(api);

    expect(mocks.loadMcpConfig).not.toHaveBeenCalled();
    expect(mocks.getConfigPathFromArgv).not.toHaveBeenCalled();
    expect(mocks.resolveDirectTools).toHaveBeenCalledWith(
      expect.objectContaining({ mcpServers: { memory: config.mcpServers.memory } }),
      null,
      "server",
      undefined,
      expect.any(Set),
      expect.any(Set),
    );
    expect(api.registerTool).toHaveBeenCalledWith(expect.objectContaining({ name: "memory_search" }));
    expect(api.registerTool).not.toHaveBeenCalledWith(expect.objectContaining({ name: "mcp" }));

    await handlers.get("session_start")?.({}, { hasUI: false });
    expect(mocks.initializeMcp).toHaveBeenCalledWith(
      api,
      expect.any(Object),
      expect.any(Object),
      expect.objectContaining({ config: expect.objectContaining({ mcpServers: config.mcpServers }) }),
    );
    expect(mocks.initializeMcp.mock.calls[0][3].config).not.toBe(config);
  });

  it("refuses to save a script tool when the adapter uses programmatic configuration", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    const { createMcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi();
    createMcpAdapter({ config: { mcpServers: {} } })(api);
    await handlers.get("session_start")?.({}, { hasUI: false });
    const select = vi.fn();
    const result = await registeredTool(api, "mcp").execute("save-1", { action: "save-script", args: { name: "greet", description: "D", code: "return 1;" } }, undefined, undefined,
      { cwd: "/tmp/project", hasUI: true, mode: "tui", isProjectTrusted: () => true, ui: { select, editor: vi.fn() } });

    expect(result).toEqual({
      content: [{ type: "text", text: "Saving a script tool is unavailable when the adapter uses programmatic configuration." }],
      details: { mode: "save-script", name: "greet", error: "programmatic_config" },
    });
    expect(select).not.toHaveBeenCalled();
  });

  it("keeps programmatic relative Claude plugin paths stable when the session cwd differs", async () => {
    const processCwd = "/process-project";
    const sessionCwd = "/active-project";
    vi.spyOn(process, "cwd").mockReturnValue(processCwd);
    const config = {
      mcpServers: {},
      claudePlugins: [{ path: "./plugins/local", mcp: true, skills: true }],
    };
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);

    const { createMcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi();
    createMcpAdapter({ config })(api);

    const expectedPath = resolve(processCwd, "./plugins/local");
    expect(mocks.resolveConfiguredClaudePluginMcp.mock.calls[0]?.[0]).toEqual({
      mcpServers: {},
      claudePlugins: [{ path: expectedPath, mcp: true, skills: true }],
    });

    await handlers.get("session_start")?.({}, { hasUI: false, mode: "print", cwd: sessionCwd });
    await Promise.resolve();
    const runtimeConfig = mocks.initializeMcp.mock.calls[0]?.[3].config;
    expect(runtimeConfig.claudePlugins[0].path).toBe(expectedPath);
    expect(mocks.initializeMcp.mock.calls[0]?.[1].cwd).toBe(sessionCwd);

    const discover = handlers.get("resources_discover")!;
    discover({ cwd: sessionCwd, reason: "reload" });
    expect(mocks.discoverConfiguredClaudePluginSkills.mock.calls[0]?.[0].claudePlugins[0].path).toBe(expectedPath);
    expect(mocks.discoverConfiguredClaudePluginSkills.mock.calls[0]?.[1]).toBe(sessionCwd);
  });

  it("adds strict direct-tool argument preparation only when configured", async () => {
    const inputSchema = {
      type: "object",
      required: ["filter"],
      properties: {
        filter: {
          type: "object",
          required: ["site"],
          properties: { site: { type: "string" } },
        },
      },
    };
    mocks.resolveDirectTools.mockReturnValue([{
      serverName: "memory",
      originalName: "search",
      prefixedName: "memory_search",
      description: "Search",
      inputSchema,
    }]);
    const { createMcpAdapter } = await import("../index.ts");
    const strictPi = createPi();
    createMcpAdapter({
      config: {
        mcpServers: { memory: { command: "memory", directTools: true } },
        settings: { strictDirectToolArguments: true },
      },
    })(strictPi.api);
    const strictTool = strictPi.api.registerTool.mock.calls.find(
      ([tool]: [Record<string, unknown>]) => tool.name === "memory_search",
    )?.[0];

    expect(strictTool.prepareArguments({ filter: '{"site":"north"}' })).toEqual({
      filter: { site: "north" },
    });

    const leanPi = createPi();
    createMcpAdapter({
      config: { mcpServers: { memory: { command: "memory", directTools: true } } },
    })(leanPi.api);
    const leanTool = leanPi.api.registerTool.mock.calls.find(
      ([tool]: [Record<string, unknown>]) => tool.name === "memory_search",
    )?.[0];
    expect(leanTool).not.toHaveProperty("prepareArguments");
  });

  it("accepts a bound argument the caller still sends under strict argument checks", async () => {
    const { prepareDirectToolArguments } = await vi.importActual<typeof import("../direct-tool-surface.ts")>("../direct-tool-surface.ts");
    mocks.prepareDirectToolArguments.mockImplementation(prepareDirectToolArguments);
    mocks.resolveDirectTools.mockReturnValue([{
      serverName: "memory",
      originalName: "search",
      prefixedName: "memory_search",
      description: "Search",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, additionalProperties: false },
      boundArguments: ["siteId"],
    }]);
    const { createMcpAdapter } = await import("../index.ts");
    const pi = createPi();
    createMcpAdapter({
      config: {
        mcpServers: { memory: { command: "memory", directTools: true, toolArguments: { siteId: "north" } } },
        settings: { strictDirectToolArguments: true },
      },
    })(pi.api);
    const tool = pi.api.registerTool.mock.calls.find(([tool]: [Record<string, unknown>]) => tool.name === "memory_search")?.[0];

    expect(tool.prepareArguments({ query: "x", siteId: "south" })).toEqual({ query: "x" });
    expect(() => tool.prepareArguments({ query: "x", other: 1 })).toThrow(/do not match/);
  });

  it("snapshots caller config and isolates separate factories", async () => {
    const firstConfig = { mcpServers: { first: { url: "https://first.example.com/mcp" } } };
    const secondConfig = { mcpServers: { second: { url: "https://second.example.com/mcp" } } };
    const firstAdapter = (await import("../index.ts")).createMcpAdapter({ config: firstConfig });
    const secondAdapter = (await import("../index.ts")).createMcpAdapter({ config: secondConfig });
    firstConfig.mcpServers.first.url = "https://mutated.example.com/mcp";

    const firstPi = createPi();
    const secondPi = createPi();
    firstAdapter(firstPi.api);
    secondAdapter(secondPi.api);

    expect(mocks.resolveDirectTools.mock.calls.at(-2)?.[0]).toEqual({
      mcpServers: { first: { url: "https://first.example.com/mcp" } },
    });
    expect(mocks.resolveDirectTools.mock.calls.at(-1)?.[0]).toEqual(secondConfig);
  });

  it("reads Pi's mcp.json files only when Pi supports MCP, decided before the first config load", async () => {
    const { createMcpAdapter, default: defaultAdapter } = await import("../index.ts");
    defaultAdapter({ ...createPi().api, registerMcpServer: vi.fn() });
    expect(mocks.setPiMcpConfigEnabled.mock.calls).toEqual([[true]]);
    expect(mocks.setPiMcpConfigEnabled.mock.invocationCallOrder[0]).toBeLessThan(mocks.loadMcpConfig.mock.invocationCallOrder[0]!);

    defaultAdapter(createPi().api);
    expect(mocks.setPiMcpConfigEnabled.mock.calls).toEqual([[true], [false]]);

    // An in-memory config reads no files, so it leaves the setting alone.
    createMcpAdapter({ config: { mcpServers: {} } })({ ...createPi().api, registerMcpServer: vi.fn() });
    expect(mocks.setPiMcpConfigEnabled.mock.calls).toEqual([[true], [false]]);
  });

  it("gives configPath precedence without changing the default argv path", async () => {
    mocks.getConfigPathFromArgv.mockReturnValue("/argv.json");
    const { createMcpAdapter, default: defaultAdapter } = await import("../index.ts");
    const configured = createMcpAdapter({ configPath: "/factory.json" });
    configured(createPi().api);
    expect(mocks.loadMcpConfig).toHaveBeenCalledWith("/factory.json");
    expect(mocks.getConfigPathFromArgv).not.toHaveBeenCalled();

    mocks.loadMcpConfig.mockClear();
    mocks.getConfigPathFromArgv.mockClear();
    defaultAdapter(createPi().api);
    expect(mocks.getConfigPathFromArgv).toHaveBeenCalledTimes(1);
    expect(mocks.loadMcpConfig).toHaveBeenCalledWith("/argv.json");
  });

  it("warns once at session start and surfaces the legacy-config notice in status", async () => {
    const notice = "pi-mcp-adapter no longer reads /project/.pi/mcp.json. Move it with: mv old new";
    mocks.getLegacyMcpMigrationNotices.mockReturnValue([notice]);
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    const { api, handlers } = await loadAdapter();
    const ui = { notify: vi.fn() };

    await handlers.get("session_start")?.({}, { hasUI: true, ui, cwd: "/project" });
    await Promise.resolve();
    await Promise.resolve();
    expect(ui.notify).toHaveBeenCalledTimes(1);
    expect(ui.notify).toHaveBeenCalledWith(notice, "warning");

    await registeredTool(api, "mcp").execute("status", {});
    expect(mocks.executeStatus).toHaveBeenCalledWith(expect.objectContaining({ migrationNotices: [notice] }));
  });

  it("warns at session start about script tools that were not loaded, apart from the migration notices", async () => {
    const issue = '/project/.pi/mcp-adapter.json: script tool "Bad" was not loaded — its name must start with a lowercase letter.';
    const state = createState();
    // What initializeMcp found when it loaded the config files.
    state.scriptToolLoadIssues = [issue];
    mocks.initializeMcp.mockResolvedValue(state);
    const { api, handlers } = await loadAdapter();
    const ui = { notify: vi.fn() };

    await handlers.get("session_start")?.({}, { hasUI: true, ui, cwd: "/project" });
    await vi.waitFor(() => expect(ui.notify).toHaveBeenCalledWith(issue, "warning"));
    expect(ui.notify).toHaveBeenCalledTimes(1);
    expect(ui.notify).toHaveBeenCalledWith(issue, "warning");

    await registeredTool(api, "mcp").execute("status", {});
    expect(mocks.executeStatus).toHaveBeenCalledWith(expect.objectContaining({ migrationNotices: [], scriptToolIssues: [issue] }));
  });

  it("uses status notifications instead of ambient panels in memory-config mode", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    const { createMcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi();
    createMcpAdapter({ config: { mcpServers: { memory: { url: "https://memory.example.com/mcp" } } } })(api);
    const ui = { notify: vi.fn() };
    await handlers.get("session_start")?.({}, { hasUI: true, ui });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp")?.[1];
    await commandDef.handler("setup", { hasUI: true, ui });
    await commandDef.handler("disable memory", { hasUI: true, ui });
    await commandDef.handler("status", { hasUI: true, ui });
    const authDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp-auth")?.[1];
    await authDef.handler("", { hasUI: true, ui });

    expect(mocks.openMcpSetup).not.toHaveBeenCalled();
    expect(mocks.openMcpPanel).not.toHaveBeenCalled();
    expect(mocks.openMcpAuthPanel).not.toHaveBeenCalled();
    expect(mocks.writeProjectServerDisabledOverride).not.toHaveBeenCalled();
    expect(mocks.showStatus).toHaveBeenCalled();
    expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("in-memory"), "info");
  });

  it("starts a replacement init immediately and shuts down stale init results", async () => {
    const first = createDeferred<any>();
    const second = createDeferred<any>();
    mocks.initializeMcp
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const { handlers } = await loadAdapter();

    const sessionStart = handlers.get("session_start");
    expect(sessionStart).toBeTypeOf("function");

    await sessionStart?.({}, {});
    expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);
    expect(mocks.shutdownOAuth).not.toHaveBeenCalled();
    const firstRuntime = mocks.createOAuthRuntime.mock.results[0].value;

    await sessionStart?.({}, {});
    expect(mocks.initializeMcp).toHaveBeenCalledTimes(2);
    expect(mocks.shutdownOAuth).toHaveBeenCalledTimes(1);
    expect(mocks.shutdownOAuth).toHaveBeenCalledWith(firstRuntime);

    const activeState = createState();
    second.resolve(activeState);
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(activeState));

    expect(activeState.lifecycle.gracefulShutdown).not.toHaveBeenCalled();

    const staleState = createState();
    first.resolve(staleState);
    await vi.waitFor(() => expect(mocks.flushMetadataCache).toHaveBeenCalledWith(staleState));

    expect(mocks.updateStatusBar).not.toHaveBeenCalledWith(staleState);
    expect(staleState.lifecycle.gracefulShutdown).toHaveBeenCalledTimes(1);
  });

  it("does not let stale init finalization publish status or clear a newer init promise", async () => {
    const first = createDeferred<any>();
    const second = createDeferred<any>();
    mocks.initializeMcp.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    mocks.executeStatus.mockReturnValue({ content: [{ type: "text", text: "ready" }] });

    const { api, handlers } = await loadAdapter();
    const sessionStart = handlers.get("session_start")!;
    await sessionStart({}, {});
    await sessionStart({}, {});

    const gateway = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    const pendingGateway = gateway.execute("pending", {}, undefined, undefined, { hasUI: false, cwd: "/two" });
    api.events.emit.mockClear();
    const staleState = createState();
    staleState.statusEvents = api.events;
    first.resolve(staleState);
    await vi.waitFor(() => expect(mocks.flushMetadataCache).toHaveBeenCalledWith(staleState));

    expect(mocks.updateStatusBar).not.toHaveBeenCalledWith(staleState);
    expect(api.events.emit).not.toHaveBeenCalledWith(MCP_STATUS_EVENT, expect.objectContaining({ connectedCount: 0 }));
    expect(mocks.executeStatus).not.toHaveBeenCalled();

    const activeState = createState();
    second.resolve(activeState);
    await expect(pendingGateway).resolves.toEqual({ content: [{ type: "text", text: "ready" }] });
    expect(mocks.updateStatusBar).toHaveBeenCalledWith(activeState);
  });

  it("initializes MCP at extension load when a server requests startup connection", async () => {
    mocks.loadMcpConfig.mockReturnValue({
      mcpServers: {
        demo: { url: "http://localhost:3999/mcp", lifecycle: "eager" },
      },
    });
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.executeStatus.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });

    const { api } = await loadAdapter();

    await new Promise((resolve) => setImmediate(resolve));
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);
    const loadCtx = mocks.initializeMcp.mock.calls[0][1];
    expect(loadCtx.hasUI).toBe(false);
    expect(loadCtx.mode).toBe("print");
    expect(loadCtx.cwd).toBe(process.cwd());

    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    expect(proxyTool).toBeDefined();

    await proxyTool.execute("call-1", {});
    expect(mocks.executeStatus).toHaveBeenCalledWith(state);
  });

  it("does not fail load-time tool sync before Pi action methods are bound", async () => {
    mocks.loadMcpConfig.mockReturnValue({
      mcpServers: {
        demo: { url: "http://localhost:3999/mcp", lifecycle: "eager" },
      },
    });
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const { default: mcpAdapter } = await import("../index.ts");
    const { api } = createPi();
    api.getActiveTools.mockImplementation(() => {
      throw new Error("Extension runtime not initialized. Action methods cannot be called during extension loading.");
    });
    mcpAdapter(api);

    await new Promise((resolve) => setImmediate(resolve));
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);
    expect(mocks.updateStatusBar).toHaveBeenCalledWith(state);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("does not initialize at load when startup servers are absent or disabled", async () => {
    mocks.loadMcpConfig.mockReturnValue({
      mcpServers: {
        lazy: { command: "npx", args: ["-y", "demo-server"] },
        disabledEager: { url: "http://localhost:3999/mcp", lifecycle: "eager", disabled: true },
      },
    });

    await loadAdapter();

    await new Promise((resolve) => setImmediate(resolve));

    expect(mocks.initializeMcp).not.toHaveBeenCalled();
  });

  it("reuses first-use initialization started while session_start awaits prior cleanup", async () => {
    const firstState = createState();
    const cleanup = createDeferred<void>();
    firstState.lifecycle.gracefulShutdown.mockReturnValue(cleanup.promise);
    const secondInitialization = createDeferred<any>();
    const secondState = createState();
    mocks.initializeMcp
      .mockResolvedValueOnce(firstState)
      .mockReturnValueOnce(secondInitialization.promise);
    mocks.executeStatus.mockReturnValue({ content: [{ type: "text", text: "ready" }] });

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false, cwd: "/one" });
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(firstState));

    const restarting = Promise.resolve(handlers.get("session_start")?.({}, { hasUI: false, cwd: "/two" }));
    await vi.waitFor(() => expect(firstState.lifecycle.gracefulShutdown).toHaveBeenCalledTimes(1));
    const gateway = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    const firstUse = gateway.execute("racing", {}, undefined, undefined, { hasUI: false, cwd: "/two" });
    await vi.waitFor(() => expect(mocks.initializeMcp).toHaveBeenCalledTimes(2));

    cleanup.resolve(undefined);
    await restarting;
    expect(mocks.initializeMcp).toHaveBeenCalledTimes(2);

    secondInitialization.resolve(secondState);
    await expect(firstUse).resolves.toEqual({ content: [{ type: "text", text: "ready" }] });
    expect(mocks.initializeMcp).toHaveBeenCalledTimes(2);
    expect(mocks.updateStatusBar).toHaveBeenCalledWith(secondState);
  });

  it.each(["core", "OAuth"])("rejects delayed %s import work after shutdown", async (moduleName) => {
    vi.resetModules();
    const gate = createDeferred<void>();
    if (moduleName === "core") {
      vi.doMock("../init.ts", async () => {
        mocks.coreModuleStarted();
        await gate.promise;
        return {
          initializeMcp: initializeMcpResolvingTrust,
          clearFailure: mocks.clearFailure,
          lazyConnect: mocks.lazyConnect,
          updateStatusBar: mocks.updateStatusBar,
          flushMetadataCache: mocks.flushMetadataCache,
          updateMetadataCache: mocks.updateMetadataCache,
          notifyToolMetadataUpdated: mocks.notifyToolMetadataUpdated,
          refreshExecutorCatalog: vi.fn(),
        };
      });
    } else {
      vi.doMock("../mcp-auth-flow.ts", async () => {
        mocks.oauthModuleStarted();
        await gate.promise;
        return {
          initializeOAuth: mocks.initializeOAuth,
          createOAuthRuntime: mocks.createOAuthRuntime,
          shutdownOAuth: mocks.shutdownOAuth,
        };
      });
    }

    try {
      const { handlers } = await loadAdapter();
      const starting = Promise.resolve(handlers.get("session_start")?.({}, { hasUI: false }));
      await vi.waitFor(() => expect(
        moduleName === "core" ? mocks.coreModuleStarted : mocks.oauthModuleStarted,
      ).toHaveBeenCalledTimes(1));

      const shutdown = Promise.resolve(handlers.get("session_shutdown")?.());
      gate.resolve(undefined);
      await Promise.all([starting, shutdown]);

      expect(mocks.initializeMcp).not.toHaveBeenCalled();
      expect(mocks.createOAuthRuntime).not.toHaveBeenCalled();
    } finally {
      gate.resolve(undefined);
    }
  });

  it("defers a cache-backed lazy runtime and coalesces concurrent first operations", async () => {
    const definition = { command: "demo" };
    const config = cacheLazyServer(definition);
    const initializing = createDeferred<any>();
    const state = createState();
    state.config = config;
    mocks.initializeMcp.mockReturnValue(initializing.promise);
    mocks.executeStatus.mockReturnValue({ content: [{ type: "text", text: "ready" }] });

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false });
    await new Promise((resolve) => setImmediate(resolve));
    expect(mocks.initializeMcp).not.toHaveBeenCalled();

    const gateway = registeredTool(api, "mcp");
    const ctx = { hasUI: false, cwd: "/tmp", mode: "print" };
    const first = gateway.execute("one", {}, undefined, undefined, ctx);
    const second = gateway.execute("two", {}, undefined, undefined, ctx);
    await vi.waitFor(() => expect(mocks.initializeMcp).toHaveBeenCalledTimes(1));

    initializing.resolve(state);
    await Promise.all([first, second]);
    expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);
    expect(mocks.executeStatus).toHaveBeenCalledTimes(2);
  });

  it("keeps the gateway for a valid direct server plus a zero-TTL proxy-only server", async () => {
    const actualDirectTools = await vi.importActual<typeof import("../direct-tool-surface.ts")>("../direct-tool-surface.ts");
    const validDirect = { command: "valid-direct", directTools: true };
    const zeroTtlProxy = { command: "zero-ttl-proxy" };
    const config = {
      settings: { deferWithMissingMetadata: true, disableProxyTool: true },
      mcpServers: { validDirect, zeroTtlProxy },
    };
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.loadMetadataCache.mockReturnValue({
      version: 1,
      servers: { validDirect: cacheEntry(validDirect), zeroTtlProxy: cacheEntry(zeroTtlProxy, { ttlMs: 0 }) },
    });
    mocks.resolveDirectTools.mockImplementation(actualDirectTools.resolveDirectTools);

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false });

    expect(mocks.initializeMcp).not.toHaveBeenCalled();
    expect(registeredTool(api, "mcp")).toBeDefined();
    expect(registeredTool(api, "validDirect_search")).toBeDefined();
    // A zero-TTL listing is not valid for discovery, but its proxy still guards
    // resumed transcripts that added `mcp__<server>` (#1002).
    expect(registeredTool(api, "mcp__zeroTtlProxy")).toBeDefined();
  });

  it("renders the large direct-tools advisory once without writing it to the UI console", async () => {
    const config = { mcpServers: { demo: { command: "demo", directTools: true } } };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools.mockReturnValueOnce([]).mockReturnValue(largeDirectToolSpecs());
    mocks.initializeMcp.mockResolvedValue(state);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const notify = vi.fn();

    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: true, ui: { notify } });
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
    state.onToolMetadataUpdated?.("demo", "resync");

    expect(notify.mock.calls.filter(([, level]) => level === "warning")).toEqual([
      [expect.stringContaining("75+ direct tools"), "warning"],
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not pre-deliver the previous runtime's advisory after session config suppresses it", async () => {
    const config = { mcpServers: { demo: { command: "demo", directTools: true } } };
    const suppressedConfig = { ...config, settings: { warnOnLargeDirectTools: false } };
    const firstState = createState();
    firstState.config = config;
    const secondState = createState();
    secondState.config = suppressedConfig;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools.mockReturnValue(largeDirectToolSpecs());
    mocks.initializeMcp.mockResolvedValueOnce(firstState).mockResolvedValueOnce(secondState);
    const firstNotify = vi.fn();

    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: true, ui: { notify: firstNotify } });
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(firstState));
    expect(firstNotify).toHaveBeenCalledWith(expect.stringContaining("75+ direct tools"), "warning");

    mocks.loadMcpConfig.mockReturnValue(suppressedConfig);
    const secondNotify = vi.fn();
    await handlers.get("session_start")?.({}, { hasUI: true, ui: { notify: secondNotify } });
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(secondState));

    expect(secondNotify.mock.calls.filter(([, level]) => level === "warning")).toEqual([]);
  });

  it("renders the advisory from fresh cache-backed deferred config without initializing", async () => {
    const definition = { command: "demo", directTools: true };
    const config = cacheLazyServer(definition);
    mocks.resolveDirectTools.mockReturnValue(largeDirectToolSpecs());
    const notify = vi.fn();
    const setStatus = vi.fn();

    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: true, ui: { notify, setStatus } });

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("75+ direct tools"), "warning");
    expect(mocks.initializeMcp).not.toHaveBeenCalled();

    mocks.loadMcpConfig.mockReturnValue({ ...config, settings: { warnOnLargeDirectTools: false } });
    const secondNotify = vi.fn();
    await handlers.get("session_start")?.({}, { hasUI: true, ui: { notify: secondNotify, setStatus } });

    expect(secondNotify).not.toHaveBeenCalled();
    expect(mocks.initializeMcp).not.toHaveBeenCalled();
  });

  it("suppresses the session advisory when warnOnLargeDirectTools is false", async () => {
    const definition = { command: "demo", directTools: true };
    const config = cacheLazyServer(definition);
    config.settings = { warnOnLargeDirectTools: false };
    mocks.resolveDirectTools.mockReturnValue(largeDirectToolSpecs());
    const notify = vi.fn();

    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: true, ui: { notify, setStatus: vi.fn() } });

    expect(notify).not.toHaveBeenCalled();
  });

  it("writes the large direct-tools advisory to the console once in a non-UI session", async () => {
    const config = { mcpServers: { demo: { command: "demo", directTools: true } } };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools.mockReturnValueOnce([]).mockReturnValue(largeDirectToolSpecs());
    mocks.initializeMcp.mockResolvedValue(state);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false });
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
    state.onToolMetadataUpdated?.("demo", "resync");

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("75+ direct tools"));
  });

  it("stops deferred startup when advisory notification synchronously shuts down the session", async () => {
    const definition = { command: "demo", directTools: true };
    cacheLazyServer(definition);
    mocks.resolveDirectTools.mockReturnValue(largeDirectToolSpecs());
    const setStatus = vi.fn();
    const { handlers } = await loadAdapter();
    let shutdown: Promise<unknown> | undefined;
    const notify = vi.fn(() => {
      shutdown = Promise.resolve(handlers.get("session_shutdown")?.());
    });

    await handlers.get("session_start")?.({}, { hasUI: true, ui: { notify, setStatus } });
    await shutdown;

    expect(notify).toHaveBeenCalledTimes(1);
    expect(setStatus).not.toHaveBeenCalled();
    expect(mocks.initializeMcp).not.toHaveBeenCalled();
  });

  it("publishes a themed config-derived footer while keeping the cached runtime deferred", async () => {
    const enabled = { command: "demo" };
    const config = {
      settings: { showStatusIcon: false },
      mcpServers: { demo: enabled, paused: { command: "paused", disabled: true } },
    };
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.loadMetadataCache.mockReturnValue({
      version: 1,
      servers: { demo: { configHash: computeServerHash(enabled), cachedAt: Date.now(), tools: [], resources: [] } },
    });
    const setStatus = vi.fn();
    const theme = { fg: vi.fn((_color: string, text: string) => `styled:${text}`) };

    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: true, ui: { setStatus, theme } });

    expect(setStatus).toHaveBeenCalledWith("mcp", "styled:MCP: 1 server enabled (1 disabled)");
    expect(theme.fg).toHaveBeenCalledWith("accent", "MCP: 1 server enabled (1 disabled)");
    expect(mocks.initializeMcp).not.toHaveBeenCalled();
    expect(mocks.coreModuleStarted).not.toHaveBeenCalled();
  });

  it.each([
    ["compact", "MCP 0/1"],
    ["off", undefined],
  ])("publishes the %s deferred footer without initializing", async (mcpFooterStatus, expected) => {
    const definition = { command: "demo" };
    const config = cacheLazyServer(definition);
    config.settings = { mcpFooterStatus };
    const setStatus = vi.fn();

    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: true, ui: { setStatus } });

    expect(setStatus).toHaveBeenCalledWith("mcp", expected);
  });

  it("clears a stale footer for a cache-backed config with no servers", async () => {
    mocks.loadMcpConfig.mockReturnValue({ mcpServers: {} });
    mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: {} });
    const setStatus = vi.fn();

    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: true, ui: { setStatus } });

    expect(setStatus).toHaveBeenCalledWith("mcp", undefined);
  });

  it.each([
    ["starts the runtime for a session with a task to resume", "s-1", true],
    ["still defers for a session whose saved task belongs to another session", "fork", false],
  ])("%s, though its cache would let startup defer", async (_case, sessionId, initializes) => {
    cacheLazyServer({ command: "demo" });
    mocks.initializeMcp.mockResolvedValue(createState());
    const reference = { endpointId: "e1", generation: "v2", taskId: "t-1", originalOperation: "tools/call" } as const;
    const entry = pendingTaskEntry("s-1", { key: "demo/t-1", server: "demo", tool: "build", reference });
    const sessionManager = {
      getBranch: vi.fn(() => [{ type: "custom", customType: MCP_TASK_CUSTOM_TYPE, data: entry }]),
      getSessionId: vi.fn(() => sessionId),
    };

    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: true, mode: "tui", ui: { setStatus: vi.fn(), notify: vi.fn() }, sessionManager });

    expect(mocks.initializeMcp).toHaveBeenCalledTimes(initializes ? 1 : 0);
  });

  it("lets live runtime status overwrite the provisional deferred footer on first use", async () => {
    const definition = { command: "demo" };
    cacheLazyServer(definition);
    const initializedState = createState();
    mocks.initializeMcp.mockResolvedValue(initializedState);
    mocks.executeStatus.mockReturnValue({ content: [{ type: "text", text: "ready" }] });
    const setStatus = vi.fn();
    mocks.updateStatusBar.mockImplementation(() => setStatus("mcp", "live"));

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: true, ui: { setStatus } });
    await registeredTool(api, "mcp").execute("one", {}, undefined, undefined, { hasUI: false, cwd: "/tmp" });

    expect(setStatus.mock.calls).toEqual([
      ["mcp", "🔌 MCP: 1 server enabled"],
      ["mcp", "live"],
    ]);
  });

  it.each([
    ["lazy-keep-alive with valid cache", { lifecycle: "lazy-keep-alive" }, undefined],
    ["an env-selected tool already present in valid cache", { lifecycle: "lazy" }, "demo/search"],
  ])("defers %s", async (_label, definition, envSelection) => {
    if (envSelection) process.env.MCP_DIRECT_TOOLS = envSelection;
    cacheLazyServer(definition);

    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false });
    await new Promise((resolve) => setImmediate(resolve));

    expect(mocks.initializeMcp).not.toHaveBeenCalled();
  });

  it("initializes by default when any enabled server has zero-TTL metadata", async () => {
    const cachedDefinition = { command: "cached" };
    const invalidDefinition = { command: "invalid" };
    const config = { mcpServers: { cached: cachedDefinition, invalid: invalidDefinition } };
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.loadMetadataCache.mockReturnValue({
      version: 1,
      servers: { cached: cacheEntry(cachedDefinition, { tools: [] }), invalid: cacheEntry(invalidDefinition, { tools: [], ttlMs: 0 }) },
    });
    mocks.initializeMcp.mockResolvedValue(createState());

    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false });

    await vi.waitFor(() => expect(mocks.initializeMcp).toHaveBeenCalledTimes(1));
  });

  it.each(["eager", "keep-alive"] as const)("starts for %s lifecycle despite metadata deferral", async (lifecycle) => {
    mocks.loadMcpConfig.mockReturnValue({
      settings: { deferWithMissingMetadata: true },
      mcpServers: { demo: { command: "demo", lifecycle } },
    });
    mocks.initializeMcp.mockResolvedValue(createState());

    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false });

    await vi.waitFor(() => expect(mocks.initializeMcp).toHaveBeenCalledTimes(1));
  });

  it("starts for a cold environment-selected direct tool despite metadata deferral", async () => {
    process.env.MCP_DIRECT_TOOLS = "demo/search";
    mocks.loadMcpConfig.mockReturnValue({
      settings: { deferWithMissingMetadata: true },
      mcpServers: { demo: { command: "demo" } },
    });
    mocks.getMissingConfiguredDirectToolServers.mockReturnValue(["demo"]);
    mocks.initializeMcp.mockResolvedValue(createState());

    const { handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false });

    expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);
  });

  it("lets the session cwd opt into deferral when the early config cannot defer", async () => {
    const actualDirectTools = await vi.importActual<typeof import("../direct-tool-surface.ts")>("../direct-tool-surface.ts");
    const earlyConfig = { mcpServers: { early: { command: "early" } } };
    const direct = { command: "cwd-direct", directTools: true };
    const sessionConfig = {
      settings: { deferWithMissingMetadata: true },
      mcpServers: { direct, missing: { command: "missing" } },
    };
    mocks.loadMcpConfig.mockReturnValueOnce(earlyConfig).mockReturnValue(sessionConfig);
    mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { direct: cacheEntry(direct) } });
    mocks.resolveDirectTools.mockImplementation(actualDirectTools.resolveDirectTools);

    const { api, handlers } = await loadAdapter();
    expect(registeredTool(api, "direct_search")).toBeUndefined();

    await handlers.get("session_start")?.({}, { hasUI: false, cwd: "/session/project" });

    expect(mocks.initializeMcp).not.toHaveBeenCalled();
    expect(registeredTool(api, "direct_search")).toBeDefined();
    expect(registeredTool(api, "mcp")).toBeDefined();
  });

  it("removes early cached surfaces when the session cwd removes their servers", async () => {
    const actualDirectTools = await vi.importActual<typeof import("../direct-tool-surface.ts")>("../direct-tool-surface.ts");
    const direct = { command: "direct", directTools: true };
    const proxy = { command: "proxy" };
    const earlyConfig = { mcpServers: { direct, proxy } };
    mocks.loadMcpConfig
      .mockReturnValueOnce(earlyConfig)
      .mockReturnValue({ settings: { deferWithMissingMetadata: true }, mcpServers: {} });
    mocks.loadMetadataCache.mockReturnValue({
      version: 1,
      servers: { direct: cacheEntry(direct), proxy: cacheEntry(proxy, { prompts: [{ name: "brief" }] }) },
    });
    mocks.resolveDirectTools.mockImplementation(actualDirectTools.resolveDirectTools);

    const { api, handlers } = await loadAdapter();
    expect(registeredTool(api, "direct_search")).toBeDefined();
    expect(registeredTool(api, "mcp__proxy")).toBeDefined();
    expect(registeredCommand(api, "mcp__proxy__brief")).toBeUndefined();

    await handlers.get("session_start")?.({}, { hasUI: false, cwd: "/session/project" });

    expect(mocks.loadMcpConfig).toHaveBeenLastCalledWith(undefined, "/session/project");
    expect(mocks.initializeMcp).not.toHaveBeenCalled();
    expect(api.unregisterTool).toHaveBeenCalledWith("direct_search");
    expect(api.unregisterTool).toHaveBeenCalledWith("mcp__proxy");
    expect(registeredCommand(api, "mcp__proxy__brief")).toBeUndefined();
  });

  it("registers cached prompt commands at session start without metadata deferral", async () => {
    const definition = { command: "demo" };
    mocks.loadMcpConfig.mockReturnValue({ mcpServers: { demo: definition } });
    mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { demo: cacheEntry(definition, { tools: [], prompts: [{ name: "brief" }] }) } });

    const { api, handlers } = await loadAdapter();

    expect(registeredCommand(api, "mcp__demo__brief")).toBeUndefined();
    await handlers.get("session_start")?.({}, { hasUI: false });

    expect(registeredCommand(api, "mcp__demo__brief")).toBeDefined();
  });

  it.each([
    ["mcp", "status"],
    ["mcp-auth", "demo"],
  ])("passes the complete first-use context from /%s into deferred initialization", async (commandName, args) => {
    const definition = { command: "demo" };
    const config = cacheLazyServer(definition, []);
    const initializedState = createState();
    initializedState.config = config;
    mocks.initializeMcp.mockResolvedValue(initializedState);
    mocks.authenticateServer.mockResolvedValue({ ok: false });

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false });

    const model = { id: "model" };
    const modelRegistry = { find: vi.fn() };
    const sessionManager = { getBranch: vi.fn(() => []) };
    const ctx = {
      hasUI: false,
      cwd: "/deferred",
      mode: "print",
      model,
      modelRegistry,
      sessionManager,
      signal: new AbortController().signal,
      customHostField: { preserved: true },
    } as any;
    const command = registeredCommand(api, commandName);
    await command.handler(args, ctx);

    expect(mocks.initializeMcp.mock.calls[0][1]).toBe(ctx);
    expect(mocks.initializeMcp.mock.calls[0][1]).toMatchObject({ model, modelRegistry, sessionManager, customHostField: { preserved: true } });
  });

  it("gates a delayed proxy loader across session restart", async () => {
    const gate = createDeferred<void>();
    mocks.proxyModuleGate = gate.promise;
    const firstState = createState();
    const secondState = createState();
    mocks.initializeMcp.mockResolvedValueOnce(firstState).mockResolvedValueOnce(secondState);
    mocks.executeStatus.mockReturnValue({ content: [{ type: "text", text: "ready" }] });

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false });
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(firstState));
    const gateway = registeredTool(api, "mcp");
    const staleExecution = gateway.execute("stale", {}, undefined, undefined, { hasUI: false, cwd: "/one" });
    const staleRejection = expect(staleExecution).rejects.toThrow(/restarted|stale session/);
    await Promise.resolve();

    await handlers.get("session_start")?.({}, { hasUI: false });
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(secondState));
    gate.resolve(undefined);

    await staleRejection;
    expect(mocks.executeStatus).not.toHaveBeenCalled();
  });

  it.each([
    ["mcp", "status"],
    ["mcp-auth", "demo"],
  ])("returns from a delayed /%s loader after shutdown without invoking it", async (commandName, args) => {
    const gate = createDeferred<void>();
    mocks.commandsModuleGate = gate.promise;
    const initializedState = createState();
    mocks.initializeMcp.mockResolvedValue(initializedState);

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false });
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(initializedState));
    const command = registeredCommand(api, commandName);
    const pending = command.handler(args, { hasUI: false, cwd: "/one", mode: "print" });
    await Promise.resolve();

    await handlers.get("session_shutdown")?.();
    gate.resolve(undefined);
    await expect(pending).resolves.toBeUndefined();
    expect(mocks.showStatus).not.toHaveBeenCalled();
    expect(mocks.authenticateServer).not.toHaveBeenCalled();
  });

  it("returns structured init_failed details when deferred direct initialization rejects", async () => {
    const definition = { command: "demo", directTools: true };
    cacheLazyServer(definition);
    mocks.resolveDirectTools.mockReturnValue([directToolSpec]);
    mocks.initializeMcp.mockRejectedValue(new Error("startup failed"));

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false });
    const directTool = registeredTool(api, "demo_search");

    await expect(directTool.execute("failed", {}, undefined, undefined, { hasUI: false, cwd: "/one" }))
      .resolves.toMatchObject({ details: { error: "init_failed", server: "demo", message: "startup failed" } });
  });

  it("keeps delayed direct-tool loading lifecycle-gated and structured", async () => {
    const gate = createDeferred<void>();
    mocks.directModuleGate = gate.promise;
    mocks.resolveDirectTools.mockReturnValue([directToolSpec]);
    const initializedState = createState();
    mocks.initializeMcp.mockResolvedValue(initializedState);

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: false });
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(initializedState));
    const directTool = registeredTool(api, "demo_search");
    const pending = directTool.execute("stale", {}, undefined, undefined, { hasUI: false, cwd: "/one" });
    await Promise.resolve();

    await handlers.get("session_shutdown")?.();
    gate.resolve(undefined);
    await expect(pending).rejects.toThrow(/shutdown|stale session/);
    expect(mocks.createDirectToolExecutor).not.toHaveBeenCalled();
  });

  it("lets session_start supersede an in-flight load-time init", async () => {
    mocks.loadMcpConfig.mockReturnValue({
      mcpServers: {
        demo: { url: "http://localhost:3999/mcp", lifecycle: "keep-alive" },
      },
    });
    const loadInit = createDeferred<any>();
    const sessionInit = createDeferred<any>();
    mocks.initializeMcp
      .mockReturnValueOnce(loadInit.promise)
      .mockReturnValueOnce(sessionInit.promise);

    const { handlers } = await loadAdapter();

    await new Promise((resolve) => setImmediate(resolve));
    expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);
    const loadRuntime = mocks.createOAuthRuntime.mock.results[0].value;

    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, { hasUI: false });
    expect(mocks.initializeMcp).toHaveBeenCalledTimes(2);
    expect(loadRuntime.signal.aborted).toBe(true);
    expect(mocks.shutdownOAuth).toHaveBeenCalledWith(loadRuntime);

    const sessionState = createState();
    sessionInit.resolve(sessionState);
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(sessionState));

    const staleState = createState();
    loadInit.resolve(staleState);
    await vi.waitFor(() => expect(mocks.flushMetadataCache).toHaveBeenCalledWith(staleState));
    expect(mocks.updateStatusBar).not.toHaveBeenCalledWith(staleState);
    expect(staleState.lifecycle.gracefulShutdown).toHaveBeenCalledTimes(1);
  });

  it.each([
    { mode: "a TUI session as a notification", hasUI: true },
    { mode: "a print session on stderr", hasUI: false },
  ])("delivers a config issue once, in $mode, when load-time initialization ran first", async ({ hasUI }) => {
    mocks.loadMcpConfig.mockReturnValue({ mcpServers: { demo: { url: "http://localhost:3999/mcp", lifecycle: "eager" } } });
    const issue = 'MCP server "paseo" was not started: it has no command, url, or socket. Declared in /home/.pi/agent/mcp-adapter.json. Add one, or set "disabled": true.';
    const loadState = createState();
    loadState.scriptToolLoadIssues = [issue];
    const sessionState = createState();
    sessionState.scriptToolLoadIssues = [issue];
    mocks.initializeMcp.mockResolvedValueOnce(loadState).mockResolvedValueOnce(sessionState);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { handlers } = await loadAdapter();
    await new Promise((resolve) => setImmediate(resolve));
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(loadState));

    const ui = { notify: vi.fn() };
    await handlers.get("session_start")?.({}, { hasUI, ui, cwd: "/project" });
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(sessionState));
    const notified = ui.notify.mock.calls.filter(([line]) => line === issue);
    const warned = warn.mock.calls.filter(([line]) => line === `MCP: ${issue}`);
    expect([notified.length, warned.length]).toEqual(hasUI ? [1, 0] : [0, 1]);
    if (hasUI) expect(ui.notify).toHaveBeenCalledWith(issue, "warning");
    warn.mockRestore();
  });

  it("skips load-time initialization when session_start fires first", async () => {
    mocks.loadMcpConfig.mockReturnValue({
      mcpServers: {
        demo: { url: "http://localhost:3999/mcp", lifecycle: "eager" },
      },
    });
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);

    const { handlers } = await loadAdapter();

    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, { hasUI: false });
    await new Promise((resolve) => setImmediate(resolve));
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);
  });

  it("shuts down an unresolved load-time initialization during session_shutdown", async () => {
    mocks.loadMcpConfig.mockReturnValue({
      mcpServers: {
        demo: { url: "http://localhost:3999/mcp", lifecycle: "eager" },
      },
    });
    const loadInit = createDeferred<any>();
    mocks.initializeMcp.mockReturnValue(loadInit.promise);

    const { handlers } = await loadAdapter();

    await new Promise((resolve) => setImmediate(resolve));
    expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);
    const loadRuntime = mocks.createOAuthRuntime.mock.results[0].value;

    const sessionShutdown = handlers.get("session_shutdown");
    await sessionShutdown?.();
    expect(loadRuntime.signal.aborted).toBe(true);
    expect(mocks.shutdownOAuth).toHaveBeenCalledWith(loadRuntime);

    const staleState = createState();
    loadInit.resolve(staleState);
    await vi.waitFor(() => expect(mocks.flushMetadataCache).toHaveBeenCalledWith(staleState));

    expect(mocks.updateStatusBar).not.toHaveBeenCalledWith(staleState);
    expect(staleState.lifecycle.gracefulShutdown).toHaveBeenCalledTimes(1);
  });

  it("bounds the proxy tool wait when initialization stalls", async () => {
    mocks.loadMcpConfig.mockReturnValue({
      mcpServers: {
        demo: { url: "http://localhost:3999/mcp", lifecycle: "eager" },
      },
    });
    const never = createDeferred<any>();
    mocks.initializeMcp.mockReturnValue(never.promise);

    const { api } = await loadAdapter();

    await new Promise((resolve) => setImmediate(resolve));
    expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    try {
      const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
      expect(proxyTool).toBeDefined();

      const resultPromise = proxyTool.execute("call-1", { search: "demo" });
      await vi.advanceTimersByTimeAsync(30_000);
      const result = await resultPromise;

      expect(result.details).toEqual({ error: "init_timeout", timeoutMs: 30_000 });
      expect(mocks.executeSearch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries initialization from the proxy tool after an initialization failure", async () => {
    mocks.executeSearch.mockResolvedValue({ content: [{ type: "text", text: "results" }] });
    const { api, state } = await loadAfterFailedInitialization();
    const callCtx = { hasUI: false, cwd: "/tmp/retry", mode: "print" };
    const result = await registeredTool(api, "mcp").execute("call-1", { search: "demo" }, undefined, undefined, callCtx);

    expect(mocks.initializeMcp).toHaveBeenCalledTimes(2);
    expect(mocks.initializeMcp.mock.calls[1][1]).toBe(callCtx);
    expect(result).toEqual({ content: [{ type: "text", text: "results" }] });
    expect(mocks.executeSearch).toHaveBeenCalledWith(state, "demo", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined);
  });

  it("refreshes the command owner and context after retrying failed initialization", async () => {
    const { api, state } = await loadAfterFailedInitialization();
    await registeredCommand(api, "mcp").handler("status", { hasUI: false, cwd: "/tmp/retry-command" });

    expect(mocks.initializeMcp).toHaveBeenCalledTimes(2);
    expect(mocks.showStatus).toHaveBeenCalledTimes(1);
    expect(mocks.showStatus.mock.calls[0][0]).toBe(state);
    expect(mocks.showStatus.mock.calls[0][1].signal.aborted).toBe(false);
  });

  it("refreshes the auth command owner and context after retrying failed initialization", async () => {
    mocks.authenticateServer.mockResolvedValue({ ok: false });
    const { api } = await loadAfterFailedInitialization();
    await registeredCommand(api, "mcp-auth").handler("demo", { hasUI: false, cwd: "/tmp/retry-auth" });

    expect(mocks.initializeMcp).toHaveBeenCalledTimes(2);
    expect(mocks.authenticateServer).toHaveBeenCalledTimes(1);
    expect(mocks.authenticateServer.mock.calls[0][0]).toBe("demo");
    expect(mocks.authenticateServer.mock.calls[0][2].signal.aborted).toBe(false);
  });

  it("returns retry guidance when proxy retry initialization also fails", async () => {
    mocks.initializeMcp
      .mockRejectedValueOnce(new Error("first boom"))
      .mockRejectedValueOnce(new Error("retry boom"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { api, handlers } = await loadAdapter();

    await handlers.get("session_start")?.({}, { hasUI: false });
    await new Promise((resolve) => setImmediate(resolve));

    const result = await registeredTool(api, "mcp").execute(
      "call-1", { search: "demo" }, undefined, undefined, { hasUI: false },
    );
    const text = result.content[0].text;

    expect(mocks.initializeMcp).toHaveBeenCalledTimes(2);
    expect(text).not.toBe("MCP not initialized");
    expect(text).toContain("retry boom");
    expect(text).toContain("call mcp(...) again to retry initialization");
    expect(result.details).toEqual({ error: "init_failed", message: "retry boom" });
    expect(mocks.executeSearch).not.toHaveBeenCalled();
  });

  it("does not turn a shutdown-aborted initialization into retry guidance", async () => {
    const initializing = createDeferred<any>();
    mocks.initializeMcp.mockReturnValue(initializing.promise);

    const { api, handlers } = await loadAdapter();

    await handlers.get("session_start")?.({}, { hasUI: false });

    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    const resultPromise = proxyTool.execute("call-1", { search: "demo" }, undefined, undefined, { hasUI: false });

    await handlers.get("session_shutdown")?.();
    initializing.reject(new Error("network down"));

    await expect(resultPromise).rejects.toThrow("network down");
    expect(mocks.executeSearch).not.toHaveBeenCalled();
  });

  it("shuts down OAuth on session_shutdown", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);

    const { handlers } = await loadAdapter();

    const sessionStart = handlers.get("session_start");
    const sessionShutdown = handlers.get("session_shutdown");

    await sessionStart?.({}, {});
    await Promise.resolve();
    await Promise.resolve();

    mocks.shutdownOAuth.mockClear();

    await sessionShutdown?.();

    expect(mocks.shutdownOAuth).toHaveBeenCalledTimes(1);
  });

  it("completes current `/mcp-adapter` subcommands and server arguments", async () => {
    const state = createState();
    state.config.mcpServers = {
      github: { command: "github-mcp" },
      gitlab: { command: "gitlab-mcp" },
      notion: { command: "notion-mcp" },
    };
    mocks.initializeMcp.mockResolvedValue(state);

    const { api, handlers } = await loadAdapter();

    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp-adapter")?.[1];
    expect(commandDef.getArgumentCompletions("reconnect ")).toBeNull();

    await handlers.get("session_start")?.({}, { hasUI: false });
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));

    expect(commandDef.getArgumentCompletions("").map(({ value }: { value: string }) => value)).toEqual([
      "reconnect",
      "tools",
      "prompts",
      "tasks",
      "setup",
      "semantic",
      "edit",
      "logout",
      "token",
      "disable",
      "enable",
      "status",
    ]);
    expect(commandDef.getArgumentCompletions("st")).toEqual([
      { value: "status", label: "status — Show server status" },
    ]);
    expect(commandDef.getArgumentCompletions("reconnect ")).toEqual([
      { value: "reconnect github", label: "github" },
      { value: "reconnect gitlab", label: "gitlab" },
      { value: "reconnect notion", label: "notion" },
    ]);
    expect(commandDef.getArgumentCompletions("  logout git")).toEqual([
      { value: "logout github", label: "github" },
      { value: "logout gitlab", label: "gitlab" },
    ]);
    expect(commandDef.getArgumentCompletions("disable git")).toEqual([
      { value: "disable github", label: "github" },
      { value: "disable gitlab", label: "gitlab" },
    ]);
    expect(commandDef.getArgumentCompletions("enable not")).toEqual([
      { value: "enable notion", label: "notion" },
    ]);
    expect(commandDef.getArgumentCompletions("semantic s")).toEqual([
      { value: "semantic setup", label: "setup — Choose which servers semantic search may use" },
    ]);
    state.backgroundTasks = { list: () => [{ key: "github/t-1", tool: "build", status: "working" }] };
    expect(commandDef.getArgumentCompletions("tasks ")).toEqual([
      { value: "tasks stop ", label: "stop — Stop a background MCP task" },
    ]);
    expect(commandDef.getArgumentCompletions("tasks stop git")).toEqual([
      { value: "tasks stop github/t-1", label: "github/t-1 (build)" },
    ]);
    expect(commandDef.getArgumentCompletions("tools anything")).toBeNull();
    expect(api.registerCommand.mock.calls.some((call: any[]) => call[0] === "mcp-reconnect")).toBe(false);
  });

  it("hot-registers prompt commands after live prompt metadata refresh", async () => {
    const state = createState();
    state.promptMetadata = new Map();
    mocks.initializeMcp.mockResolvedValue(state);

    const { api, handlers } = await loadAdapter();

    await handlers.get("session_start")?.({}, { hasUI: false });
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));

    api.registerCommand.mockClear();
    state.promptMetadata.set("demo", [{
      serverName: "demo",
      originalName: "brief",
      commandName: "mcp__demo__brief",
      description: "Brief",
      arguments: [],
    }]);
    state.onToolMetadataUpdated?.("demo", "prompts-list-changed");

    expect(api.registerCommand).toHaveBeenCalledWith("mcp__demo__brief", expect.objectContaining({
      description: expect.stringContaining("Brief"),
      handler: expect.any(Function),
    }));
  });

  it("routes `/mcp setup` to the onboarding flow", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);

    const { api, handlers } = await loadAdapter();

    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, { hasUI: true, ui: { notify: vi.fn() } });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp")?.[1];
    expect(commandDef).toBeDefined();

    await commandDef.handler("setup", { hasUI: true, ui: { notify: vi.fn() } });

    expect(mocks.openMcpSetup).toHaveBeenCalledWith(state, api, expect.any(Object), undefined, "setup");
  });

  it("routes `/mcp logout <server>` to credential logout", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);

    const { api, handlers } = await loadAdapter();

    const ui = { notify: vi.fn() };
    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, { hasUI: true, ui });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp")?.[1];
    await commandDef.handler("logout oauth-server", { hasUI: true, ui });

    expect(mocks.logoutServer).toHaveBeenCalledWith("oauth-server", state, expect.any(Object));
  });

  it("writes project-local disabled overrides and rejects unknown servers", async () => {
    const state = createState();
    state.config.mcpServers = { global: { url: "https://example.test/mcp" } };
    mocks.initializeMcp.mockResolvedValue(state);

    const { api, handlers } = await loadAdapter();
    await handlers.get("session_start")?.({}, { hasUI: true, cwd: "/tmp/project", ui: { notify: vi.fn() } });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp")?.[1];
    const ui = { notify: vi.fn() };
    await commandDef.handler("disable global", { hasUI: true, cwd: "/tmp/project", ui });
    expect(mocks.writeProjectServerDisabledOverride).toHaveBeenCalledWith(undefined, "/tmp/project", "global", true);
    await commandDef.handler("disable missing", { hasUI: true, cwd: "/tmp/project", ui });
    expect(ui.notify).toHaveBeenCalledWith("Server \"missing\" not found in effective config", "error");
    mocks.writeProjectServerDisabledOverride.mockImplementationOnce(() => { throw new Error("not read in this mode"); });
    await commandDef.handler("enable global", { hasUI: true, cwd: "/tmp/project", ui });
    expect(ui.notify).toHaveBeenCalledWith("Failed to enable server \"global\": not read in this mode", "error");
  });

  it("shows usage for `/mcp logout` without a server", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);

    const { api, handlers } = await loadAdapter();

    const ui = { notify: vi.fn() };
    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, { hasUI: true, ui });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp")?.[1];
    await commandDef.handler("logout", { hasUI: true, ui });

    expect(mocks.logoutServer).not.toHaveBeenCalled();
    expect(ui.notify).toHaveBeenCalledWith("Usage: /mcp-adapter logout <server>", "error");
  });

  it("triggers core reload after setup changes config", async () => {
    const initialState = createState();
    mocks.initializeMcp.mockResolvedValue(initialState);
    mocks.openMcpSetup.mockResolvedValue({ configChanged: true });

    const { api, handlers } = await loadAdapter();

    const ui = { notify: vi.fn() };
    const reload = vi.fn().mockResolvedValue(undefined);
    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, { hasUI: true, ui });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp")?.[1];
    await commandDef.handler("setup", { hasUI: true, ui, reload });

    expect(reload).toHaveBeenCalledTimes(1);
    expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);
    expect(mocks.flushMetadataCache).not.toHaveBeenCalledWith(initialState);
  });

  it("reloads after `/mcp semantic setup` enables semantic search", async () => {
    const initialState = createState();
    mocks.initializeMcp.mockResolvedValue(initialState);
    mocks.setupSemanticSearch.mockResolvedValue(true);

    const { api, handlers } = await loadAdapter();
    const ui = { notify: vi.fn() };
    const reload = vi.fn().mockResolvedValue(undefined);
    await handlers.get("session_start")?.({}, { hasUI: true, ui });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp")?.[1];
    await commandDef.handler("semantic setup", { hasUI: true, ui, reload });

    expect(mocks.setupSemanticSearch).toHaveBeenCalledWith(initialState, expect.any(Object), undefined);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("opens the auth picker for `/mcp-auth` without args in UI sessions", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);

    const { api, handlers } = await loadAdapter();

    const ui = { notify: vi.fn() };
    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, { hasUI: true, ui });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp-auth")?.[1];
    await commandDef.handler("", { hasUI: true, ui });

    expect(mocks.openMcpAuthPanel).toHaveBeenCalledWith(state, api, expect.any(Object), undefined);
    expect(mocks.authenticateServer).not.toHaveBeenCalled();
  });

  it("reconnects after explicit `/mcp-auth <server>` succeeds", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.authenticateServer.mockResolvedValue({ ok: true });

    const { api, handlers } = await loadAdapter();

    const ui = { notify: vi.fn() };
    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, { hasUI: true, ui });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp-auth")?.[1];
    await commandDef.handler("github", { hasUI: true, ui });

    expect(mocks.authenticateServer).toHaveBeenCalledWith(
      "github",
      state.config,
      expect.any(Object),
      state.openBrowser,
      expect.any(AbortSignal),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mocks.reconnectServer).toHaveBeenCalledWith(state, expect.any(Object), "github");
    expect(mocks.openMcpAuthPanel).not.toHaveBeenCalled();
  });

  it("does not reconnect after explicit `/mcp-auth <server>` fails", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.authenticateServer.mockResolvedValue({ ok: false });

    const { api, handlers } = await loadAdapter();

    const ui = { notify: vi.fn() };
    const sessionStart = handlers.get("session_start");
    await sessionStart?.({}, { hasUI: true, ui });
    await Promise.resolve();
    await Promise.resolve();

    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp-auth")?.[1];
    await commandDef.handler("github", { hasUI: true, ui });

    expect(mocks.authenticateServer).toHaveBeenCalledWith(
      "github",
      state.config,
      expect.any(Object),
      state.openBrowser,
      expect.any(AbortSignal),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mocks.reconnectServer).not.toHaveBeenCalled();
    expect(mocks.openMcpAuthPanel).not.toHaveBeenCalled();
  });

  it("documents that no-arg `/mcp-auth` has no non-UI picker or command feedback path", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);

    const { api } = await loadAdapter();

    const commandDef = api.registerCommand.mock.calls.find((call: any[]) => call[0] === "mcp-auth")?.[1];
    await commandDef.handler("", { hasUI: false });

    expect(mocks.openMcpAuthPanel).not.toHaveBeenCalled();
    expect(mocks.authenticateServer).not.toHaveBeenCalled();
  });

  it("stops the runtime when initialization rejects before publishing state", async () => {
    mocks.initializeMcp.mockRejectedValue(new Error("init boom"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { handlers } = await loadAdapter();

    await handlers.get("session_start")?.({}, {});
    await new Promise((resolve) => setImmediate(resolve));

    expect(mocks.createOAuthRuntime.mock.results[0].value.signal.aborted).toBe(true);
  });

  it("rolls back commit registrations when registerTool synchronously shuts down the session", async () => {
    mocks.resolveDirectTools.mockReturnValueOnce([]).mockReturnValue([directToolSpec]);
    const initializedState = createState();
    mocks.initializeMcp.mockResolvedValue(initializedState);

    const { api, handlers } = await loadAdapter();
    let shutdown: Promise<unknown> | undefined;
    api.registerTool.mockImplementation((tool: { name: string }) => {
      if (tool.name === "demo_search" && !shutdown) {
        shutdown = Promise.resolve(handlers.get("session_shutdown")?.());
      }
    });

    await handlers.get("session_start")?.({}, { hasUI: false });
    await vi.waitFor(() => expect(shutdown).toBeDefined());
    await shutdown;
    await vi.waitFor(() => expect(initializedState.lifecycle.gracefulShutdown).toHaveBeenCalledTimes(1));

    expect(api.unregisterTool).toHaveBeenCalledWith("demo_search");
    expect(mocks.updateStatusBar).not.toHaveBeenCalledWith(initializedState);
  });

  it("stops commit after a UI callback synchronously shuts down the session", async () => {
    mocks.resolveDirectTools.mockReturnValueOnce([]).mockReturnValue([directToolSpec]);
    const initializedState = createState();
    mocks.initializeMcp.mockResolvedValue(initializedState);

    const { api, handlers } = await loadAdapter();
    let shutdown: Promise<unknown> | undefined;
    const ui = {
      notify: vi.fn(() => {
        shutdown ??= Promise.resolve(handlers.get("session_shutdown")?.());
      }),
    };

    await handlers.get("session_start")?.({}, { hasUI: true, ui });
    await vi.waitFor(() => expect(shutdown).toBeDefined());
    await shutdown;
    await vi.waitFor(() => expect(initializedState.lifecycle.gracefulShutdown).toHaveBeenCalledTimes(1));

    expect(api.unregisterTool).toHaveBeenCalledWith("demo_search");
    expect(mocks.updateStatusBar).not.toHaveBeenCalledWith(initializedState);
  });

  it("does not let a status callback's synchronous session replacement retain stale commit state", async () => {
    const staleState = createState();
    const replacementState = createState();
    mocks.initializeMcp.mockResolvedValueOnce(staleState).mockResolvedValueOnce(replacementState);

    const { api, handlers } = await loadAdapter();
    let replacement: Promise<unknown> | undefined;
    mocks.updateStatusBar.mockImplementationOnce(() => {
      replacement = Promise.resolve(handlers.get("session_start")?.({}, { hasUI: false, cwd: "/replacement" }));
    });

    await handlers.get("session_start")?.({}, { hasUI: false, cwd: "/stale" });
    await vi.waitFor(() => expect(replacement).toBeDefined());
    await replacement;
    await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(replacementState));

    expect(staleState.lifecycle.gracefulShutdown).toHaveBeenCalledTimes(1);
    expect(mocks.initializeMcp).toHaveBeenCalledTimes(2);
    const gateway = registeredTool(api, "mcp");
    mocks.executeStatus.mockReturnValue({ content: [{ type: "text", text: "replacement" }] });
    await expect(gateway.execute("current", {}, undefined, undefined, { hasUI: false }))
      .resolves.toEqual({ content: [{ type: "text", text: "replacement" }] });
    expect(mocks.executeStatus).toHaveBeenCalledWith(replacementState);
  });

  it.each(["session_start", "session_shutdown"])("publishes one shutdown status when status finalization reentrantly triggers %s", async (eventName) => {
    const firstState = createState();
    const replacementState = createState();
    if (eventName === "session_start") {
      mocks.initializeMcp.mockResolvedValueOnce(firstState).mockResolvedValueOnce(replacementState);
    } else {
      mocks.initializeMcp.mockResolvedValueOnce(firstState);
    }

    const { api, handlers } = await loadAdapter();
    let reentrant: Promise<unknown> | undefined;
    mocks.updateStatusBar.mockImplementationOnce(() => {
      reentrant = Promise.resolve(handlers.get(eventName)?.({}, { hasUI: false }));
    });

    const starting = Promise.resolve(handlers.get("session_start")?.({}, { hasUI: false }));
    api.events.emit.mockClear();
    await starting;
    await vi.waitFor(() => expect(reentrant).toBeDefined());
    await reentrant;
    if (eventName === "session_start") {
      await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(replacementState));
    }

    expect(api.events.emit).toHaveBeenCalledTimes(1);
    expect(api.events.emit).toHaveBeenCalledWith(MCP_STATUS_EVENT, expect.objectContaining({ connectedCount: 0 }));
  });

  it("logs initialization errors when updateStatusBar throws", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.updateStatusBar.mockImplementation(() => {
      throw new Error("status boom");
    });

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { handlers } = await loadAdapter();
    const sessionStart = handlers.get("session_start");
    expect(sessionStart).toBeTypeOf("function");

    await sessionStart?.({}, {});
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));

    expect(consoleError).toHaveBeenCalledWith("MCP initialization failed: status boom");
  });

  it("registers a tool_result handler that re-flags returned MCP tool failures (and leaves other results alone)", async () => {
    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi();
    mcpAdapter(api);

    const toolResult = handlers.get("tool_result");
    expect(toolResult).toBeDefined();

    // server returned an error result (direct path) -> tagged tool_error
    expect(toolResult?.({ details: { error: "tool_error", server: "demo" } })).toEqual({ isError: true });
    // the call itself threw and was caught (proxy path) -> tagged call_failed
    expect(toolResult?.({ details: { mode: "call", error: "call_failed", message: "boom" } })).toEqual({ isError: true });
    expect(toolResult?.({ details: { mode: "call", error: "input_required_needs_ui", server: "demo" } })).toEqual({ isError: true });
    // Only the removed mcpScript wrote mode "script"; its call trace is no longer read
    expect(toolResult?.({
      details: { mode: "script", calls: [{ path: "demo_needs_ui", ok: false, error: "input_required_needs_ui" }] },
    })).toBeUndefined();
    // a precondition code is not a tool-execution failure -> left untouched
    expect(toolResult?.({ details: { error: "auth_required", server: "demo" } })).toBeUndefined();
  });
});

describe("directTools: \"search\" — registered inactive, activated by search or a proxy call", () => {
  const originalDirectTools = process.env.MCP_DIRECT_TOOLS;
  beforeEach(() => {
    delete process.env.MCP_DIRECT_TOOLS;
    vi.resetModules();
    vi.doUnmock("typebox");
    for (const value of Object.values(mocks)) {
      if (typeof value === "function" && "mockReset" in value) value.mockReset();
    }
    mocks.cloneMcpConfig.mockImplementation((config: unknown) => structuredClone(config));
    mocks.resolveConfiguredClaudePluginMcp.mockImplementation((config: unknown) => structuredClone(config));
    mocks.getLegacyMcpMigrationNotices.mockReturnValue([]);
    mocks.discoverConfiguredClaudePluginSkills.mockReturnValue([]);
    mocks.createOAuthRuntime.mockImplementation((signal: AbortSignal) => ({ signal }));
    mocks.initializeOAuth.mockResolvedValue(undefined);
    mocks.shutdownOAuth.mockResolvedValue(undefined);
    mocks.buildProxyDescription.mockReturnValue("MCP gateway");
    mocks.createDirectToolExecutor.mockImplementation(() => vi.fn(async () => ({ content: [] })));
    mocks.prepareDirectToolArguments.mockImplementation((_schema: unknown, args: unknown) => args);
    mocks.getMissingConfiguredDirectToolServers.mockReturnValue([]);
    mocks.normalizeDirectToolInputSchema.mockImplementation((schema: unknown) => schema ?? { type: "object", properties: {} });
    mocks.truncateAtWord.mockImplementation((text: string) => text);
    mocks.loadMetadataCache.mockReturnValue({ servers: { demo: { tools: [], resources: [] } } });
  });
  afterEach(() => {
    if (originalDirectTools === undefined) delete process.env.MCP_DIRECT_TOOLS;
    else process.env.MCP_DIRECT_TOOLS = originalDirectTools;
  });

  const lazySpec = (name: string) => ({ lazy: true, serverName: "demo", originalName: name, prefixedName: `demo_${name}`, description: `${name} tool` });
  const searchResult = (...names: string[]) => ({
    content: [{ type: "text", text: `Found ${names.length}` }],
    details: { mode: "search", matches: names.map((tool) => ({ server: "demo", tool: `demo_${tool}`, score: 1 })), count: names.length, hasMore: false, nextOffset: null, query: "q" },
  });

  async function boot(settings: Record<string, unknown> = {}, specs = [lazySpec("alpha"), lazySpec("beta"), lazySpec("gamma"), lazySpec("delta")]) {
    const config = { settings: { ...settings }, mcpServers: { demo: { command: "demo", directTools: "search" } } };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools.mockReturnValue(specs);
    mocks.initializeMcp.mockResolvedValue(state);
    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi();
    const activeTools = trackRuntimeToolActivation(api, ["bash", "mcp"]);
    let actionMethodsReady = false;
    api.getActiveTools.mockImplementation(() => {
      if (!actionMethodsReady) throw new Error("Extension runtime not initialized. Action methods cannot be called during extension loading.");
      return activeTools();
    });
    mcpAdapter(api);
    const activeToolsBeforeSession = activeTools();
    actionMethodsReady = true;
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();
    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    return { api, handlers, activeTools, activeToolsBeforeSession, proxyTool };
  }

  it("holds registered lazy tools at session start", async () => {
    const { activeTools, activeToolsBeforeSession } = await boot();
    expect(activeToolsBeforeSession).toEqual(expect.arrayContaining(["demo_alpha", "demo_beta"]));
    expect(activeTools()).toEqual(["bash", "mcp"]);
  });

  it("re-holds unsearched tools reactivated before a request", async () => {
    const { api, handlers, activeTools } = await boot();
    api.setActiveTools([...activeTools(), "demo_alpha"]);
    await handlers.get("before_agent_start")?.({}, {});
    expect(activeTools()).toEqual(["bash", "mcp"]);
  });

  it("keeps the gateway when disableProxyTool is set, or search-mode tools can never be activated", async () => {
    const { activeTools, proxyTool } = await boot({ disableProxyTool: true });
    expect(activeTools()).toContain("mcp");
    expect(proxyTool).toBeDefined();
  });

  it("keeps search activations until the next session", async () => {
    const { handlers, activeTools, proxyTool } = await boot();
    mocks.executeSearch.mockReturnValue(searchResult("alpha", "gamma"));
    const result = await proxyTool.execute("call-1", { search: "q" });
    expect(activeTools()).toEqual(["bash", "mcp", "demo_alpha", "demo_gamma"]);
    expect(result.addedToolNames).toEqual(["demo_alpha", "demo_gamma"]);
    expect(result.content[0].text).toContain("Activated as direct tools: demo_alpha, demo_gamma");
    expect(result.content[0].text).toContain("Found 2"); // the search text is kept
    await handlers.get("before_agent_start")?.({}, {});
    expect(activeTools()).toEqual(["bash", "mcp", "demo_alpha", "demo_gamma"]);
    await handlers.get("session_start")?.({}, {});
    expect(activeTools()).toEqual(["bash", "mcp"]);
  });

  it("does not let a search from a replaced session reactivate tools", async () => {
    const { handlers, activeTools, proxyTool } = await boot();
    const pendingSearch = createDeferred<ReturnType<typeof searchResult>>();
    mocks.executeSearch.mockReturnValue(pendingSearch.promise);
    const execution = proxyTool.execute("call-1", { search: "q" });
    await vi.waitFor(() => expect(mocks.executeSearch).toHaveBeenCalledOnce());

    await handlers.get("session_start")?.({}, {});
    pendingSearch.resolve(searchResult("alpha"));

    await expect(execution).rejects.toThrow("MCP extension session restarted");
    expect(activeTools()).toEqual(["bash", "mcp"]);
  });

  it("a search-mode tool selected eagerly becomes active, even if search never activated it", async () => {
    const { activeTools, proxyTool } = await boot();
    expect(activeTools()).toEqual(["bash", "mcp"]);
    mocks.resolveDirectTools.mockReturnValue([{ ...lazySpec("alpha"), lazy: false }, lazySpec("gamma")]);
    mocks.executeConnect.mockResolvedValue({ content: [{ type: "text", text: "connected" }] });
    await proxyTool.execute("call-1", { connect: "demo" });
    expect(activeTools()).toEqual(["bash", "mcp", "demo_alpha"]);
    mocks.executeSearch.mockReturnValue(searchResult("alpha", "gamma"));
    const search = await proxyTool.execute("call-3", { search: "q" });
    expect(activeTools()).toEqual(["bash", "mcp", "demo_alpha", "demo_gamma"]);
    expect(search.addedToolNames).toEqual(["demo_gamma"]);
  });

  it("an eager direct tool switched to search mode is held again until a search matches it", async () => {
    const { activeTools, proxyTool } = await boot({}, [{ ...lazySpec("alpha"), lazy: false }]);
    expect(activeTools()).toEqual(["bash", "mcp", "demo_alpha"]);
    mocks.resolveDirectTools.mockReturnValue([lazySpec("alpha")]);
    mocks.executeConnect.mockResolvedValue({ content: [{ type: "text", text: "connected" }] });
    await proxyTool.execute("call-1", { connect: "demo" });
    expect(activeTools()).toEqual(["bash", "mcp"]);
    mocks.executeSearch.mockReturnValue(searchResult("alpha"));
    const search = await proxyTool.execute("call-2", { search: "q" });
    expect(activeTools()).toEqual(["bash", "mcp", "demo_alpha"]);
    expect(search.addedToolNames).toEqual(["demo_alpha"]);
  });

  it("a search that matches only already-active tools reports no additions", async () => {
    const { activeTools, proxyTool } = await boot();
    mocks.executeSearch.mockReturnValue(searchResult("alpha"));
    await proxyTool.execute("c1", { search: "q" });
    const plain = searchResult("alpha");
    mocks.executeSearch.mockReturnValue(plain);
    const again = await proxyTool.execute("c2", { search: "q" });
    expect(again).toBe(plain);
    expect(again.addedToolNames).toBeUndefined();
    expect(activeTools()).toEqual(["bash", "mcp", "demo_alpha"]);
  });

  const callResult = (details: Record<string, unknown>) => ({ content: [{ type: "text", text: "ok" }], details: { mode: "call", ...details } });

  it("a successful proxy call for a held tool activates it and reports it as addedToolNames", async () => {
    const { handlers, activeTools, proxyTool } = await boot();
    mocks.executeCall.mockResolvedValue(callResult({ server: "demo", tool: "alpha", canonicalTool: "demo_alpha" }));
    const result = await proxyTool.execute("call-1", { tool: "demo_alpha", args: {} });
    expect(activeTools()).toEqual(["bash", "mcp", "demo_alpha"]);
    expect(result.addedToolNames).toEqual(["demo_alpha"]);
    // The call's output comes back untouched (already sized to the output limits).
    expect(result.content).toEqual([{ type: "text", text: "ok" }]);
    expect(result.details.activated).toEqual(["demo_alpha"]);
    // Calling an already-active tool through the proxy changes nothing.
    const again = await proxyTool.execute("call-2", { tool: "demo_alpha", args: {} });
    expect(again.addedToolNames).toBeUndefined();
    // Same lifetime as a search hit: kept across turns, cleared by the next session.
    await handlers.get("before_agent_start")?.({}, {});
    expect(activeTools()).toEqual(["bash", "mcp", "demo_alpha"]);
    await handlers.get("session_start")?.({}, {});
    expect(activeTools()).toEqual(["bash", "mcp"]);
  });

  it("a proxy call for a held resource reader activates it", async () => {
    const reader = { ...lazySpec("read_notes"), resourceUri: "file:///notes.md" };
    const { activeTools, proxyTool } = await boot({}, [reader, lazySpec("beta")]);
    mocks.executeCall.mockResolvedValue(callResult({ server: "demo", resourceUri: "file:///notes.md", canonicalTool: "demo_read_notes" }));
    const result = await proxyTool.execute("call-1", { tool: "demo_read_notes", args: {} });
    expect(activeTools()).toEqual(["bash", "mcp", "demo_read_notes"]);
    expect(result.addedToolNames).toEqual(["demo_read_notes"]);
  });

  it.each([
    ["tool_not_found", { error: "tool_not_found", requestedTool: "demo_alpha" }],
    ["a tool error", { error: "tool_error", server: "demo", tool: "alpha", canonicalTool: "demo_alpha" }],
    ["an approval denial", { error: "approval_denied", server: "demo", tool: "alpha", canonicalTool: "demo_alpha" }],
  ])("a proxy call that fails with %s activates nothing", async (_label, details) => {
    const { activeTools, proxyTool } = await boot();
    mocks.executeCall.mockResolvedValue(callResult(details));
    const result = await proxyTool.execute("call-1", { tool: "demo_alpha", args: {} });
    expect(activeTools()).toEqual(["bash", "mcp"]);
    expect(result.addedToolNames).toBeUndefined();
  });

  it("a proxy call naming another server's tool activates nothing", async () => {
    const { activeTools, proxyTool } = await boot();
    mocks.executeCall.mockResolvedValue(callResult({ server: "other", tool: "alpha", canonicalTool: "demo_alpha" }));
    const result = await proxyTool.execute("call-1", { tool: "demo_alpha", args: {} });
    expect(activeTools()).toEqual(["bash", "mcp"]);
    expect(result.addedToolNames).toBeUndefined();
  });

  it("does not let a proxy call from a replaced session activate tools", async () => {
    const { handlers, activeTools, proxyTool } = await boot();
    const pendingCall = createDeferred<ReturnType<typeof callResult>>();
    mocks.executeCall.mockReturnValue(pendingCall.promise);
    const execution = proxyTool.execute("call-1", { tool: "demo_alpha", args: {} });
    await vi.waitFor(() => expect(mocks.executeCall).toHaveBeenCalledOnce());

    await handlers.get("session_start")?.({}, {});
    pendingCall.resolve(callResult({ server: "demo", tool: "alpha", canonicalTool: "demo_alpha" }));

    await expect(execution).rejects.toThrow("MCP extension session restarted");
    expect(activeTools()).toEqual(["bash", "mcp"]);
  });

  it.each(["connect", "install"])("%s does not report held-inactive search-mode tools as loaded", async (action) => {
    const config = { settings: {}, mcpServers: { demo: { url: "https://demo.example/mcp", directTools: "search" } } };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools
      .mockReturnValueOnce([])
      .mockReturnValueOnce([])
      .mockReturnValue([lazySpec("alpha"), lazySpec("beta")]);
    mocks.initializeMcp.mockResolvedValue(state);
    const connectResult = { content: [{ type: "text", text: "connected" }], details: { mode: "connect" } };
    mocks.executeConnect.mockImplementation(async (currentState: any) => {
      currentState.onToolMetadataUpdated?.("demo", "proxy-connect");
      return connectResult;
    });
    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi();
    const activeTools = trackRuntimeToolActivation(api, ["bash", "mcp"]);
    mcpAdapter(api);
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();
    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    const result = await proxyTool.execute("call-1", action === "connect" ? { connect: "demo" }
      : { action: "install", url: config.mcpServers.demo.url }, undefined, undefined, { cwd: "/tmp/project" });
    expect(result.addedToolNames).toBeUndefined(); // nothing loaded yet — search is the load point
    expect(activeTools()).toEqual(["bash", "mcp"]); // registered, held inactive
  });

  it("leaves a search result untouched when no server is in search mode", async () => {
    const config = { mcpServers: { demo: { command: "demo", directTools: true } } };
    const state = createState();
    state.config = config;
    mocks.loadMcpConfig.mockReturnValue(config);
    mocks.resolveDirectTools.mockReturnValue([{ serverName: "demo", originalName: "alpha", prefixedName: "demo_alpha", description: "alpha" }]);
    mocks.initializeMcp.mockResolvedValue(state);
    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi();
    trackRuntimeToolActivation(api, ["bash", "mcp"]);
    mcpAdapter(api);
    await handlers.get("session_start")?.({}, {});
    await Promise.resolve();
    await Promise.resolve();
    const proxyTool = api.registerTool.mock.calls.find((call: any[]) => call[0].name === "mcp")?.[0];
    const plain = searchResult("alpha");
    mocks.executeSearch.mockReturnValue(plain);
    expect(await proxyTool.execute("c1", { search: "q" })).toBe(plain);
  });

  it("registers search-mode tools as plain direct tools without Pi 0.99's registerMcpServer", async () => {
    const { api } = await boot();
    expect(Object.keys(registeredTool(api, "demo_alpha"))).toEqual(
      ["name", "label", "description", "promptSnippet", "parameters", "execute", "renderShell", "renderCall", "renderResult"],
    );
  });

  describe("on Pi 0.99+, as Pi deferred tools", () => {
    const searchConfig = { settings: {}, mcpServers: { demo: { command: "demo", directTools: "search" } } };

    // Pi 0.99: registering a direct tool activates it, a deferred one stays inactive, and a hidden one leaves the active set.
    function trackPiToolExposure(api: any): () => string[] {
      const exposures = new Map([["bash", "direct"], ["mcp", "direct"]]);
      let active = ["bash", "mcp"];
      api.registerTool.mockImplementation((tool: { name: string; exposure?: string }) => {
        const known = exposures.has(tool.name);
        const exposure = tool.exposure ?? "direct";
        exposures.set(tool.name, exposure);
        if (exposure === "hidden") active = active.filter((name) => name !== tool.name);
        else if (!known && exposure === "direct") active.push(tool.name);
      });
      api.getActiveTools.mockImplementation(() => [...active]);
      api.setActiveTools.mockImplementation((next: string[]) => {
        active = next.filter((name) => exposures.has(name) && exposures.get(name) !== "hidden");
      });
      return () => [...active];
    }

    async function bootPi099(specs?: unknown[], config: Record<string, any> = searchConfig, pi099 = true, setup?: (api: any) => void, sessionCtx: Record<string, unknown> = {}) {
      if (specs) mocks.resolveDirectTools.mockReturnValue(specs);
      const state = createState();
      state.config = config;
      mocks.loadMcpConfig.mockReturnValue(config);
      mocks.initializeMcp.mockResolvedValue(state);
      const { default: mcpAdapter } = await import("../index.ts");
      const { api, handlers } = createPi({ unregisterTool: false });
      if (pi099) {
        api.registerMcpServer = vi.fn();
        api.getMcpServers = vi.fn(() => []);
      }
      const activeTools = trackPiToolExposure(api);
      setup?.(api);
      mcpAdapter(api);
      await handlers.get("session_start")?.({}, sessionCtx);
      await Promise.resolve();
      await Promise.resolve();
      return { api, handlers, state, activeTools, proxyTool: registeredTool(api, "mcp") };
    }

    it("registers search-mode tools inactive and deferred, with their server's namespace, annotations and a CallToolResult output schema", async () => {
      const { resolveDirectTools } = await vi.importActual<typeof import("../direct-tool-surface.ts")>("../direct-tool-surface.ts");
      mocks.resolveDirectTools.mockImplementation(resolveDirectTools);
      const docs = { command: "docs", directTools: "search", description: " Team docs " };
      const proxyOnly = { command: "other" };
      const rowsSchema = { type: "object", properties: { rows: { type: "array" } } };
      mocks.loadMetadataCache.mockReturnValue({
        version: 1,
        servers: {
          "team-docs": cacheEntry(docs, {
            instructions: "Search before reading.",
            tools: [{ name: "find", description: "Find docs", outputSchema: rowsSchema, annotations: { title: "Find", readOnlyHint: true } }],
          }),
          other: cacheEntry(proxyOnly, { tools: [{ name: "run" }] }),
        },
      });

      const { api, activeTools } = await bootPi099(undefined, { settings: {}, mcpServers: { "team-docs": docs, other: proxyOnly } });

      const names = api.registerTool.mock.calls.map((call: any[]) => call[0].name);
      expect(names).toContain("team-docs_find");
      expect(names).not.toContain("other_run"); // the proxy-only server's tools stay behind the proxy
      expect(registeredTool(api, "team-docs_find")).toMatchObject({
        exposure: "deferred",
        namespace: { name: "mcp__team_docs", description: "Team docs", instructions: "Search before reading." },
        annotations: { readOnlyHint: true },
        outputSchema: {
          type: "object",
          properties: {
            content: { type: "array", items: { type: "object" } },
            structuredContent: rowsSchema,
            isError: { type: "boolean" },
            _meta: { type: "object" },
          },
          required: ["content"],
        },
      });
      expect(registeredTool(api, "team-docs_find").annotations).not.toHaveProperty("title");
      expect(activeTools()).not.toContain("team-docs_find");
    });

    it("declares none of the tools a lazy search-mode server registers when it connects", async () => {
      const { api, activeTools, proxyTool } = await bootPi099([]);
      api.setActiveTools.mockClear();
      mocks.resolveDirectTools.mockReturnValue([lazySpec("alpha"), lazySpec("beta")]);
      mocks.executeConnect.mockResolvedValue({ content: [{ type: "text", text: "connected" }] });

      await proxyTool.execute("c1", { connect: "demo" });

      expect(registeredTool(api, "demo_alpha")).toMatchObject({ exposure: "deferred" });
      expect(api.setActiveTools).not.toHaveBeenCalled();
      expect(activeTools()).toEqual(["bash", "mcp"]);
    });

    it("leaves activation to Pi: a tool_search activation survives the next request and a resume", async () => {
      const { api, handlers, activeTools, proxyTool } = await bootPi099([lazySpec("alpha"), lazySpec("beta")]);
      api.setActiveTools([...activeTools(), "demo_alpha"]); // what tool_search does

      await handlers.get("before_agent_start")?.({}, {});
      await handlers.get("session_start")?.({}, {}); // Pi restores the branch's active tools on resume
      await Promise.resolve();
      await Promise.resolve();
      expect(activeTools()).toEqual(["bash", "mcp", "demo_alpha"]);

      mocks.executeSearch.mockReturnValue(searchResult("beta"));
      const search = await proxyTool.execute("c1", { search: "q" });
      expect(search.addedToolNames).toEqual(["demo_beta"]);
      expect(activeTools()).toEqual(["bash", "mcp", "demo_alpha", "demo_beta"]);
    });

    it("re-registers a search-mode tool that no longer resolves as hidden, since Pi can't unregister it", async () => {
      const { api, activeTools, proxyTool } = await bootPi099([lazySpec("alpha"), lazySpec("beta")]);
      api.setActiveTools([...activeTools(), "demo_alpha"]);
      // Its server was disabled or removed, or includeTools/excludeTools now filter it out.
      mocks.resolveDirectTools.mockReturnValue([lazySpec("beta")]);
      mocks.executeConnect.mockResolvedValue({ content: [{ type: "text", text: "connected" }] });

      await proxyTool.execute("c1", { connect: "demo" });

      const alpha = api.registerTool.mock.calls.filter((call: any[]) => call[0].name === "demo_alpha").map((call: any[]) => call[0]);
      expect(alpha.at(-1)).toMatchObject({ name: "demo_alpha", exposure: "hidden", execute: alpha[0].execute });
      expect(registeredTool(api, "demo_beta")).toMatchObject({ exposure: "deferred" });
      expect(activeTools()).toEqual(["bash", "mcp"]);
    });

    it("switches an eager direct tool off once when its server moves to search mode", async () => {
      const { activeTools, proxyTool } = await bootPi099([{ ...lazySpec("alpha"), lazy: false }]);
      expect(activeTools()).toEqual(["bash", "mcp", "demo_alpha"]);
      mocks.resolveDirectTools.mockReturnValue([lazySpec("alpha")]);
      mocks.executeConnect.mockResolvedValue({ content: [{ type: "text", text: "connected" }] });

      await proxyTool.execute("c1", { connect: "demo" });

      expect(activeTools()).toEqual(["bash", "mcp"]);
    });

    it("returns every result of a deferred tool to codemode scripts as a CallToolResult", async () => {
      const text = (value: string) => [{ type: "text", text: value }];
      const executor = vi.fn()
        .mockResolvedValueOnce({ content: text("7 rows"), details: { server: "demo" }, structuredContent: { rows: 7 } })
        .mockResolvedValueOnce({ content: text("Error: boom"), details: { error: "tool_error", server: "demo" } });
      mocks.createDirectToolExecutor.mockReturnValue(executor);
      const { api } = await bootPi099([lazySpec("alpha")]);
      const tool = registeredTool(api, "demo_alpha");
      const ctx = { hasUI: false, cwd: "/one" };

      const ok = await tool.execute("c1", {}, undefined, undefined, ctx);
      const failed = await tool.execute("c2", {}, undefined, undefined, ctx);

      expect(ok).toMatchObject({ content: text("7 rows"), structuredContent: { content: text("7 rows"), structuredContent: { rows: 7 } } });
      expect(ok.structuredContent).not.toHaveProperty("isError");
      expect(failed.structuredContent).toEqual({ content: text("Error: boom"), isError: true });
      expect(mocks.createDirectToolExecutor).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), expect.objectContaining({ prefixedName: "demo_alpha" }), true);
    });

    const echoTool = {
      name: "echo",
      outputSchema: { type: "object", properties: { value: { type: "string" } } },
      annotations: { title: "Echo", destructiveHint: true },
    };

    async function bootCached(servers: Record<string, [Record<string, unknown>, unknown[]]>, settings: Record<string, unknown> = {}, pi099 = true, setup?: (api: any) => void, extra: Record<string, unknown> = {}, sessionCtx: Record<string, unknown> = {}) {
      const { resolveDirectTools } = await vi.importActual<typeof import("../direct-tool-surface.ts")>("../direct-tool-surface.ts");
      mocks.resolveDirectTools.mockImplementation(resolveDirectTools);
      const entries = Object.entries(servers);
      mocks.loadMetadataCache.mockReturnValue({
        version: 1,
        servers: Object.fromEntries(entries.map(([name, [definition, tools]]) => [name, cacheEntry(definition, { tools })])),
      });
      const config = { settings: { ...settings }, mcpServers: Object.fromEntries(entries.map(([name, [definition]]) => [name, definition])), ...extra };
      return { config, ...(await bootPi099(undefined, config, pi099, setup, sessionCtx)) };
    }

    const registrations = (api: any, name: string) => api.registerTool.mock.calls.map((call: any[]) => call[0]).filter((tool: { name: string }) => tool.name === name);

    it("registers every cached tool without a direct registration as a deferred mcp__<server>__<tool> tool, and declares none", async () => {
      const { api, activeTools } = await bootCached({
        direct: [{ command: "d", directTools: true }, [{ name: "find" }]],
        picked: [{ command: "p", directTools: ["a"] }, [{ name: "a" }, { name: "b" }]],
        proxy: [{ command: "x", excludeTools: ["secret"] }, [echoTool, { name: "secret" }, { name: "widget", uiVisibility: ["app"] }]],
        off: [{ command: "o", disabled: true }, [{ name: "echo" }]],
      });

      expect(registeredTool(api, "mcp__proxy__echo")).toMatchObject({
        exposure: "deferred",
        namespace: { name: "mcp__proxy" },
        annotations: { destructiveHint: true },
        outputSchema: { properties: { structuredContent: echoTool.outputSchema }, required: ["content"] },
      });
      expect(registeredTool(api, "mcp__proxy__echo").annotations).not.toHaveProperty("title");
      // Like Pi's built-in MCP tools: no prompt line, even once tool_search activates one.
      expect(registeredTool(api, "mcp__proxy__echo")).not.toHaveProperty("promptSnippet");
      expect(registeredTool(api, "direct_find")).toHaveProperty("promptSnippet");
      expect(registeredTool(api, "mcp__picked__b")).toMatchObject({ exposure: "deferred" });
      for (const name of ["mcp__proxy__secret", "mcp__proxy__widget", "mcp__off__echo", "mcp__direct__find", "mcp__picked__a"]) {
        expect(registrations(api, name)).toEqual([]);
      }
      expect(registrations(api, "direct_find")).toHaveLength(1);
      expect(registeredTool(api, "direct_find")).not.toHaveProperty("exposure");
      expect(activeTools()).toEqual(["bash", "mcp", "direct_find", "picked_a", "mcp__proxy"]);
      expect(api.setActiveTools.mock.calls.flatMap(([next]: [string[]]) => next).filter((name: string) => /^mcp__\w+__\w+$/.test(name))).toEqual([]);
    });

    it("never takes a tool name another extension registered, and keeps its own names across syncs", async () => {
      // Pi's built-in MCP registered the same server's tool under the shared naming scheme.
      const piTools = [{ name: "mcp__proxy__echo" }];
      const { api, config, state } = await bootCached(
        { proxy: [{ command: "x", lifecycle: "eager" }, [echoTool, { name: "run" }]] }, {}, true,
        (pi) => pi.getAllTools.mockImplementation(() => piTools),
      );
      await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
      const deferredNames = () => [...new Set(api.registerTool.mock.calls.map((call: any[]) => call[0])
        .filter((tool: { exposure?: string }) => tool.exposure === "deferred").map((tool: { name: string }) => tool.name))];

      expect(registrations(api, "mcp__proxy__echo")).toEqual([]);
      const first = deferredNames();
      expect(first).toEqual([expect.stringMatching(/^mcp__proxy__echo_[0-9a-f]{8}$/), "mcp__proxy__run"]);

      // Pi now also lists this adapter's own registrations; a re-sync must not rename them.
      piTools.push(...first.map((name) => ({ name })));
      mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { proxy: cacheEntry(config.mcpServers.proxy!, { tools: [echoTool, { name: "run" }, { name: "late" }] }) } });
      state.onToolMetadataUpdated("proxy", "tools-list-changed");

      expect(deferredNames()).toEqual([...first, "mcp__proxy__late"]);
    });

    it("registers an Executor app tool once across unchanged syncs, again when its input type changes, and never activates it", async () => {
      const executor = { command: "executor", lifecycle: "eager" };
      const catalog = (inputType: string) => ({
        version: 1,
        servers: {
          executor: cacheEntry(executor, {
            tools: [{ name: "search" }],
            executorApps: {
              tools: [{ path: "tools.github.issues.list", canonicalPath: "github.issues.list", description: "List issues", inputType }],
              total: 1, cap: 1000, fetchedAt: Date.now(),
            },
          }),
        },
      });
      const { api, state, activeTools } = await bootCached({ executor: [executor, [{ name: "search" }]] });
      mocks.loadMetadataCache.mockReturnValue(catalog("{ repo: string }"));
      await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
      state.onToolMetadataUpdated("executor", "resync");
      api.setActiveTools.mockClear();

      state.onToolMetadataUpdated("executor", "resync");
      expect(registrations(api, "mcp__executor__github_issues_list")).toEqual([
        expect.objectContaining({ exposure: "deferred", description: "List issues\n\nExecutor app tool github.issues.list. Input: { repo: string }" }),
      ]);

      mocks.loadMetadataCache.mockReturnValue(catalog("{ repo: string, state?: string }"));
      state.onToolMetadataUpdated("executor", "resync");
      expect(registrations(api, "mcp__executor__github_issues_list").map((tool: { description: string }) => tool.description.split("Input: ")[1]))
        .toEqual(["{ repo: string }", "{ repo: string, state?: string }"]);
      expect(api.setActiveTools).not.toHaveBeenCalled();
      expect(activeTools()).not.toContain("mcp__executor__github_issues_list");
    });

    it("re-registers the deferred tools of a disabled or removed server as hidden", async () => {
      const { api, config, proxyTool } = await bootCached({ proxy: [{ command: "x" }, [echoTool]], gone: [{ command: "g" }, [{ name: "run" }]] });
      (config.mcpServers.proxy as Record<string, unknown>).disabled = true;
      delete config.mcpServers.gone;
      mocks.executeConnect.mockResolvedValue({ content: [{ type: "text", text: "connected" }] });

      await proxyTool.execute("c1", { connect: "proxy" });

      for (const name of ["mcp__proxy__echo", "mcp__gone__run"]) {
        const registered = registrations(api, name);
        expect(registered.at(-1)).toMatchObject({ exposure: "hidden", execute: registered[0].execute });
      }
    });

    it("keeps deferred tools registered through failure backoff, and gives a backed-off direct server's tools none", async () => {
      const { api, state, activeTools } = await bootCached({
        direct: [{ command: "d", directTools: true, lifecycle: "eager" }, [{ name: "find" }]],
        proxy: [{ command: "x" }, [echoTool]],
      });
      await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
      const before = api.registerTool.mock.calls.length;
      state.failureTracker.set("direct", Date.now());
      state.failureTracker.set("proxy", Date.now());

      state.onToolMetadataUpdated("proxy", "failure-backoff-started");

      expect(activeTools()).not.toContain("direct_find");
      const registeredSince = api.registerTool.mock.calls.slice(before).map((call: any[]) => call[0].name);
      expect(registeredSince.filter((name: string) => name.startsWith("mcp__proxy__") || name.startsWith("mcp__direct__"))).toEqual([]);
      expect(registrations(api, "mcp__proxy__echo")).toMatchObject([{ exposure: "deferred" }]);
    });

    it("registers no deferred tools with MCP_DIRECT_TOOLS=__none__", async () => {
      vi.stubEnv("MCP_DIRECT_TOOLS", "__none__");
      try {
        const { api, handlers } = await bootCached({ proxy: [{ command: "x" }, [echoTool]] });
        expect(registrations(api, "mcp__proxy__echo")).toEqual([]);
        // No tool_call handler, so Pi skips its tool_call pipeline for every call.
        expect(handlers.has("tool_call")).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("freezes the deferred surface with settings.freezeDirectTools", async () => {
      const { api, config, state } = await bootCached({ proxy: [{ command: "x", lifecycle: "eager" }, [echoTool]] }, { freezeDirectTools: true });
      await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
      mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { proxy: cacheEntry(config.mcpServers.proxy!, { tools: [echoTool, { name: "late" }] }) } });

      state.onToolMetadataUpdated("proxy", "tools-changed");

      expect(registrations(api, "mcp__proxy__echo")).toHaveLength(1);
      expect(registrations(api, "mcp__proxy__late")).toEqual([]);
    });

    it("registers nothing new before Pi 0.99, and the proxy keeps its exact key list", async () => {
      const { api, handlers } = await bootCached({ proxy: [{ command: "x" }, [echoTool]] }, {}, false);

      expect(api.registerTool.mock.calls.map((call: any[]) => call[0].name).filter((name: string) => name.startsWith("mcp__proxy__"))).toEqual([]);
      expect(handlers.has("tool_call")).toBe(false);
      expect(Object.keys(registeredTool(api, "mcp"))).toEqual(
        ["name", "label", "description", "promptSnippet", "renderShell", "renderCall", "parameters", "renderResult", "execute"],
      );
      expect(registeredTool(api, "mcp__proxy")).not.toHaveProperty("reachesTools");
    });

    it("declares what mcp and a namespace proxy reach", async () => {
      const { api } = await bootCached({ proxy: [{ command: "x" }, [echoTool]] });

      expect(registeredTool(api, "mcp").reachesTools()).toBe("all");
      expect(registeredTool(api, "mcp__proxy").reachesTools()).toEqual(["mcp__proxy"]);
    });

    const textBlocks = (value: string) => [{ type: "text", text: value }];
    const echoCall = (originalName = "echo") => ({
      serverName: "proxy",
      toolMeta: { name: `proxy_${originalName}`, originalName, description: "" },
      args: { value: "v" },
      callIdentity: { server: "proxy", tool: originalName, canonicalTool: `proxy_${originalName}` },
    });

    // The hand-off the mcp proxy gives executeCall for a call in this tool context.
    async function proxyHandOff(api: any, ctx: unknown, tool = "proxy_echo") {
      let handOff: any;
      mocks.executeCall.mockImplementationOnce(async (...args: any[]) => {
        handOff = args[9];
        return { content: [], details: {} };
      });
      await registeredTool(api, "mcp").execute("c1", { tool }, undefined, undefined, ctx);
      return handOff;
    }

    function nestedContext(api: any, tools: string[]) {
      const ctx: { tools: { name: string }[]; executeTool: ReturnType<typeof vi.fn> } = {
        tools: tools.map((name) => ({ name })),
        // Pi's nested pipeline: run the registered tool as `<caller>/1`, turning a throw into an error result.
        executeTool: vi.fn(async (name: string, args: unknown) => {
          try {
            return { result: await registeredTool(api, name).execute("c1/1", args, undefined, undefined, ctx), isError: false };
          } catch (error) {
            return { result: { content: textBlocks(String(error)), details: {} }, isError: true };
          }
        }),
      };
      return ctx;
    }

    it("keeps calls in the proxy before Pi 0.99 and without ctx.executeTool", async () => {
      const old = await bootCached({ proxy: [{ command: "x" }, [echoTool]] }, {}, false);
      expect(await proxyHandOff(old.api, nestedContext(old.api, ["mcp__proxy__echo"]))).toBeUndefined();
      const { api } = await bootCached({ proxy: [{ command: "x" }, [echoTool]] });
      expect(await proxyHandOff(api, { hasUI: false })).toBeUndefined();
      expect(await proxyHandOff(api, nestedContext(api, ["mcp__proxy__echo"]))).toBeTypeOf("function");
    });

    it("runs a handed-off call in the proxy under the registered tool, and reports a blocked or throwing one", async () => {
      const { api } = await bootCached({ proxy: [{ command: "x" }, [echoTool]] });
      const ctx = nestedContext(api, ["mcp__proxy__echo"]);
      // The model names the tool loosely; the nested leg gets the canonical name.
      const handOff = await proxyHandOff(api, ctx, "echo");
      const inProxy = { content: textBlocks("echoed"), details: { mode: "call", server: "proxy", tool: "echo", canonicalTool: "proxy_echo" } };
      mocks.executeCall.mockResolvedValueOnce(inProxy);

      await expect(handOff(echoCall())).resolves.toEqual(inProxy);
      expect(ctx.executeTool).toHaveBeenCalledWith("mcp__proxy__echo", { value: "v" });
      expect(mocks.executeCall).toHaveBeenLastCalledWith(expect.anything(), "proxy_echo", { value: "v" }, "proxy", expect.any(Function), undefined, undefined, undefined, "c1");

      ctx.executeTool.mockResolvedValueOnce({ result: { content: textBlocks("Blocked by policy"), details: {} }, isError: true });
      await expect(handOff(echoCall())).resolves.toEqual({
        content: textBlocks("Blocked by policy"),
        details: { mode: "call", error: "nested_call_failed", server: "proxy", tool: "echo", canonicalTool: "proxy_echo" },
      });

      mocks.executeCall.mockRejectedValueOnce(new Error("aborted"));
      await expect(handOff(echoCall())).rejects.toThrow("aborted");
    });

    it("answers tool_not_registered only after a forced registration, and keeps frozen or uncallable tools in the proxy", async () => {
      const { api, config } = await bootCached({ proxy: [{ command: "x" }, [echoTool]] });
      const ctx = nestedContext(api, []);
      const handOff = await proxyHandOff(api, ctx);

      await expect(handOff(echoCall("ghost"))).resolves.toMatchObject({ details: { mode: "call", error: "tool_not_registered", server: "proxy", tool: "ghost" } });
      // Registered, but not callable, as when the host deactivated a direct tool.
      await expect(handOff(echoCall())).resolves.toBeUndefined();
      expect(ctx.executeTool).not.toHaveBeenCalled();

      mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { proxy: cacheEntry(config.mcpServers.proxy!, { tools: [echoTool, { name: "late" }] }) } });
      ctx.tools.push({ name: "mcp__proxy__late" });
      mocks.executeCall.mockResolvedValueOnce({ content: textBlocks("late"), details: { mode: "call" } });
      await expect(handOff(echoCall("late"))).resolves.toEqual({ content: textBlocks("late"), details: { mode: "call" } });
      expect(ctx.executeTool).toHaveBeenCalledWith("mcp__proxy__late", { value: "v" });

      const frozen = await bootCached({ proxy: [{ command: "x", lifecycle: "eager" }, [echoTool]] }, { freezeDirectTools: true });
      await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(frozen.state));
      const frozenHandOff = await proxyHandOff(frozen.api, nestedContext(frozen.api, []));
      await expect(frozenHandOff(echoCall("ghost"))).resolves.toBeUndefined();
    });

    // A booted session with a registered server, plus `docs`, configured but never connected.
    async function bootWithUnconnectedServer(settings: Record<string, unknown> = {}) {
      const booted = await bootCached({ proxy: [{ command: "x", lifecycle: "eager" }, [echoTool]] }, settings);
      await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(booted.state));
      booted.config.mcpServers.docs = { command: "d" };
      booted.state.manager.isConnecting = vi.fn(() => false);
      const connectDocs = () => {
        mocks.loadMetadataCache.mockReturnValue({
          version: 1,
          servers: {
            proxy: cacheEntry(booted.config.mcpServers.proxy!, { tools: [echoTool] }),
            docs: cacheEntry(booted.config.mcpServers.docs, { tools: [{ name: "find" }] }),
          },
        });
        booted.state.onToolMetadataUpdated("docs", "lazy-connect");
        return true;
      };
      const toolCall = (toolName: string, input: unknown, signal?: AbortSignal) =>
        booted.handlers.get("tool_call")!({ type: "tool_call", toolName, toolCallId: "t1", input }, { signal });
      return { ...booted, connectDocs, toolCall };
    }
    const scriptWords = (input: { code: string }) => input.code.match(/\w+/g) ?? [];

    it("connects the one unregistered server a named reach names and registers it before the call runs", async () => {
      const { api, state, connectDocs, toolCall } = await bootWithUnconnectedServer();
      api.getAllTools.mockReturnValue([{ name: "codemode", reachesTools: scriptWords }]);
      mocks.lazyConnect.mockImplementation(async () => connectDocs());

      await toolCall("codemode", { code: "await tools.mcp__docs__find({}); await tools.mcp__proxy__echo({})" });
      expect(registeredTool(api, "mcp__docs__find")).toMatchObject({ exposure: "deferred" });
      await toolCall("codemode", { code: "await tools.mcp__docs__find({})" });

      expect(mocks.lazyConnect.mock.calls).toEqual([[state, "docs", undefined]]);
    });

    it("lets a reach of all await a connection already in flight, and start none", async () => {
      const { api, config, state, connectDocs, toolCall } = await bootWithUnconnectedServer();
      config.mcpServers.idle = { command: "i" };
      state.manager.isConnecting = vi.fn((serverName: string) => serverName === "docs");
      let finishConnect!: () => void;
      mocks.lazyConnect.mockImplementation(() => new Promise((resolveConnect) => { finishConnect = () => resolveConnect(connectDocs()); }));
      api.getAllTools.mockReturnValue([{ name: "tool_search", reachesTools: () => "all" }]);

      const call = toolCall("tool_search", { query: "find" });
      await vi.waitFor(() => expect(mocks.lazyConnect).toHaveBeenCalled());
      expect(registeredTool(api, "mcp__docs__find")).toBeUndefined();
      finishConnect();
      await call;

      expect(registeredTool(api, "mcp__docs__find")).toMatchObject({ exposure: "deferred" });
      expect(mocks.lazyConnect.mock.calls.map((callArgs: unknown[]) => callArgs[1])).toEqual(["docs"]);
    });

    it("lets the call run when the connect fails or does not finish", async () => {
      const { api, toolCall } = await bootWithUnconnectedServer();
      api.getAllTools.mockReturnValue([{ name: "codemode", reachesTools: scriptWords }]);
      mocks.lazyConnect.mockResolvedValueOnce(false).mockReturnValueOnce(new Promise(() => {}));

      await expect(toolCall("codemode", { code: "tools.mcp__docs__find()" })).resolves.toBeUndefined();
      const controller = new AbortController();
      const hanging = toolCall("codemode", { code: "tools.mcp__docs__find()" }, controller.signal);
      await vi.waitFor(() => expect(mocks.lazyConnect).toHaveBeenCalledTimes(2));
      controller.abort();
      await expect(hanging).resolves.toBeUndefined();
      expect(registeredTool(api, "mcp__docs__find")).toBeUndefined();
    });

    it("re-registers a deferred tool whose cached description changed, and nothing on an unchanged re-sync", async () => {
      const { api, config, state } = await bootCached({ proxy: [{ command: "x", lifecycle: "eager" }, [echoTool]] });
      await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
      const registered = api.registerTool.mock.calls.length;

      // A connect restamps the entry's cachedAt (withSessionMetadata does on every sync) with the same tools.
      mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { proxy: { ...cacheEntry(config.mcpServers.proxy!, { tools: [echoTool] }), cachedAt: Date.now() + 1 } } });
      state.onToolMetadataUpdated("proxy", "lazy-connect");
      state.onToolMetadataUpdated("proxy", "lazy-connect");
      expect(api.registerTool.mock.calls.length).toBe(registered);

      mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { proxy: { ...cacheEntry(config.mcpServers.proxy!, { tools: [{ ...echoTool, description: "Echo, now louder" }] }), cachedAt: Date.now() + 1 } } });
      state.onToolMetadataUpdated("proxy", "tools-list-changed");

      expect(registrations(api, "mcp__proxy__echo").at(-1)).toMatchObject({ description: "Echo, now louder", exposure: "deferred" });
    });

    it("re-registers a deferred tool that stops taking a bound argument", async () => {
      const lookup = (properties: Record<string, unknown>) => ({ name: "lookup", inputSchema: { type: "object", properties } });
      const { api, config, state } = await bootCached({ s: [{ command: "x", lifecycle: "eager", toolArguments: { siteId: "north" } }, [lookup({ siteId: { type: "string" }, query: { type: "string" } })]] });
      await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
      const registered = registrations(api, "mcp__s__lookup").length;

      mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { s: cacheEntry(config.mcpServers.s!, { tools: [lookup({ query: { type: "string" } })] }) } });
      state.onToolMetadataUpdated("s", "tools-list-changed");

      expect(registrations(api, "mcp__s__lookup").length).toBe(registered + 1);
    });

    it("adds and withdraws deferred tools when a server's tool list changes", async () => {
      const { api, config, state } = await bootCached({ proxy: [{ command: "x", lifecycle: "eager" }, [echoTool, { name: "old" }]] });
      await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
      mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { proxy: cacheEntry(config.mcpServers.proxy!, { tools: [echoTool, { name: "new" }] }) } });

      state.onToolMetadataUpdated("proxy", "tools-list-changed");

      expect(registeredTool(api, "mcp__proxy__new")).toMatchObject({ exposure: "deferred" });
      expect(registrations(api, "mcp__proxy__old").at(-1)).toMatchObject({ exposure: "hidden" });
    });

    it("never gives a name to a different tool within the session when the tool list changes", async () => {
      const { api, config, state } = await bootCached({ s: [{ command: "x", lifecycle: "eager" }, [{ name: "a_b" }]] });
      await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
      expect(registeredTool(api, "mcp__s__a_b")).toMatchObject({ label: "MCP: a_b", exposure: "deferred" });
      mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { s: cacheEntry(config.mcpServers.s!, { tools: [{ name: "a-b" }] }) } });

      state.onToolMetadataUpdated("s", "tools-list-changed");

      const replacement = api.registerTool.mock.calls.map((call: any[]) => call[0]).find((tool: { label: string }) => tool.label === "MCP: a-b");
      expect(replacement).toMatchObject({ name: expect.stringMatching(/^mcp__s__a_b_[0-9a-f]{8}$/), exposure: "deferred" });
      expect(registrations(api, "mcp__s__a_b").map((tool: { label: string }) => tool.label)).not.toContain("MCP: a-b");
    });

    it("keeps a resource tool registered as its URI changes, and gives same-named resources distinct names", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const { api, config, state } = await bootCached({ s: [{ command: "x", lifecycle: "eager" }, []] });
        await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
        const deferredNamesFor = (uri: string) => api.registerTool.mock.calls.map((call: any[]) => call[0])
          .filter((tool: { description: string; exposure?: string }) => tool.description === `Read resource: ${uri}` && tool.exposure === "deferred")
          .map((tool: { name: string }) => tool.name);
        const syncResources = (uris: string[]) => {
          mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { s: cacheEntry(config.mcpServers.s!, { tools: [], resources: uris.map((uri) => ({ name: "guide", uri })) }) } });
          state.onToolMetadataUpdated("s", "tools-list-changed");
        };

        for (const uri of ["file:///guide-1", "file:///guide-2", "file:///guide-3"]) {
          syncResources([uri]);
          expect(deferredNamesFor(uri)).toHaveLength(1);
        }
        syncResources(["file:///guide-4", "file:///guide-5"]);
        const [fourth] = deferredNamesFor("file:///guide-4");
        const [fifth] = deferredNamesFor("file:///guide-5");
        expect([fourth, fifth]).toEqual([expect.stringMatching(/^mcp__s__read_guide_[0-9a-f]{8}$/), expect.stringMatching(/^mcp__s__read_guide_[0-9a-f]{8}$/)]);
        expect(fourth).not.toBe(fifth);
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("skipping"));
      } finally {
        warn.mockRestore();
      }
    });

    it("does nothing for a tool without reachesTools, as before Pi 1.2, and skips its own MCP tools without a lookup", async () => {
      const { api, toolCall } = await bootWithUnconnectedServer();
      api.getAllTools.mockReturnValue([{ name: "codemode" }, { name: "bash" }]);
      api.getAllTools.mockClear(); // Each sync reads it once to keep other extensions' tool names.

      await toolCall("codemode", { code: "tools.mcp__docs__find()" });
      await toolCall("bash", { command: "mcp__docs__find" });
      expect(api.getAllTools).toHaveBeenCalledTimes(1);
      await toolCall("mcp__proxy__echo", {});

      expect(api.getAllTools).toHaveBeenCalledTimes(1);
      expect(mocks.lazyConnect).not.toHaveBeenCalled();
    });

    it("starts a deferred session's runtime for a reach that names a server without cached tools, and nothing for an \"all\" reach", async () => {
      const { resolveDirectTools } = await vi.importActual<typeof import("../direct-tool-surface.ts")>("../direct-tool-surface.ts");
      mocks.resolveDirectTools.mockImplementation(resolveDirectTools);
      const proxy = { command: "x" };
      const docs = { command: "d" };
      mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { proxy: cacheEntry(proxy, { tools: [echoTool] }) } });
      const { api, handlers, state } = await bootPi099(undefined, { settings: { deferWithMissingMetadata: true }, mcpServers: { proxy, docs } });
      api.getAllTools.mockReturnValue([{ name: "tool_search", reachesTools: () => "all" }, { name: "codemode", reachesTools: scriptWords }]);
      mocks.lazyConnect.mockImplementation(async () => {
        mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { proxy: cacheEntry(proxy, { tools: [echoTool] }), docs: cacheEntry(docs, { tools: [{ name: "find" }] }) } });
        state.onToolMetadataUpdated("docs", "lazy-connect");
        return true;
      });
      const toolCall = (toolName: string, input: unknown) =>
        handlers.get("tool_call")!({ type: "tool_call", toolName, toolCallId: "t1", input }, { signal: undefined, cwd: process.cwd(), hasUI: false });
      expect(registeredTool(api, "mcp__proxy__echo")).toMatchObject({ exposure: "deferred" });

      await toolCall("tool_search", { query: "find" });
      expect(mocks.initializeMcp).not.toHaveBeenCalled();

      await toolCall("codemode", { code: "await tools.mcp__docs__find({})" });
      expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);
      expect(mocks.lazyConnect).toHaveBeenCalledWith(state, "docs", undefined);
      expect(registeredTool(api, "mcp__docs__find")).toMatchObject({ exposure: "deferred" });
    });

    it("registers nothing for a reaching call when settings.freezeDirectTools is set", async () => {
      const { api, toolCall, connectDocs } = await bootWithUnconnectedServer({ freezeDirectTools: true });
      api.getAllTools.mockReturnValue([{ name: "codemode", reachesTools: scriptWords }]);
      mocks.lazyConnect.mockImplementation(async () => connectDocs());

      await toolCall("codemode", { code: "tools.mcp__docs__find()" });

      expect(mocks.lazyConnect).not.toHaveBeenCalled();
      expect(registeredTool(api, "mcp__docs__find")).toBeUndefined();
    });

    it("returns at once for an already-aborted reaching call while initialization is pending", async () => {
      const config = { settings: {}, mcpServers: { docs: { command: "d", lifecycle: "eager" } } };
      mocks.loadMcpConfig.mockReturnValue(config);
      mocks.initializeMcp.mockReturnValue(new Promise(() => {}));
      const { default: mcpAdapter } = await import("../index.ts");
      const { api, handlers } = createPi({ unregisterTool: false });
      api.registerMcpServer = vi.fn();
      api.getMcpServers = vi.fn(() => []);
      api.getAllTools.mockReturnValue([{ name: "codemode", reachesTools: () => "all" }]);
      mcpAdapter(api);
      void handlers.get("session_start")?.({}, {});
      await vi.waitFor(() => expect(mocks.initializeMcp).toHaveBeenCalled());
      const controller = new AbortController();
      controller.abort();

      const call = handlers.get("tool_call")!({ type: "tool_call", toolName: "codemode", toolCallId: "t1", input: {} }, { signal: controller.signal });

      await expect(Promise.race([call.then(() => "returned"), new Promise((resolveLate) => setTimeout(() => resolveLate("still waiting"), 200))]))
        .resolves.toBe("returned");
    });

    it("does not re-sync on repeated reaching calls for a server that cannot connect", async () => {
      const { api, toolCall } = await bootWithUnconnectedServer();
      api.getAllTools.mockReturnValue([{ name: "codemode", reachesTools: scriptWords }]);
      mocks.lazyConnect.mockResolvedValue(false);
      const cacheReads = mocks.loadMetadataCache.mock.calls.length;

      await toolCall("codemode", { code: "tools.mcp__docs__find()" });
      await toolCall("codemode", { code: "tools.mcp__docs__find()" });

      expect(mocks.loadMetadataCache.mock.calls.length).toBe(cacheReads);
      expect(registeredTool(api, "mcp__docs__find")).toBeUndefined();
    });

    it("connects every unregistered server a named reach names", async () => {
      const { api, config, state, toolCall } = await bootWithUnconnectedServer();
      config.mcpServers.gh = { command: "g" };
      const connected = new Set<string>();
      mocks.lazyConnect.mockImplementation(async (_state: unknown, serverName: string) => {
        connected.add(serverName);
        mocks.loadMetadataCache.mockReturnValue({
          version: 1,
          servers: {
            proxy: cacheEntry(config.mcpServers.proxy!, { tools: [echoTool] }),
            ...(connected.has("docs") ? { docs: cacheEntry(config.mcpServers.docs, { tools: [{ name: "find" }] }) } : {}),
            ...(connected.has("gh") ? { gh: cacheEntry(config.mcpServers.gh, { tools: [{ name: "issues" }] }) } : {}),
          },
        });
        state.onToolMetadataUpdated(serverName, "lazy-connect");
        return true;
      });
      api.getAllTools.mockReturnValue([{ name: "codemode", reachesTools: scriptWords }]);

      await toolCall("codemode", { code: "await tools.mcp__docs__find({}); await tools.mcp__gh__issues({})" });

      expect([...connected].sort()).toEqual(["docs", "gh"]);
      expect(registeredTool(api, "mcp__docs__find")).toMatchObject({ exposure: "deferred" });
      expect(registeredTool(api, "mcp__gh__issues")).toMatchObject({ exposure: "deferred" });
    });

    it("leaves mcp and the namespace proxies to connect on their own, keeping their first-call errors", async () => {
      const { api, toolCall } = await bootWithUnconnectedServer();
      // Even a proxy reach that names the unconnected server must not connect it ahead of the proxy's own call.
      const reachesDocs = vi.fn(() => ["mcp__docs"]);
      api.getAllTools.mockReturnValue(["mcp", "mcp__proxy"].map((name) => ({ name, reachesTools: reachesDocs })));

      for (const name of ["mcp", "mcp__proxy"]) await toolCall(name, { tool: "find" });

      expect(reachesDocs).not.toHaveBeenCalled();
      expect(mocks.lazyConnect).not.toHaveBeenCalled();
    });

    describe("script tools", () => {
      const closeStale = { description: "Close stale issues", file: "/no/such/close.js", inputSchema: { type: "object", properties: { repo: { type: "string" } }, required: ["repo"] } };
      const triage = { description: "Triage", file: "/no/such/triage.js" };
      // An eager server, so the session initializes and re-syncs.
      const eager: Record<string, [Record<string, unknown>, unknown[]]> = { boot: [{ command: "b", lifecycle: "eager" }, []] };
      const bootScripts = (scriptTools: Record<string, unknown>, servers = eager, settings: Record<string, unknown> = {}, setup?: (api: any) => void, pi099 = true) =>
        bootCached(servers, settings, pi099, setup, { scriptTools });
      const scriptRegistrations = (api: any) => api.registerTool.mock.calls.map((call: any[]) => call[0]).filter((tool: { label?: string }) => tool.label?.startsWith("Script: "));

      it("registers each as a deferred mcp__script__<name> tool with no prompt line, once across unchanged syncs", async () => {
        const { api, state, activeTools } = await bootScripts({ close_stale: closeStale, triage });
        await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
        state.onToolMetadataUpdated("none", "tools-changed");

        expect(scriptRegistrations(api).map((tool: { name: string }) => tool.name)).toEqual(["mcp__script__close_stale", "mcp__script__triage"]);
        for (const tool of scriptRegistrations(api)) {
          expect(tool).toMatchObject({ exposure: "deferred", namespace: { name: "mcp__script" } });
          expect(tool).not.toHaveProperty("promptSnippet");
          expect(tool).not.toHaveProperty("outputSchema");
        }
        expect(registeredTool(api, "mcp__script__close_stale")).toMatchObject({
          label: "Script: close_stale", description: "Close stale issues", parameters: closeStale.inputSchema,
        });
        expect(registeredTool(api, "mcp__script__triage").parameters).toMatchObject({ type: "object", properties: {} });
        expect(activeTools().filter((name) => name.startsWith("mcp__script"))).toEqual([]);
        expect(state.scriptToolIssues).toEqual([]);
      });

      it("declares a script tool with declare: true", async () => {
        const { api, activeTools } = await bootScripts({ close_stale: { ...closeStale, declare: true } });

        expect(registeredTool(api, "mcp__script__close_stale")).not.toHaveProperty("exposure");
        expect(registeredTool(api, "mcp__script__close_stale")).not.toHaveProperty("promptSnippet");
        expect(activeTools()).toContain("mcp__script__close_stale");
      });

      it("keeps an MCP tool of a server named script reachable under a hashed name, for good", async () => {
        const { api, state } = await bootScripts({ close_stale: closeStale }, { script: [{ command: "s", lifecycle: "eager" }, [{ name: "close_stale" }]] });
        await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
        const mcpNames = () => api.registerTool.mock.calls.map((call: any[]) => call[0])
          .filter((tool: { label?: string }) => tool.label === "MCP: close_stale").map((tool: { name: string }) => tool.name);

        expect(registrations(api, "mcp__script__close_stale")).toMatchObject([{ label: "Script: close_stale" }]);
        expect(mcpNames()).toEqual([expect.stringMatching(/^mcp__script__close_stale_[0-9a-f]{8}$/)]);

        // Withdrawn from the config, the script tool's name still never goes to the MCP tool.
        delete (state.config as Record<string, unknown>).scriptTools;
        state.onToolMetadataUpdated("script", "tools-changed");
        expect(registrations(api, "mcp__script__close_stale").at(-1)).toMatchObject({ label: "Script: close_stale", exposure: "hidden" });
        expect(new Set(mcpNames()).size).toBe(1);
        expect(mcpNames()[0]).not.toBe("mcp__script__close_stale");
      });

      it("warns at session start about a script tool a sync left out, once however often it syncs", async () => {
        const notify = vi.fn();
        const local = { command: "l", directTools: true, toolPrefix: "none", lifecycle: "eager" };
        const { state } = await bootCached({ local: [local, [{ name: "mcp__script__close_stale" }]] }, {}, true, undefined, { scriptTools: { close_stale: closeStale } }, { hasUI: true, ui: { notify } });
        await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
        state.onToolMetadataUpdated("local", "tools-changed");
        state.onToolMetadataUpdated("local", "tools-changed");

        const line = 'Script tool "close_stale" was not loaded — mcp__script__close_stale is already the name of a direct MCP tool.';
        expect(state.scriptToolIssues).toEqual([line]);
        expect(notify.mock.calls.filter(([text]) => text === line)).toEqual([[line, "warning"]]);
      });

      it("leaves a direct tool that takes a script tool's name registered", async () => {
        const local = { command: "l", directTools: true, toolPrefix: "none", lifecycle: "eager" };
        const unregisterTool = vi.fn(() => true);
        const { api, state } = await bootScripts({ close_stale: closeStale }, { local: [local, []] }, {}, (pi) => { pi.unregisterTool = unregisterTool; });
        await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
        expect(registrations(api, "mcp__script__close_stale")).toMatchObject([{ label: "Script: close_stale" }]);

        // The server now has a direct tool under the script tool's name: the direct tool takes it.
        mocks.loadMetadataCache.mockReturnValue({ version: 1, servers: { local: cacheEntry(local, { tools: [{ name: "mcp__script__close_stale" }] }) } });
        state.onToolMetadataUpdated("local", "tools-changed");

        expect(registrations(api, "mcp__script__close_stale").at(-1)).toMatchObject({ label: "MCP: mcp__script__close_stale" });
        expect(registrations(api, "mcp__script__close_stale").at(-1)).not.toHaveProperty("exposure");
        expect(unregisterTool).not.toHaveBeenCalledWith("mcp__script__close_stale");
        expect(state.scriptToolIssues).toEqual(['Script tool "close_stale" was not loaded — mcp__script__close_stale is already the name of a direct MCP tool.']);
      });

      it("drops a script tool whose name a direct tool, a namespace tool or another extension has, with the reason", async () => {
        const { api, state } = await bootScripts(
          { close_stale: closeStale, other: triage, triage, kept: triage },
          {
            ...eager,
            local: [{ command: "l", directTools: true, toolPrefix: "none" }, [{ name: "mcp__script__close_stale" }]],
            script__other: [{ command: "o" }, [{ name: "run" }]],
          },
          {},
          (pi) => pi.getAllTools.mockImplementation(() => [{ name: "mcp__script__triage" }]),
        );
        await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));

        expect(scriptRegistrations(api).map((tool: { name: string }) => tool.name)).toEqual(["mcp__script__kept"]);
        expect(state.scriptToolIssues).toEqual([
          'Script tool "close_stale" was not loaded — mcp__script__close_stale is already the name of a direct MCP tool.',
          'Script tool "other" was not loaded — mcp__script__other is already the name of an MCP server\'s namespace tool.',
          'Script tool "triage" was not loaded — mcp__script__triage is already registered by another extension.',
        ]);
      });

      it("refuses a call from another tool, such as codemode, and runs the model's own call", async () => {
        const { api, handlers } = await bootScripts({ close_stale: closeStale });
        const tool = registeredTool(api, "mcp__script__close_stale");
        const toolCall = handlers.get("tool_call")!;
        await toolCall({ toolName: "codemode", toolCallId: "cm-1", input: {} }, { signal: undefined });
        await toolCall({ toolName: "mcp__script__close_stale", toolCallId: "cm-1/1", parentToolCallId: "cm-1", input: { repo: "a/b" } }, { signal: undefined });
        await toolCall({ toolName: "mcp__script__close_stale", toolCallId: "model-1", input: { repo: "a/b" } }, { signal: undefined });

        await expect(tool.execute("cm-1/1", { repo: "a/b" }, undefined, undefined, {})).resolves.toEqual({
          content: [{ type: "text", text: 'Script tool "close_stale" cannot run inside another script. Pi does not let a codemode script start another script, so call this tool directly.' }],
          details: { mode: "script_tool", tool: "close_stale", error: "nested_script_tool" },
        });
        // The model's call gets as far as reading the file.
        await expect(tool.execute("model-1", { repo: "a/b" }, undefined, undefined, {})).resolves.toMatchObject({
          details: { mode: "script_tool", tool: "close_stale", error: "script_file_missing" },
        });
      });

      it("registers no script tool with MCP_DIRECT_TOOLS=__none__", async () => {
        vi.stubEnv("MCP_DIRECT_TOOLS", "__none__");
        try {
          const { api } = await bootScripts({ close_stale: closeStale });
          expect(scriptRegistrations(api)).toEqual([]);
        } finally {
          vi.unstubAllEnvs();
        }
      });

      it("freezes script tools with settings.freezeDirectTools", async () => {
        const { api, state } = await bootScripts({ close_stale: closeStale }, eager, { freezeDirectTools: true });
        await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
        (state.config.scriptTools as Record<string, unknown>).triage = triage;

        state.onToolMetadataUpdated("none", "tools-changed");

        expect(scriptRegistrations(api).map((tool: { name: string }) => tool.name)).toEqual(["mcp__script__close_stale"]);
      });

      it.each([false, true])("starts the session's trust check instead of deferring it when a project file defines a script tool (%s)", async (project) => {
        const markProject = () => {
          const config = mocks.loadMcpConfig();
          Object.defineProperty(config, Symbol.for("pi-mcp-adapter/config-source-metadata"), {
            value: { projectServers: new Map(), projectScriptTools: new Map([["close_stale", { path: "/project/.pi/mcp-adapter.json" }]]) },
          });
        };
        await bootScripts({ close_stale: closeStale }, { lazy: [{ command: "l" }, [{ name: "find" }]] }, {}, project ? markProject : undefined);

        expect(mocks.initializeMcp).toHaveBeenCalledTimes(project ? 1 : 0);
      });

      it("lists a project script tool that trust blocked in /mcp-adapter, apart from the migration notices", async () => {
        const { api, state } = await bootScripts({ kept: triage });
        await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
        state.blockedScriptTools = new Map([["close_stale", { reason: "approval-required", source: { path: "/project/.pi/mcp-adapter.json" } }]]);

        state.onToolMetadataUpdated("boot", "tools-changed");

        expect(state.scriptToolIssues).toEqual([
          '/project/.pi/mcp-adapter.json: script tool "close_stale" was not loaded — it needs your approval; approve it in a trusted interactive session or set user-global settings.projectServers to "allow".',
        ]);
        expect(state.migrationNotices).toEqual([]);
        expect(scriptRegistrations(api).map((tool: { name: string }) => tool.name)).toEqual(["mcp__script__kept"]);
      });

      it.each([false, true])("hands mcp({ tool }) for a script tool to the registered tool, or with a frozen surface runs it in the proxy (frozen: %s)", async (frozen) => {
        const { api, state } = await bootScripts({ close_stale: closeStale }, eager, frozen ? { freezeDirectTools: true } : {});
        await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
        const ran = { content: [{ type: "text", text: "ran" }], details: { mode: "script_tool", tool: "close_stale", calls: [] } };
        const executeTool = vi.fn(async () => ({ isError: false, result: ran }));
        const ctx = { executeTool, tools: [{ name: "mcp__script__close_stale" }] };

        const result = await registeredTool(api, "mcp").execute("mcp-1", { tool: "close_stale", args: { repo: "a/b" } }, undefined, undefined, ctx);

        if (frozen) {
          expect(executeTool).not.toHaveBeenCalled();
          expect(result.details).toEqual({ mode: "script_tool", tool: "close_stale", error: "script_file_missing" });
        } else {
          expect(executeTool).toHaveBeenCalledWith("mcp__script__close_stale", { repo: "a/b" });
          expect(result).toEqual(ran);
        }
        expect(mocks.executeCall).not.toHaveBeenCalled();
      });

      it("refuses extract on a script tool without running it", async () => {
        const { api, state } = await bootScripts({ close_stale: closeStale }, eager, { extraction: { allowedServers: ["boot"] } });
        await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
        const executeTool = vi.fn();

        const result = await registeredTool(api, "mcp").execute("mcp-1", { tool: "close_stale", args: { repo: "a/b" }, extract: { n: "number" } }, undefined, undefined, { executeTool, tools: [] });

        expect(result).toEqual({
          content: [{ type: "text", text: "extract works only with MCP tools, not script tools." }],
          details: { mode: "call", error: "extract_not_supported" },
        });
        expect(executeTool).not.toHaveBeenCalled();
        expect(mocks.executeCall).not.toHaveBeenCalled();
      });

      it("runs mcp({ tool }) for a script tool in the proxy under MCP_DIRECT_TOOLS=__none__, refusing a nested-shaped call id", async () => {
        vi.stubEnv("MCP_DIRECT_TOOLS", "__none__");
        try {
          const { prepareDirectToolArguments } = await vi.importActual<typeof import("../direct-tool-surface.ts")>("../direct-tool-surface.ts");
          mocks.prepareDirectToolArguments.mockImplementation(prepareDirectToolArguments);
          const { api, state } = await bootScripts({ close_stale: closeStale });
          await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
          const call = (id: string, args: Record<string, unknown>) =>
            registeredTool(api, "mcp").execute(id, { tool: "close_stale", args }, undefined, undefined, {});

          expect((await call("cm-1/1", { repo: "a/b" })).details).toEqual({ mode: "script_tool", tool: "close_stale", error: "nested_script_tool" });
          // A model call gets as far as reading the file, in the proxy: nothing is registered to hand it to.
          expect((await call("model-1", { repo: "a/b" })).details).toEqual({ mode: "script_tool", tool: "close_stale", error: "script_file_missing" });
          expect((await call("model-2", {})).details).toMatchObject({ mode: "script_tool", tool: "close_stale", error: "call_failed" });
          expect(scriptRegistrations(api)).toEqual([]);
          expect(mocks.executeCall).not.toHaveBeenCalled();
        } finally {
          vi.unstubAllEnvs();
        }
      });

      it("registers none before Pi 0.99, and says why", async () => {
        const { api, state } = await bootScripts({ close_stale: closeStale }, eager, {}, undefined, false);
        await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));

        expect(scriptRegistrations(api)).toEqual([]);
        expect(state.scriptToolIssues).toEqual(["Script tools need Pi 0.99.0 or later, so none were loaded."]);
      });

      it("refuses to save a script tool before Pi 0.99, asking nothing", async () => {
        const { api, state } = await bootScripts({}, eager, {}, undefined, false);
        await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
        const select = vi.fn();
        const result = await registeredTool(api, "mcp").execute("save-1", { action: "save-script", args: { name: "greet", description: "D", code: "return 1;" } }, undefined, undefined,
          { cwd: "/tmp/project", hasUI: true, mode: "tui", isProjectTrusted: () => true, ui: { select, editor: vi.fn() } });

        expect(result).toEqual({
          content: [{ type: "text", text: "Saving a script tool needs Pi 0.99.0 or later, which runs script tools. Nothing was written." }],
          details: { mode: "save-script", name: "greet", error: "unsupported_pi" },
        });
        expect(select).not.toHaveBeenCalled();
      });

      it("refuses a project save in exclusive config mode, asking nothing", async () => {
        const { api, state } = await bootScripts({});
        await vi.waitFor(() => expect(mocks.updateStatusBar).toHaveBeenCalledWith(state));
        vi.stubEnv("PI_MCP_CONFIG_MODE", "exclusive");
        try {
          const select = vi.fn();
          const result = await registeredTool(api, "mcp").execute("save-1", { action: "save-script", args: { name: "greet", description: "D", code: "return 1;", target: "project" } }, undefined, undefined,
            { cwd: "/tmp/project", hasUI: true, mode: "tui", isProjectTrusted: () => true, ui: { select, editor: vi.fn() } });
          expect(result.details).toEqual({ mode: "save-script", name: "greet", error: "inactive_target" });
          expect(select).not.toHaveBeenCalled();
        } finally {
          vi.unstubAllEnvs();
        }
      });
    });
  });
});
