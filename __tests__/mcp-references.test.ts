import { describe, expect, it } from "vitest";
import { computeServerHash } from "../metadata-cache.ts";
import type { CachedTool, McpConfig, ServerEntry } from "../types.ts";
import { namespaceProxyName, parseMcpReference, resolveMcpToolReferences } from "../mcp-references.ts";

const cacheFor = (entries: Array<[string, { definition: ServerEntry; tools: CachedTool[]; cachedAt?: number; configHash?: string }]>) => ({
  version: 1,
  servers: Object.fromEntries(entries.map(([serverName, entry]) => [serverName, {
    configHash: entry.configHash ?? computeServerHash(entry.definition),
    cachedAt: entry.cachedAt ?? Date.now(),
    tools: entry.tools,
    resources: [],
  }])),
});

const cacheWithResources = (entries: Array<[string, { definition: ServerEntry; tools: CachedTool[]; resources: Array<{ name: string; uri: string }>; cachedAt?: number; configHash?: string }]>) => ({
  version: 1,
  servers: Object.fromEntries(entries.map(([serverName, entry]) => [serverName, {
    configHash: entry.configHash ?? computeServerHash(entry.definition),
    cachedAt: entry.cachedAt ?? Date.now(),
    tools: entry.tools,
    resources: entry.resources,
  }])),
});

const configFor = (mcpServers: Record<string, ServerEntry>, settings?: McpConfig["settings"]): McpConfig => ({
  mcpServers,
  ...(settings ? { settings } : {}),
});

describe("parseMcpReference", () => {
  it("parses server and server/tool references", () => {
    expect(parseMcpReference("mcp:context-mode")).toEqual({ raw: "mcp:context-mode", server: "context-mode" });
    expect(parseMcpReference("mcp:context-mode/query_docs")).toEqual({ raw: "mcp:context-mode/query_docs", server: "context-mode", tool: "query_docs" });
  });

  it("does not parse non-mcp references", () => {
    expect(parseMcpReference("read")).toEqual({ raw: "read" });
  });
});

describe("namespaceProxyName", () => {
  it("uses the runtime namespace proxy convention", () => {
    expect(namespaceProxyName("context-mode")).toBe("mcp__context_mode");
  });

  it("encodes only unsafe characters so dotted names stay under provider limits", () => {
    const name = namespaceProxyName("awslabs.aws-documentation-mcp-server");
    expect(name).toBe("mcp___mcpns_awslabs_2e_aws__documentation__mcp__server");
    expect(name.length).toBeLessThanOrEqual(64);
  });

  it("keeps encoded names injective", () => {
    expect(namespaceProxyName("_mcpns_.")).not.toBe(namespaceProxyName("_mcpns__2e_"));
    expect(namespaceProxyName("a.b")).not.toBe(namespaceProxyName("a_2e_b"));
  });

  it("caps over-long names at 64 characters with a distinguishing digest", () => {
    const cjk = namespaceProxyName("数据库数据库数据库");
    const ascii = namespaceProxyName("a".repeat(70));
    for (const name of [cjk, ascii]) {
      expect(name.length).toBeLessThanOrEqual(64);
      expect(name).toMatch(/^mcp___mcpns_[A-Za-z0-9_]+$/);
    }
    expect(namespaceProxyName("a".repeat(70))).not.toBe(namespaceProxyName("a".repeat(71)));
    const base = "a".repeat(60);
    expect(namespaceProxyName(`${base}\uD800`)).not.toBe(namespaceProxyName(`${base}\uFFFD`));
  });

  it("reserves the hash discriminator so literal names cannot mimic long hashes", () => {
    const name = namespaceProxyName("a".repeat(70));
    expect(name).toMatch(/^mcp___mcpns__h_[A-Za-z0-9_]+_[0-9a-f]{16}$/);
    expect(name.length).toBeLessThanOrEqual(64);
    expect(namespaceProxyName(name.slice("mcp__".length))).not.toBe(name);
  });
});

describe("resolveMcpToolReferences", () => {
  it.each([undefined, false])("expands direct server references when namespaceProxyTools is %s", (namespaceProxyTools) => {
    const definition: ServerEntry = { command: "demo", directTools: true };
    const result = resolveMcpToolReferences(
      ["mcp:demo"],
      configFor({ demo: definition }, { namespaceProxyTools }),
      cacheFor([["demo", { definition, tools: [{ name: "search" }, { name: "fetch" }] }]]),
    );

    expect(result).toEqual({ names: ["demo_search", "demo_fetch"], diagnostics: [] });
  });

  it("resolves direct server/tool and bare registered-tool references", () => {
    const definition: ServerEntry = { command: "demo", directTools: true };
    const config = configFor({ demo: definition });
    const cache = cacheFor([["demo", { definition, tools: [{ name: "search" }] }]]);

    expect(resolveMcpToolReferences(["mcp:demo/search"], config, cache).names).toEqual(["demo_search"]);
    expect(resolveMcpToolReferences(["mcp:demo_search"], config, cache).names).toEqual(["demo_search"]);
  });

  it("resolves proxy-only server/tool references to the namespace proxy after validating the tool", () => {
    const definition: ServerEntry = { command: "demo" };
    const result = resolveMcpToolReferences(
      ["mcp:demo/demo_search"],
      configFor({ demo: definition }),
      cacheFor([["demo", { definition, tools: [{ name: "search" }] }]]),
    );

    expect(result).toEqual({ names: ["mcp__demo"], diagnostics: [] });
  });

  it.each(["mcp:demo", "mcp:demo/demo_search", "mcp:demo_search"])("does not resolve %s to a disabled namespace proxy", (ref) => {
    const definition: ServerEntry = { command: "demo" };
    const result = resolveMcpToolReferences(
      [ref],
      configFor({ demo: definition }, { namespaceProxyTools: false }),
      cacheFor([["demo", { definition, tools: [{ name: "search" }] }]]),
    );

    expect(result.names).toEqual([]);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("rejects unformatted proxy-only resource references", () => {
    const definition: ServerEntry = { command: "demo" };
    const result = resolveMcpToolReferences(
      ["mcp:demo/read_guide"],
      configFor({ demo: definition }),
      cacheWithResources([["demo", { definition, tools: [{ name: "search" }], resources: [{ name: "guide", uri: "file://guide" }] }]]),
    );

    expect(result.names).toEqual([]);
    expect(result.diagnostics[0]).toContain("unknown or hidden tool");
  });

  it("accepts formatted proxy resource references", () => {
    const definition: ServerEntry = { command: "demo" };
    const result = resolveMcpToolReferences(
      ["mcp:demo/demo_read_guide"],
      configFor({ demo: definition }),
      cacheWithResources([["demo", { definition, tools: [{ name: "search" }], resources: [{ name: "guide", uri: "file://guide" }] }]]),
    );

    expect(result).toEqual({ names: ["mcp__demo"], diagnostics: [] });
  });

  it("resolves server/tool references that use the full name of a tool cut to 64 characters", () => {
    const resources = [{ name: "home-assistant-best-practices/references/triggers-and-conditions.md", uri: "skill://triggers" }];
    const fullName = "home-assistant_read_home_assistant_best_practices_references_triggers_and_conditions_md";
    const direct: ServerEntry = { command: "ha", directTools: true };
    const proxy: ServerEntry = { command: "ha" };
    const ref = `mcp:home-assistant/${fullName}`;

    expect(resolveMcpToolReferences([ref], configFor({ "home-assistant": direct }), cacheWithResources([["home-assistant", { definition: direct, tools: [], resources }]])).names)
      .toEqual(["home-assistant_read_home_assistant_best_practices_refer_9d32fc37"]);
    expect(resolveMcpToolReferences([ref], configFor({ "home-assistant": proxy }), cacheWithResources([["home-assistant", { definition: proxy, tools: [], resources }]])))
      .toEqual({ names: ["mcp__home_assistant"], diagnostics: [] });
  });

  it("resolves proxy-only resource references when the server has no tools", () => {
    const definition: ServerEntry = { command: "demo" };
    const result = resolveMcpToolReferences(
      ["mcp:demo/demo_read_guide"],
      configFor({ demo: definition }),
      cacheWithResources([["demo", { definition, tools: [], resources: [{ name: "guide", uri: "file://guide" }] }]]),
    );

    expect(result).toEqual({ names: ["mcp__demo"], diagnostics: [] });
  });

  it("rejects unknown proxy-only server/tool references", () => {
    const definition: ServerEntry = { command: "demo" };
    const result = resolveMcpToolReferences(
      ["mcp:demo/missing"],
      configFor({ demo: definition }),
      cacheFor([["demo", { definition, tools: [{ name: "search" }] }]]),
    );

    expect(result.names).toEqual([]);
    expect(result.diagnostics[0]).toContain("unknown or hidden tool");
  });

  it("skips ambiguous namespace proxies with colliding normalized server names", () => {
    const first: ServerEntry = { command: "one" };
    const second: ServerEntry = { command: "two" };
    const config = configFor({ "my-server": first, my_server: second });
    const cache = cacheFor([
      ["my-server", { definition: first, tools: [{ name: "search" }] }],
      ["my_server", { definition: second, tools: [{ name: "search" }] }],
    ]);

    const result = resolveMcpToolReferences(["mcp:my-server", "mcp:my_server"], config, cache);

    expect(result.names).toEqual([]);
    expect(result.diagnostics).toHaveLength(2);
  });

  it("keeps Unicode namespace references distinct from literal encoded-form names", () => {
    const unicode: ServerEntry = { command: "unicode" };
    const encoded: ServerEntry = { command: "encoded" };
    const config = configFor({ "数": unicode, _6570_: encoded });
    const cache = cacheFor([
      ["数", { definition: unicode, tools: [{ name: "search" }] }],
      ["_6570_", { definition: encoded, tools: [{ name: "search" }] }],
    ]);

    const result = resolveMcpToolReferences(["mcp:数", "mcp:_6570_"], config, cache);

    expect(result).toEqual({ names: ["mcp___mcpns__6570_", "mcp___6570_"], diagnostics: [] });
  });

  it("keeps hashed namespace references distinct from ordinary encoded names", () => {
    const a = "a_2e_" + "b".repeat(29) + "_" + "x".repeat(30);
    const b = "a." + "b".repeat(29) + "_" + namespaceProxyName(a).slice(-16);
    const first: ServerEntry = { command: "one" };
    const second: ServerEntry = { command: "two" };
    const config = configFor({ [a]: first, [b]: second });
    const cache = cacheFor([
      [a, { definition: first, tools: [{ name: "search" }] }],
      [b, { definition: second, tools: [{ name: "search" }] }],
    ]);

    const result = resolveMcpToolReferences([`mcp:${a}`, `mcp:${b}`], config, cache);

    expect(result).toEqual({ names: [namespaceProxyName(a), namespaceProxyName(b)], diagnostics: [] });
    expect(result.names[0]).not.toBe(result.names[1]);
  });

  it("skips namespace proxies that collide with direct tool names", () => {
    const proxy: ServerEntry = { command: "proxy" };
    const direct: ServerEntry = { command: "direct", directTools: true, toolPrefix: "none" };
    const config = configFor({ proxy, direct });
    const cache = cacheFor([
      ["proxy", { definition: proxy, tools: [{ name: "search" }] }],
      ["direct", { definition: direct, tools: [{ name: "mcp__proxy" }] }],
    ]);

    const result = resolveMcpToolReferences(["mcp:proxy"], config, cache);

    expect(result.names).toEqual([]);
    expect(result.diagnostics[0]).toContain("no registered tool");
  });

  it("rejects server-qualified direct references that lose duplicate-name ownership", () => {
    const first: ServerEntry = { command: "first", directTools: true, toolPrefix: "none" };
    const second: ServerEntry = { command: "second", directTools: true, toolPrefix: "none" };
    const config = configFor({ first, second });
    const cache = cacheFor([
      ["first", { definition: first, tools: [{ name: "get" }] }],
      ["second", { definition: second, tools: [{ name: "get" }] }],
    ]);

    expect(resolveMcpToolReferences(["mcp:first/get"], config, cache).names).toEqual([]);
    const result = resolveMcpToolReferences(["mcp:second/get"], config, cache);
    expect(result.names).toEqual([]);
    expect(result.diagnostics[0]).toContain("no registered tool");
  });

  it("requires valid cache entries", () => {
    const definition: ServerEntry = { command: "demo", directTools: true };
    const result = resolveMcpToolReferences(
      ["mcp:demo"],
      configFor({ demo: definition }),
      cacheFor([["demo", { definition, configHash: "stale", tools: [{ name: "search" }] }]]),
    );

    expect(result.names).toEqual([]);
    expect(result.diagnostics[0]).toContain("no valid cached metadata");
  });

  it("resolves a whole-server reference to the proxy of a private listing, but not a tool reference", () => {
    const definition: ServerEntry = { command: "demo" };
    const cache = { version: 1, servers: { demo: {
      configHash: computeServerHash(definition), cachedAt: Date.now(), cacheScope: "private" as const, tools: [{ name: "search" }], resources: [],
    } } };

    expect(resolveMcpToolReferences(["mcp:demo"], configFor({ demo: definition }), cache).names).toEqual(["mcp__demo"]);
    expect(resolveMcpToolReferences(["mcp:demo/search"], configFor({ demo: definition }), cache).diagnostics[0]).toContain("no valid cached metadata");
  });

  it("keeps a proxy namespace when MCP_DIRECT_TOOLS selects only one tool", () => {
    const definition: ServerEntry = { command: "demo" };
    const config = configFor({ demo: definition });
    const cache = cacheFor([["demo", { definition, tools: [{ name: "search" }, { name: "fetch" }] }]]);

    expect(resolveMcpToolReferences(["mcp:demo/search"], config, cache, ["demo/search"]).names).toEqual(["demo_search"]);
    expect(resolveMcpToolReferences(["mcp:demo/demo_fetch"], config, cache, ["demo/search"]).names).toEqual(["mcp__demo"]);
  });

  it("keeps a proxy namespace for unselected tools when env override narrows a directTools server", () => {
    const definition: ServerEntry = { command: "demo", directTools: true };
    const config = configFor({ demo: definition });
    const cache = cacheFor([["demo", { definition, tools: [{ name: "search" }, { name: "fetch" }] }]]);

    expect(resolveMcpToolReferences(["mcp:demo/search"], config, cache, ["demo/search"]).names).toEqual(["demo_search"]);
    expect(resolveMcpToolReferences(["mcp:demo/demo_fetch"], config, cache, ["demo/search"]).names).toEqual(["mcp__demo"]);
  });

  it("rejects direct references that collide with builtin tool names", () => {
    const definition: ServerEntry = { command: "demo", directTools: true, toolPrefix: "none" };
    const result = resolveMcpToolReferences(
      ["mcp:demo/bash"],
      configFor({ demo: definition }),
      cacheFor([["demo", { definition, tools: [{ name: "bash" }] }]]),
    );

    expect(result.names).toEqual([]);
    expect(result.diagnostics[0]).toContain("no registered tool");
  });

  it("rejects raw tool names that lost a same-name direct registration collision", () => {
    const definition: ServerEntry = { command: "demo", directTools: true };
    const config = configFor({ demo: definition });
    const cache = cacheFor([["demo", { definition, tools: [{ name: "namespace.tool" }, { name: "namespace_tool" }] }]]);

    expect(resolveMcpToolReferences(["mcp:demo/namespace.tool"], config, cache).names).toEqual([]);
    const result = resolveMcpToolReferences(["mcp:demo/namespace_tool"], config, cache);
    expect(result.names).toEqual([]);
    expect(result.diagnostics[0]).toContain("no registered tool");
  });

  it("passes non-mcp references through and deduplicates names", () => {
    const definition: ServerEntry = { command: "demo" };
    const result = resolveMcpToolReferences(
      ["read", "mcp:demo", "mcp:demo/demo_search", "read"],
      configFor({ demo: definition }),
      cacheFor([["demo", { definition, tools: [{ name: "search" }] }]]),
    );

    expect(result.names).toEqual(["read", "mcp__demo"]);
    expect(result.diagnostics).toEqual([]);
  });

  it("is exported from the package entrypoint", async () => {
    const mod = await import("../index.ts");

    expect(mod.namespaceProxyName("context-mode")).toBe("mcp__context_mode");
    expect(mod.parseMcpReference("mcp:demo/search")).toEqual({ raw: "mcp:demo/search", server: "demo", tool: "search" });
    expect(typeof mod.resolveMcpToolReferences).toBe("function");
  });
});
