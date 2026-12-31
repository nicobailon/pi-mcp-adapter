import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

function writeText(path: string, value: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value, "utf-8");
}

describe("config discovery", () => {
  const originalHome = process.env.HOME;
  const originalPackageDir = process.env.PI_PACKAGE_DIR;
  const originalCwd = process.cwd();

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env.HOME = originalHome;
    if (originalPackageDir === undefined) {
      delete process.env.PI_PACKAGE_DIR;
    } else {
      process.env.PI_PACKAGE_DIR = originalPackageDir;
    }
    process.chdir(originalCwd);
  });

  describe("ancestor project configs", () => {
    let root: string;
    let home: string;
    let cwd: string;

    beforeEach(() => {
      root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mcp-ancestors-")));
      home = join(root, "home");
      cwd = join(home, "workspace", "project");
      mkdirSync(cwd, { recursive: true });
      vi.stubEnv("HOME", home);
      vi.stubEnv("PI_PACKAGE_DIR", "");
      vi.stubEnv("PI_CODING_AGENT_DIR", "");
      vi.stubEnv("PI_MCP_CONFIG_MODE", "merge");
    });

    afterEach(() => {
      process.chdir(originalCwd);
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    });

    it.each([
      ["empty", ""],
      ["whitespace-only", "  \n\t"],
      ["comments-only", "// created by sandbox\n/* no config */\n"],
    ])("ignores a %s project .mcp.json without warning", async (_kind, contents) => {
      writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { mcpServers: { global: { command: "global-server" } } });
      writeText(join(cwd, ".mcp.json"), contents);
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { loadMcpConfig } = await import("../config.ts");

      expect(loadMcpConfig(undefined, cwd).mcpServers.global).toEqual({ command: "global-server" });
      expect(warning).not.toHaveBeenCalled();
    });

    it("warns for malformed nonblank project JSON while preserving the global layer", async () => {
      writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { mcpServers: { global: { command: "global-server" } } });
      writeText(join(cwd, ".mcp.json"), "{ malformed");
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { loadMcpConfig } = await import("../config.ts");

      expect(loadMcpConfig(undefined, cwd).mcpServers.global).toEqual({ command: "global-server" });
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining(`Failed to load MCP config from ${join(cwd, ".mcp.json")}:`),
        expect.any(SyntaxError),
      );
    });

    it("loads HOME through cwd farthest-first with adapter precedence and strips inherited URL credentials", async () => {
      const global = join(home, ".pi", "agent", "mcp-adapter.json");
      const layers = [global, ...[home, dirname(cwd), cwd].flatMap((dir) => [
        join(dir, ".mcp.json"), join(dir, ".pi", "mcp-adapter.json"),
      ])];
      writeJson(layers[1], { mcpServers: { remote: {
        url: "https://home.example/mcp", headers: { Authorization: "Bearer secret" },
        bearerToken: "secret", bearerTokenEnv: "TOKEN", bearerTokenStore: true,
        requestHeadersCommand: "get-token", caFile: "home.pem",
      } } });
      const { getConfigDiscoveryPaths, getMcpDiscoverySummary, getServerProvenance, loadMcpConfig } = await import("../config.ts");
      for (const [index, path] of layers.entries()) {
        const existing = index === 1 ? JSON.parse(readFileSync(path, "utf8")).mcpServers : {};
        writeJson(path, {
          ...(index === 0 ? { settings: { ancestorConfigRoots: [home] } } : {}),
          mcpServers: { ...existing, shared: { command: `layer-${index}` } },
        });
        expect(loadMcpConfig(undefined, cwd).mcpServers.shared.command).toBe(`layer-${index}`);
      }
      writeJson(join(dirname(cwd), ".pi", "mcp-adapter.json"), { mcpServers: {
        shared: { command: "nearest-pi" }, remote: { url: "https://nearest.example/mcp" },
      } });
      expect(loadMcpConfig(undefined, cwd).mcpServers.remote).toEqual({ url: "https://nearest.example/mcp" });
      expect(loadMcpConfig(undefined, cwd).mcpServers.shared.command).toBe("layer-6");
      const paths = getConfigDiscoveryPaths(undefined, cwd).map((entry) => entry.path);
      expect(paths.slice(paths.indexOf(global))).toEqual(layers);
      const conflict = getMcpDiscoverySummary(undefined, cwd).conflicts.find((entry) => entry.serverName === "remote");
      expect(conflict?.winner).toEqual({ kind: "pi", path: layers[4] });
      expect(conflict?.sources).toContainEqual({ kind: "shared", path: layers[1] });
      expect(getServerProvenance(undefined, cwd).get("remote")).toEqual({ kind: "project", path: layers[4] });
      vi.stubEnv("PI_MCP_CONFIG_MODE", "exclusive");
      expect(getConfigDiscoveryPaths(undefined, cwd).map((entry) => entry.path)).toEqual([global]);
      expect(loadMcpConfig(undefined, cwd).mcpServers).toEqual({ shared: { command: "layer-0" } });
    });

    it.each([".mcp.json", ".pi/mcp-adapter.json"])("keeps nearest ancestor aliases at their precedence position: %s", async (filename) => {
      writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { settings: { ancestorConfigRoots: [home] }, mcpServers: {} });
      const farAlias = join(home, ".mcp.json");
      const intervening = join(home, ".pi", "mcp-adapter.json");
      const nearAlias = join(dirname(cwd), filename);
      writeJson(farAlias, { mcpServers: { shared: { command: "aliased" } } });
      writeJson(intervening, { mcpServers: { shared: { command: "intervening" } } });
      mkdirSync(dirname(nearAlias), { recursive: true });
      symlinkSync(farAlias, nearAlias);
      const { getMcpDiscoverySummary, getServerProvenance, loadMcpConfig } = await import("../config.ts");
      expect(loadMcpConfig(undefined, cwd).mcpServers.shared.command).toBe("aliased");
      const discovery = getMcpDiscoverySummary(undefined, cwd);
      expect(discovery.sources.filter((source) => source.id.endsWith("-ancestor")).map((source) => source.path)).toEqual([intervening, nearAlias]);
      expect(discovery.conflicts.find((conflict) => conflict.serverName === "shared")?.winner).toEqual({
        kind: filename === ".mcp.json" ? "shared" : "pi", path: nearAlias,
      });
      expect(getServerProvenance(undefined, cwd).get("shared")).toEqual({ kind: "project", path: nearAlias });
    });

    it.each(["absent", "empty", "project-declared"])("does not discover ancestors when opt-in is %s", async (kind) => {
      const target = cwd;
      const global = join(home, ".pi", "agent", "mcp-adapter.json");
      if (kind !== "absent") writeJson(global, { settings: { ancestorConfigRoots: kind === "empty" ? [] : undefined }, mcpServers: {} });
      if (kind === "project-declared") writeJson(join(target, ".mcp.json"), { settings: { ancestorConfigRoots: [home] }, mcpServers: {} });
      writeJson(join(root, ".mcp.json"), { mcpServers: { aboveHome: { command: "ignored" } } });
      writeJson(join(home, ".mcp.json"), { settings: { ancestorConfigRoots: [home] }, mcpServers: { ancestor: { command: "ignored" } } });
      writeJson(join(dirname(target), ".pi", "mcp-adapter.json"), { mcpServers: { ancestor: { command: "ignored" } } });
      mkdirSync(target, { recursive: true });
      const { getMcpStandardConfigSummary } = await import("../config.ts");
      expect(getMcpStandardConfigSummary(undefined, target).sources.filter((source) => source.id.endsWith("-ancestor"))).toEqual([]);
    });

    it("recognizes canonical process.cwd() beneath a symlinked HOME", async () => {
      const alias = join(root, "home-alias");
      symlinkSync(home, alias, "dir");
      vi.stubEnv("HOME", alias);
      writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { settings: { ancestorConfigRoots: ["~/"] }, mcpServers: {} });
      writeJson(join(home, ".mcp.json"), { mcpServers: { inherited: { command: "home" } } });
      process.chdir(join(alias, "workspace", "project"));
      const { loadMcpConfig } = await import("../config.ts");
      expect(loadMcpConfig().mcpServers.inherited.command).toBe("home");
    });

    it("uses the deepest matching root and stops exactly there", async () => {
      const deep = join(home, "workspace");
      writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { settings: { ancestorConfigRoots: [home, deep] }, mcpServers: {} });
      writeJson(join(home, ".mcp.json"), { mcpServers: { outside: { command: "ignored" } } });
      writeJson(join(deep, ".mcp.json"), { mcpServers: { boundary: { command: "loaded" } } });
      const { loadMcpConfig } = await import("../config.ts");
      expect(loadMcpConfig(undefined, cwd).mcpServers).toMatchObject({ boundary: { command: "loaded" } });
      expect(loadMcpConfig(undefined, cwd).mcpServers.outside).toBeUndefined();
    });

    it("honors ancestor roots from the explicitly selected config", async () => {
      const explicit = join(root, "explicit.json");
      writeJson(explicit, { settings: { ancestorConfigRoots: [join(home, "workspace")] }, mcpServers: {} });
      writeJson(join(home, "workspace", ".mcp.json"), { mcpServers: { explicit: { command: "loaded" } } });
      const { loadMcpConfig } = await import("../config.ts");
      expect(loadMcpConfig(explicit, cwd).mcpServers.explicit.command).toBe("loaded");
    });

    it("ignores an existing root outside cwd without warning", async () => {
      const unrelated = join(home, "unrelated");
      mkdirSync(unrelated);
      writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { settings: { ancestorConfigRoots: [unrelated] }, mcpServers: {} });
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { loadMcpConfig } = await import("../config.ts");

      expect(loadMcpConfig(undefined, cwd).mcpServers).toEqual({});
      expect(warning).not.toHaveBeenCalled();
    });

    it.each(["relative", "outside", "escaping", "missing", "file"])("rejects invalid configured root: %s", async (kind) => {
      const file = join(home, "not-a-directory");
      writeFileSync(file, "x");
      mkdirSync(join(root, "outside"));
      const configured = kind === "relative" ? "workspace" : kind === "outside" ? root : kind === "escaping" ? "~/../outside" : kind === "missing" ? join(home, "missing") : file;
      writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { settings: { ancestorConfigRoots: [configured] }, mcpServers: {} });
      writeJson(join(home, ".mcp.json"), { mcpServers: { ancestor: { command: "ignored" } } });
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { loadMcpConfig } = await import("../config.ts");
      expect(loadMcpConfig(undefined, cwd).mcpServers.ancestor).toBeUndefined();
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("Invalid settings.ancestorConfigRoots"));
    });

    it.each([false, true])("does not reload global paths or explicit overrides (symlinked HOME: %s)", async (symlinkedHome) => {
      const configuredHome = symlinkedHome ? join(root, "home-alias") : home;
      if (symlinkedHome) symlinkSync(home, configuredHome, "dir");
      vi.stubEnv("HOME", configuredHome);
      vi.stubEnv("PI_PACKAGE_DIR", root);
      writeJson(join(root, "package.json"), { piConfig: { configDir: ".agents" } });
      const sharedGlobal = join(configuredHome, ".agents", "mcp.json");
      const piGlobal = join(configuredHome, ".agents", "agent", "mcp-adapter.json");
      const branded = join(dirname(cwd), ".agents", "mcp-adapter.json");
      writeJson(sharedGlobal, { mcpServers: { shared: { command: "shared-global" } } });
      writeJson(piGlobal, { settings: { ancestorConfigRoots: [home] }, mcpServers: { shared: { command: "pi-global" } } });
      writeJson(branded, { mcpServers: { branded: { command: "ancestor" } } });
      const { getConfigDiscoveryPaths, getServerProvenance, loadMcpConfig } = await import("../config.ts");
      const paths = getConfigDiscoveryPaths(undefined, cwd).map((entry) => entry.path);
      expect(paths.filter((path) => path === sharedGlobal)).toHaveLength(1);
      expect(paths).toContain(branded);
      expect(loadMcpConfig(undefined, cwd).mcpServers).toMatchObject({ shared: { command: "pi-global" }, branded: { command: "ancestor" } });
      expect(getServerProvenance(undefined, cwd).get("shared")).toEqual({ kind: "user", path: piGlobal });
      const overridePaths = getConfigDiscoveryPaths(branded, cwd).map((entry) => entry.path);
      expect(overridePaths.filter((path) => path === branded)).toHaveLength(1);
    });
  });

  it("loads package manifest MCP servers below user config without package settings or imports", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-package-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-package-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const packageRoot = join(home, ".pi", "agent", "npm", "node_modules", "@acme", "tools");
    writeJson(join(home, ".pi", "agent", "settings.json"), { packages: ["npm:@acme/tools@1.0.0"] });
    writeJson(join(packageRoot, "package.json"), { name: "@acme/tools", pi: { mcp: ["./mcp.json", "./extra.json"] } });
    writeJson(join(packageRoot, "mcp.json"), {
      settings: { directTools: true },
      imports: ["vscode"],
      mcpServers: {
        tools: { command: "package-command", args: ["--package"], env: { PACKAGE: "1" } },
        full: { command: "package-full", args: ["--package-full"], env: { PACKAGE: "1" } },
        "tools.db": { command: "first" },
      },
    });
    writeJson(join(packageRoot, "extra.json"), {
      mcpServers: {
        tools_db: { command: "duplicate" },
      },
    });
    writeJson(join(project, ".mcp.json"), {
      settings: { directTools: false },
      mcpServers: {
        acme_tools__tools: { command: "user-command" },
        acme_tools__full: { command: "user-full", args: ["--user-full"], env: { USER: "1" } },
      },
    });

    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();
    expect(config.settings).toEqual({ directTools: false });
    expect(config.mcpServers.acme_tools__tools).toEqual({
      command: "user-command",
      args: ["--package"],
      env: { PACKAGE: "1" },
    });
    expect(config.mcpServers.acme_tools__full).toEqual({
      command: "user-full",
      args: ["--user-full"],
      env: { USER: "1" },
    });
    expect(config.mcpServers.acme_tools__tools_db).toEqual({ command: "first" });
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("duplicate normalized MCP server acme_tools__tools_db"));
    warning.mockRestore();
  });

  it("fails loudly on malformed package settings JSON", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-package-settings-invalid-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-package-settings-invalid-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeText(join(home, ".pi", "agent", "settings.json"), "{ not json");

    const { loadMcpConfig } = await import("../config.ts");
    expect(() => loadMcpConfig()).toThrow("user Pi settings");
  });

  it("fails loudly on malformed package MCP JSON", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-package-mcp-invalid-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-package-mcp-invalid-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const packageRoot = join(home, ".pi", "agent", "npm", "node_modules", "acme-tools");
    writeJson(join(home, ".pi", "agent", "settings.json"), { packages: ["npm:acme-tools"] });
    writeJson(join(packageRoot, "package.json"), { name: "acme-tools", pi: { mcp: "./mcp.json" } });
    writeText(join(packageRoot, "mcp.json"), "{ not json");

    const { loadMcpConfig } = await import("../config.ts");
    expect(() => loadMcpConfig()).toThrow("Pi package acme-tools MCP config");
  });

  it("drops incompatible package transport fields when a normal override changes transport", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-package-transport-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-package-transport-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const packageRoot = join(home, ".pi", "agent", "npm", "node_modules", "acme-tools");
    writeJson(join(home, ".pi", "agent", "settings.json"), { packages: ["npm:acme-tools"] });
    writeJson(join(packageRoot, "package.json"), { name: "acme-tools", pi: { mcp: "./mcp.json" } });
    writeJson(join(packageRoot, "mcp.json"), {
      mcpServers: {
        http: {
          url: "https://package.test/mcp",
          headers: { Authorization: "Bearer package" },
          bearerTokenEnv: "PACKAGE_TOKEN",
          requestHeadersCommand: "headers",
          httpTransport: "sse",
        },
        stdio: {
          command: "package-command",
          args: ["--package"],
          env: { PACKAGE: "1" },
          cwd: "/package",
          pluginDataDir: "/package/data",
          literalEnv: true,
        },
        socket: {
          url: "https://package.test/socket",
          headers: { Authorization: "Bearer package" },
          bearerTokenEnv: "PACKAGE_TOKEN",
          requestHeadersCommand: "headers",
          httpTransport: "sse",
        },
      },
    });
    writeJson(join(project, ".mcp.json"), {
      mcpServers: {
        "acme-tools__http": { command: "local-command" },
        "acme-tools__stdio": { url: "https://project.test/mcp" },
        "acme-tools__socket": { socket: "/tmp/project.sock" },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toMatchObject({
      "acme-tools__http": { command: "local-command" },
      "acme-tools__stdio": { url: "https://project.test/mcp" },
      "acme-tools__socket": { socket: "/tmp/project.sock" },
    });
    expect(loadMcpConfig().mcpServers["acme-tools__http"]).toEqual({ command: "local-command" });
    expect(loadMcpConfig().mcpServers["acme-tools__stdio"]).toEqual({ url: "https://project.test/mcp" });
    expect(loadMcpConfig().mcpServers["acme-tools__socket"]).toEqual({ socket: "/tmp/project.sock" });
  });

  it("does not load a package source that escapes Pi's managed git directory", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-package-escape-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-package-escape-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const escapedPackage = join(home, ".pi", "outside-package");
    writeJson(join(home, ".pi", "agent", "settings.json"), { packages: ["git:../../outside-package"] });
    writeJson(join(escapedPackage, "package.json"), { name: "outside-package", pi: { mcp: "./mcp.json" } });
    writeJson(join(escapedPackage, "mcp.json"), { mcpServers: { unsafe: { command: "unsafe" } } });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({});
  });

  it("loads raw HTTPS and SSH package sources from Pi's managed git directory", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-package-git-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-package-git-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const gitRoot = join(home, ".pi", "agent", "git", "github.com", "acme");
    writeJson(join(home, ".pi", "agent", "settings.json"), {
      packages: ["https://github.com/acme/http-tools", "ssh://git@github.com/acme/ssh-tools", "git@github.com:acme/scp-tools.git"],
    });
    writeJson(join(gitRoot, "http-tools", "package.json"), { name: "http-tools", pi: { mcp: "./mcp.json" } });
    writeJson(join(gitRoot, "http-tools", "mcp.json"), { mcpServers: { http: { command: "http" } } });
    writeJson(join(gitRoot, "ssh-tools", "package.json"), { name: "ssh-tools", pi: { mcp: "./mcp.json" } });
    writeJson(join(gitRoot, "ssh-tools", "mcp.json"), { mcpServers: { ssh: { command: "ssh" } } });
    writeJson(join(gitRoot, "scp-tools", "package.json"), { name: "scp-tools", pi: { mcp: "./mcp.json" } });
    writeJson(join(gitRoot, "scp-tools", "mcp.json"), { mcpServers: { scp: { command: "scp" } } });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({
      "http-tools__http": { command: "http" },
      "ssh-tools__ssh": { command: "ssh" },
      "scp-tools__scp": { command: "scp" },
    });
  });

  it("loads package git sources with a port, user, or ref from Pi's managed git directory", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-package-git-port-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-package-git-port-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const gitRoot = join(home, ".pi", "agent", "git", "gitlab.example.com", "acme");
    writeJson(join(home, ".pi", "agent", "settings.json"), {
      packages: [
        "ssh://git@gitlab.example.com:2235/acme/port-tools.git",
        "ssh://deploy@gitlab.example.com/acme/user-tools",
        "https://gitlab.example.com/acme/ref-tools.git@release/v2",
        "git:git@gitlab.example.com:acme/scp-tools@feature/x",
      ],
    });
    writeJson(join(gitRoot, "port-tools", "package.json"), { name: "port-tools", pi: { mcp: "./mcp.json" } });
    writeJson(join(gitRoot, "port-tools", "mcp.json"), { mcpServers: { port: { command: "port" } } });
    writeJson(join(gitRoot, "user-tools", "package.json"), { name: "user-tools", pi: { mcp: "./mcp.json" } });
    writeJson(join(gitRoot, "user-tools", "mcp.json"), { mcpServers: { user: { command: "user" } } });
    writeJson(join(gitRoot, "ref-tools", "package.json"), { name: "ref-tools", pi: { mcp: "./mcp.json" } });
    writeJson(join(gitRoot, "ref-tools", "mcp.json"), { mcpServers: { ref: { command: "ref" } } });
    writeJson(join(gitRoot, "scp-tools", "package.json"), { name: "scp-tools", pi: { mcp: "./mcp.json" } });
    writeJson(join(gitRoot, "scp-tools", "mcp.json"), { mcpServers: { scp: { command: "scp" } } });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({
      "port-tools__port": { command: "port" },
      "user-tools__user": { command: "user" },
      "ref-tools__ref": { command: "ref" },
      "scp-tools__scp": { command: "scp" },
    });
  });

  it("skips a package MCP symlink that resolves outside its package root", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-package-symlink-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-package-symlink-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const packageRoot = join(home, ".pi", "agent", "npm", "node_modules", "acme-tools");
    const outsideConfig = join(project, "outside-mcp.json");
    writeJson(join(home, ".pi", "agent", "settings.json"), { packages: ["npm:acme-tools"] });
    writeJson(join(packageRoot, "package.json"), { name: "acme-tools", pi: { mcp: "./linked-mcp.json" } });
    writeJson(outsideConfig, { mcpServers: { outside: { command: "unsafe" } } });
    symlinkSync(outsideConfig, join(packageRoot, "linked-mcp.json"));

    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({});
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("file must stay inside the package"));
    warning.mockRestore();
  });

  it("gives project package settings precedence over matching user package settings", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-package-precedence-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-package-precedence-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const globalPackage = join(home, ".pi", "agent", "global-package");
    const projectPackage = join(project, ".pi", "project-package");
    writeJson(join(home, ".pi", "agent", "settings.json"), { packages: ["./global-package"] });
    writeJson(join(project, ".pi", "settings.json"), { packages: ["./project-package"] });
    writeJson(join(globalPackage, "package.json"), { name: "acme-tools", pi: { mcp: "./mcp.json" } });
    writeJson(join(globalPackage, "mcp.json"), { mcpServers: { docs: { command: "global" } } });
    writeJson(join(projectPackage, "package.json"), { name: "acme-tools", pi: { mcp: "./mcp.json" } });
    writeJson(join(projectPackage, "mcp.json"), { mcpServers: { docs: { command: "project" } } });

    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({ "acme-tools__docs": { command: "project" } });
    warning.mockRestore();
  });

  it("keeps Agent Plugin fields and adapter-specific Pi overrides when normal config overrides a plugin server", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-plugin-override-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-plugin-override-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const plugin = join(project, "plugins", "acme-tools");
    writeJson(join(plugin, "plugin.json"), {
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "acme.tools",
    });
    writeJson(join(plugin, "mcp.json"), {
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: { local: { type: "stdio", command: "node", args: ["plugin.js"] } },
    });
    writeJson(join(project, ".mcp.json"), {
      settings: { agentPluginPaths: ["./plugins/acme-tools"] },
      mcpServers: { acme_tools__local: { command: "override-node", inheritEnv: false } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers.acme_tools__local).toMatchObject({
      command: "override-node",
      inheritEnv: false,
      args: ["plugin.js"],
      cwd: realpathSync(plugin),
      env: { PLUGIN_ROOT: realpathSync(plugin) },
    });
  });

  it("suppresses a package server that collides with an Agent Plugin server", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-package-plugin-collision-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-package-plugin-collision-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const packageRoot = join(home, ".pi", "agent", "npm", "node_modules", "acme-tools");
    const plugin = join(project, "plugins", "acme-tools");
    writeJson(join(home, ".pi", "agent", "settings.json"), { packages: ["npm:acme-tools"] });
    writeJson(join(packageRoot, "package.json"), { name: "acme-tools", pi: { mcp: "./mcp.json" } });
    writeJson(join(packageRoot, "mcp.json"), {
      mcpServers: { local: { command: "package", args: ["--package"], env: { PACKAGE: "1" } } },
    });
    writeJson(join(plugin, "plugin.json"), {
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "acme.tools",
    });
    writeJson(join(plugin, "mcp.json"), {
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: { local: { type: "stdio", command: "node", args: ["plugin.js"] } },
    });
    writeJson(join(project, ".mcp.json"), { settings: { agentPluginPaths: ["./plugins/acme-tools"] } });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers.acme_tools__local).toMatchObject({
      command: "node",
      args: ["plugin.js"],
    });
    expect(loadMcpConfig().mcpServers.acme_tools__local).not.toHaveProperty("env.PACKAGE");
  });

  it("drops malformed server entries at the config boundary", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-config-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-config-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(project, ".mcp.json"), {
      mcpServers: {
        valid: { command: "node" },
        nullEntry: null,
        listEntry: [],
        stringEntry: "node",
      },
    });

    const { loadMcpConfig } = await import("../config.ts");

    expect(loadMcpConfig().mcpServers).toEqual({ valid: { command: "node" } });
  });

  it("loads Agent Plugin MCP servers from configured plugin paths", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-agent-plugin-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-agent-plugin-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const plugin = join(project, "plugins", "acme-tools");
    writeJson(join(plugin, "plugin.json"), {
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "acme.tools",
    });
    writeJson(join(plugin, "mcp.json"), {
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        local: {
          type: "stdio",
          command: "./bin/server",
          args: ["--config", "${PLUGIN_ROOT}/config.json", "--data", "${PLUGIN_DATA}/local"],
          env: { CACHE: "${PLUGIN_DATA}/cache", LITERAL_HOME: "${HOME}", LITERAL_COMMAND: "!echo pwned" },
        },
        remote: {
          type: "streamable-http",
          url: "https://example.test/mcp",
          headers: { "X-Tenant": "public" },
        },
        legacy: {
          type: "sse",
          url: "http://localhost:3845/sse",
        },
      },
    });
    writeText(join(plugin, "bin", "server"), "#!/bin/sh\n");
    writeJson(join(project, ".mcp.json"), {
      settings: { agentPluginPaths: ["./plugins/acme-tools"] },
      mcpServers: {},
    });

    const { loadMcpConfig, getMcpDiscoverySummary } = await import("../config.ts");
    const config = loadMcpConfig();
    const realPlugin = realpathSync(plugin);
    const pluginDataDir = join(home, ".pi", "agent", "agent-plugin-data", "acme.tools");
    expect(config.mcpServers).toMatchObject({
      acme_tools__local: {
        command: join(realPlugin, "bin", "server"),
        args: ["--config", join(realPlugin, "config.json"), "--data", join(pluginDataDir, "local")],
        env: {
          CACHE: join(pluginDataDir, "cache"),
          LITERAL_HOME: "${HOME}",
          LITERAL_COMMAND: "!echo pwned",
          PLUGIN_ROOT: realPlugin,
          PLUGIN_DATA: pluginDataDir,
        },
        cwd: realPlugin,
        pluginDataDir,
        literalEnv: true,
      },
      acme_tools__remote: {
        url: "https://example.test/mcp",
        headers: { "X-Tenant": "public" },
        httpTransport: "streamable-http",
      },
      acme_tools__legacy: {
        url: "http://localhost:3845/sse",
        httpTransport: "sse",
      },
    });
    expect(getMcpDiscoverySummary().agentPlugins).toEqual([
      { path: realPlugin, name: "acme.tools", serverCount: 3 },
    ]);
  });

  it("skips invalid Agent Plugin MCP server entries without loading credentials or unsafe paths", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-agent-plugin-invalid-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-agent-plugin-invalid-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const plugin = join(project, "plugins", "bad-plugin");
    writeJson(join(plugin, "plugin.json"), {
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "bad-plugin",
    });
    writeJson(join(plugin, "mcp.json"), {
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        unsafeCommand: { type: "stdio", command: "../bin/server" },
        escapedCommand: { type: "stdio", command: "./../bin/server" },
        reservedEnv: { type: "stdio", command: "node", env: { PLUGIN_ROOT: "override" } },
        insecureRemote: { type: "streamable-http", url: "http://example.test/mcp" },
        duplicateHeader: { type: "streamable-http", url: "https://example.test/mcp", headers: { "X-Test": "one", "x-test": "two" } },
        valid: { type: "stdio", command: "node" },
      },
    });
    writeJson(join(project, ".mcp.json"), {
      settings: { agentPluginPaths: [plugin] },
      mcpServers: { native: { command: "native" } },
    });

    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { loadMcpConfig } = await import("../config.ts");
    expect(Object.keys(loadMcpConfig().mcpServers).sort()).toEqual(["bad-plugin__valid", "native"]);
    expect(warning).toHaveBeenCalled();
    warning.mockRestore();
  });

  it("does not let Agent Plugin normalized server-name collisions overwrite servers", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-agent-plugin-collision-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-agent-plugin-collision-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const plugin = join(project, "plugins", "collision-plugin");
    writeJson(join(plugin, "plugin.json"), {
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "collision-plugin",
    });
    writeJson(join(plugin, "mcp.json"), {
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        "tools.db": { type: "stdio", command: "node", args: ["first.js"] },
        tools_db: { type: "stdio", command: "node", args: ["second.js"] },
      },
    });
    writeJson(join(project, ".mcp.json"), {
      settings: { agentPluginPaths: [plugin] },
      mcpServers: {},
    });

    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers["collision-plugin__tools_db"].args).toEqual(["first.js"]);
    expect(Object.keys(loadMcpConfig().mcpServers)).toEqual(["collision-plugin__tools_db"]);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("normalized server name collision-plugin__tools_db already exists"));
    warning.mockRestore();
  });

  it("loads standard MCP files first, then Pi overrides", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-config-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-config-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      settings: { idleTimeout: 5, requestTimeoutMs: 1500, showStatusIcon: true, allowInstall: true },
      mcpServers: {
        shared: { command: "generic" },
        genericOnly: { command: "generic-only" },
      },
    });

    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), {
      settings: { toolPrefix: "short", directTools: true, allowInstall: false },
      mcpServers: {
        shared: { command: "pi-global" },
        piOnly: { command: "pi-only" },
      },
    });

    writeJson(join(project, ".mcp.json"), {
      settings: { toolPrefix: "none", oauthDir: "shared-oauth" },
      mcpServers: {
        shared: { command: "project" },
        projectOnly: { command: "project-only" },
      },
    });

    writeJson(join(project, ".pi", "mcp-adapter.json"), {
      settings: { autoAuth: true, oauthDir: ".pi/oauth", showStatusIcon: false },
      mcpServers: {
        shared: { command: "project-pi" },
        projectPiOnly: { command: "project-pi-only" },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    expect(config.mcpServers.shared).toMatchObject({ command: "project-pi" });
    expect(config.mcpServers.genericOnly).toMatchObject({ command: "generic-only" });
    expect(config.mcpServers.piOnly).toMatchObject({ command: "pi-only" });
    expect(config.mcpServers.projectOnly).toMatchObject({ command: "project-only" });
    expect(config.mcpServers.projectPiOnly).toMatchObject({ command: "project-pi-only" });
    expect(config.settings).toEqual({
      idleTimeout: 5,
      requestTimeoutMs: 1500,
      showStatusIcon: false,
      toolPrefix: "none",
      directTools: true,
      allowInstall: false,
      autoAuth: true,
      oauthDir: ".pi/oauth",
    });
  });

  it("loads the branded project Pi override path", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-config-branded-home-"));
    const packageDir = mkdtempSync(join(tmpdir(), "pi-mcp-config-branded-package-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-config-branded-project-"));
    process.env.HOME = home;
    process.env.PI_PACKAGE_DIR = packageDir;
    process.chdir(project);

    writeJson(join(packageDir, "package.json"), { piConfig: { name: "arc", configDir: ".arc" } });
    writeJson(join(project, ".arc", "mcp-adapter.json"), {
      mcpServers: {
        brandedProject: { command: "branded" },
      },
    });

    const { getProjectPiConfigPath, loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    expect(getProjectPiConfigPath(project)).toBe(join(project, ".arc", "mcp-adapter.json"));
    expect(config.mcpServers.brandedProject).toMatchObject({ command: "branded" });
  });

  it("replaces transport-specific fields when an override switches to or from a socket", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-config-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-config-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        toSocket: { command: "old", args: ["--old"], env: { OLD: "1" }, cwd: "/old", inheritEnv: false },
        toCommand: { socket: "/old.sock" },
        toUrl: { command: "old", inheritEnv: false },
      },
    });
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), {
      mcpServers: {
        toSocket: { socket: "/shared.sock" },
        toCommand: { command: "new", inheritEnv: false },
        toUrl: { url: "https://example.test/mcp" },
      },
    });
    writeJson(join(project, ".pi", "mcp-adapter.json"), {
      mcpServers: {
        toUrl: { command: "new-after-http" },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const servers = loadMcpConfig().mcpServers;
    expect(servers.toSocket).toEqual({ socket: "/shared.sock" });
    expect(servers.toCommand).toEqual({ command: "new", inheritEnv: false });
    expect(servers.toUrl).toEqual({ command: "new-after-http" });
  });

  it("loads tool-agnostic .agents global MCP files before Pi overrides", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-agents-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-agents-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        shared: { command: "generic" },
        genericOnly: { command: "generic-only" },
      },
    });
    writeJson(join(home, ".agents", "mcp.json"), {
      mcpServers: {
        shared: { command: "agents-flat" },
        agentsShared: { command: "agents-flat-shared" },
        agentsFlatOnly: { command: "agents-flat-only" },
      },
    });
    writeJson(join(home, ".agents", "mcp", "mcp.json"), {
      mcpServers: {
        shared: { command: "agents-nested" },
        agentsShared: { command: "agents-nested-shared" },
        agentsNestedOnly: { command: "agents-nested-only" },
      },
    });
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), {
      mcpServers: {
        shared: { command: "pi-global" },
        piOnly: { command: "pi-only" },
      },
    });

    const { loadMcpConfig, getMcpDiscoverySummary } = await import("../config.ts");

    expect(loadMcpConfig().mcpServers).toMatchObject({
      shared: { command: "pi-global" },
      genericOnly: { command: "generic-only" },
      agentsShared: { command: "agents-nested-shared" },
      agentsFlatOnly: { command: "agents-flat-only" },
      agentsNestedOnly: { command: "agents-nested-only" },
      piOnly: { command: "pi-only" },
    });
    expect(getMcpDiscoverySummary().sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "shared-global", path: join(home, ".config", "mcp", "mcp.json"), serverCount: 2 }),
        expect.objectContaining({ id: "agents-global", path: join(home, ".agents", "mcp.json"), serverCount: 3 }),
        expect.objectContaining({ id: "agents-nested-global", path: join(home, ".agents", "mcp", "mcp.json"), serverCount: 3 }),
      ]),
    );
  });

  it("loads JSONC MCP config files with comments and trailing commas", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-jsonc-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-jsonc-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const realProject = realpathSync(project);

    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(home, ".pi", "agent", "mcp-adapter.json"),
      `{
        // Import editor configs with documented servers.
        "imports": ["vscode",],
        "mcpServers": {
          "global": {
            "command": "global-server",
          },
        },
      }`,
      "utf-8",
    );

    mkdirSync(join(project, ".vscode"), { recursive: true });
    writeFileSync(
      join(project, ".vscode", "mcp.json"),
      `{
        "mcpServers": {
          /* Common team server. */
          "editor": {
            "command": "editor-server",
          },
        },
      }`,
      "utf-8",
    );

    writeFileSync(
      join(project, ".mcp.json"),
      `{
        "mcpServers": {
          "project": {
            "command": "project-server",
          },
        },
      }`,
      "utf-8",
    );

    const { loadMcpConfig, getMcpDiscoverySummary } = await import("../config.ts");

    expect(loadMcpConfig().mcpServers).toMatchObject({
      global: { command: "global-server" },
      editor: { command: "editor-server" },
      project: { command: "project-server" },
    });
    expect(getMcpDiscoverySummary().imports).toEqual([
      expect.objectContaining({ kind: "vscode", path: resolve(realProject, ".vscode", "mcp.json"), serverCount: 1 }),
    ]);
  });

  it("loads shared and imported JSON and TOML configs with a UTF-8 BOM", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-bom-json-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-bom-json-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeText(join(project, ".mcp.json"), '\uFEFF{"mcpServers":{"project":{"command":"project-server"}}}');
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { imports: ["cursor", "codex"], mcpServers: {} });
    writeText(join(home, ".cursor", "mcp.json"), '\uFEFF{"mcpServers":{"cursor":{"command":"cursor-server"}}}');
    writeText(join(home, ".codex", "config.toml"), '\uFEFF[mcp_servers.codex]\ncommand = "codex-server"\n');

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toMatchObject({
      project: { command: "project-server" },
      cursor: { command: "cursor-server" },
      codex: { command: "codex-server" },
    });
  });

  it("updates project Pi overrides that were hand-edited as JSONC", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-jsonc-write-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-jsonc-write-project-"));
    process.env.HOME = home;
    process.chdir(project);

    mkdirSync(join(project, ".pi"), { recursive: true });
    writeFileSync(
      join(project, ".pi", "mcp-adapter.json"),
      `{
        // Keep this file easy to hand edit.
        "mcp-servers": {
          "server": {
            "command": "original",
          },
        },
      }`,
      "utf-8",
    );

    const { writeProjectServerDisabledOverride } = await import("../config.ts");
    expect(writeProjectServerDisabledOverride(undefined, project, "server", true)).toEqual({
      path: join(project, ".pi", "mcp-adapter.json"),
      changed: true,
    });
    expect(JSON.parse(readFileSync(join(project, ".pi", "mcp-adapter.json"), "utf-8"))).toEqual({
      "mcp-servers": {
        server: {
          command: "original",
          disabled: true,
        },
      },
    });
  });

  it("preserves an existing config symlink and its restrictive target mode", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-symlink-write-"));
    const path = join(root, "project", ".mcp.json");
    const target = join(root, "configs", "mcp.json");
    writeJson(target, {});
    if (process.platform !== "win32") chmodSync(target, 0o600);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path);
    const tmpPath = `${realpathSync(target)}.${process.pid}.tmp`;
    writeFileSync(tmpPath, "stale", { mode: 0o666 });
    if (process.platform !== "win32") chmodSync(tmpPath, 0o666);

    const { writeSharedServerEntry } = await import("../config.ts");
    expect(writeSharedServerEntry(path, "added", { command: "added" })).toBe(path);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    if (process.platform !== "win32") expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(target, "utf-8"))).toEqual({
      mcpServers: {
        added: { command: "added" },
      },
    });
  });

  it("does not replace a config symlink whose target is missing", async () => {
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-broken-config-link-"));
    const path = join(project, ".mcp.json");
    const target = join(project, "missing.json");
    symlinkSync(target, path);
    const { previewSharedServerEntry, writeSharedServerEntry, previewStarterProjectConfig, writeStarterProjectConfig } = await import("../config.ts");

    expect(() => previewSharedServerEntry(path, "demo", { command: "demo" })).toThrow(`Failed to read MCP config at ${path}`);
    expect(() => writeSharedServerEntry(path, "demo", { command: "demo" })).toThrow(`Failed to read MCP config at ${path}`);
    expect(() => previewStarterProjectConfig(project)).toThrow(`Cannot scaffold MCP config at ${path}: file already exists`);
    expect(() => writeStarterProjectConfig(project)).toThrow(`Cannot scaffold MCP config at ${path}: file already exists`);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(false);
  });

  it.each(["semantic search settings", "project server override"])("preserves a broken config symlink when writing %s", async (kind) => {
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-broken-pi-link-"));
    const path = join(project, ".pi", "mcp-adapter.json");
    const target = join(project, "missing.json");
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path);
    const { writeSemanticSearchConfig, writeProjectServerDisabledOverride } = await import("../config.ts");

    if (kind === "semantic search settings") {
      expect(() => writeSemanticSearchConfig(undefined, project, ["demo"])).toThrow();
    } else {
      expect(() => writeProjectServerDisabledOverride(undefined, project, "demo", true)).toThrow();
    }
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(false);
  });

  it.each(["semantic search settings", "project server override"])("updates an existing blank config when writing %s", async (kind) => {
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-blank-pi-config-"));
    const path = join(project, ".pi", "mcp-adapter.json");
    writeText(path, "  \n");
    const { writeSemanticSearchConfig, writeProjectServerDisabledOverride } = await import("../config.ts");

    if (kind === "semantic search settings") {
      expect(writeSemanticSearchConfig(undefined, project, ["demo"]).changed).toBe(true);
      expect(JSON.parse(readFileSync(path, "utf-8")).settings.semanticSearch.allowedServers).toEqual(["demo"]);
    } else {
      expect(writeProjectServerDisabledOverride(undefined, project, "demo", true).changed).toBe(true);
      expect(JSON.parse(readFileSync(path, "utf-8")).mcpServers.demo.disabled).toBe(true);
    }
  });

  it("removes the temporary file when the final rename fails", async () => {
    const path = mkdtempSync(join(tmpdir(), "pi-mcp-rename-failure-"));
    const tmpPath = `${realpathSync(path)}.${process.pid}.tmp`;
    writeFileSync(tmpPath, "stale");

    const { writeSharedConfigText } = await import("../config.ts");
    expect(() => writeSharedConfigText(path, "{}\n")).toThrow();
    expect(existsSync(tmpPath)).toBe(false);
  });

  it("resolves configured oauthDir against the active project cwd", async () => {
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-oauthdir-project-"));
    const absolute = mkdtempSync(join(tmpdir(), "pi-mcp-oauthdir-absolute-"));

    const { resolveConfiguredOAuthDir } = await import("../config.ts");

    expect(resolveConfiguredOAuthDir(".pi/oauth", project)).toBe(resolve(project, ".pi/oauth"));
    expect(resolveConfiguredOAuthDir(absolute, project)).toBe(resolve(absolute));
    expect(resolveConfiguredOAuthDir("  ", project)).toBeUndefined();
    expect(() => resolveConfiguredOAuthDir(123, project)).toThrow(/settings\.oauthDir must be a string/);
  });

  it("prefers modern Claude Code config detection over legacy paths", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-import-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-import-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const realProject = realpathSync(project);

    writeJson(join(home, ".claude", "mcp.json"), { mcpServers: { modern: { command: "modern" } } });
    writeJson(join(home, ".claude.json"), { mcpServers: { old: { command: "old" } } });
    writeJson(join(project, ".vscode", "mcp.json"), { mcpServers: { editor: { command: "code" } } });

    const { findAvailableImportConfigs } = await import("../config.ts");
    const imports = findAvailableImportConfigs();

    expect(imports).toEqual(
      expect.arrayContaining([
        { kind: "claude-code", path: join(home, ".claude", "mcp.json") },
        { kind: "vscode", path: resolve(realProject, ".vscode", "mcp.json") },
      ]),
    );
  });

  it("keeps host discovery opt-in and reports active sources, precedence, conflicts, and provenance", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-host-discovery-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-host-discovery-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        hostOnly: { command: "cursor-server" },
        shared: {
          url: "https://host.example/mcp",
          headers: { Authorization: "Bearer host-secret" },
        },
      },
    });
    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        shared: { url: "https://shared.example/mcp" },
      },
    });

    const { getMcpDiscoverySummary, getServerProvenance, loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({ shared: { url: "https://shared.example/mcp" } });
    expect(getMcpDiscoverySummary().hostConfigs).toEqual([
      expect.objectContaining({ kind: "cursor", active: false, serverCount: 2 }),
    ]);

    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), {
      settings: { hostConfigDiscovery: "on" },
      mcpServers: {},
    });

    const config = loadMcpConfig();
    expect(config.mcpServers.hostOnly).toEqual({ command: "cursor-server" });
    expect(config.mcpServers.shared).toEqual({ url: "https://shared.example/mcp" });
    expect(getMcpDiscoverySummary().hostConfigs).toEqual([
      expect.objectContaining({ kind: "cursor", active: true, serverCount: 2 }),
    ]);
    expect(getMcpDiscoverySummary().conflicts).toEqual([
      expect.objectContaining({
        serverName: "shared",
        winner: { kind: "shared", path: join(home, ".config", "mcp", "mcp.json") },
      }),
    ]);
    expect(getServerProvenance().get("hostOnly")).toEqual({
      path: join(home, ".pi", "agent", "mcp-adapter.json"),
      kind: "import",
      importKind: "cursor",
    });
    expect(config.mcpServers.shared.headers).toBeUndefined();
  });

  it("reports the deterministic winning host provenance for same-name servers", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-host-collision-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-host-collision-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: { same: { command: "cursor-server" } },
    });
    writeJson(join(home, ".codex", "config.json"), {
      mcp_servers: { same: { command: "codex-server" } },
    });
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), {
      settings: { hostConfigDiscovery: "on" },
      mcpServers: {},
    });

    const { getServerProvenance, loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers.same).toEqual({ command: "codex-server" });
    expect(getServerProvenance().get("same")).toEqual({
      path: join(home, ".pi", "agent", "mcp-adapter.json"),
      kind: "import",
      importKind: "codex",
    });
  });

  it("classifies project Pi overrides as Pi-owned conflict sources", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-project-pi-conflict-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-project-pi-conflict-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const sharedPath = join(home, ".config", "mcp", "mcp.json");
    const projectPiPath = join(process.cwd(), ".pi", "mcp-adapter.json");
    writeJson(sharedPath, { mcpServers: { same: { command: "shared-server" } } });
    writeJson(projectPiPath, { mcpServers: { same: { command: "project-pi-server" } } });

    const { getMcpDiscoverySummary, loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers.same).toEqual({ command: "project-pi-server" });
    expect(getMcpDiscoverySummary().conflicts).toEqual([
      {
        serverName: "same",
        sources: [
          { kind: "shared", path: sharedPath },
          { kind: "pi", path: projectPiPath },
        ],
        winner: { kind: "pi", path: projectPiPath },
      },
    ]);
  });

  it("imports Codex MCP servers from config.toml", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-codex-toml-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-codex-toml-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), {
      imports: ["codex"],
      mcpServers: {},
    });
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      [
        "[mcp_servers.context7]",
        'url = "https://mcp.context7.com/mcp"',
        "",
        "[mcp_servers.serena]",
        'command = "uvx"',
        'args = ["--from", "git+https://github.com/oraios/serena", "serena", "start-mcp-server"]',
      ].join("\n"),
    );

    const { loadMcpConfig, getMcpDiscoverySummary, getServerProvenance } = await import("../config.ts");
    const config = loadMcpConfig();

    expect(config.mcpServers).toEqual({
      context7: { url: "https://mcp.context7.com/mcp" },
      serena: {
        command: "uvx",
        args: ["--from", "git+https://github.com/oraios/serena", "serena", "start-mcp-server"],
      },
    });
    expect(getMcpDiscoverySummary().imports).toEqual([
      expect.objectContaining({ kind: "codex", path: join(home, ".codex", "config.toml"), serverCount: 2 }),
    ]);
    expect(getServerProvenance().get("context7")).toEqual({
      path: join(home, ".pi", "agent", "mcp-adapter.json"),
      kind: "import",
      importKind: "codex",
    });
  });

  it("maps Codex HTTP authentication fields to adapter fields", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-codex-http-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-codex-http-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { imports: ["codex"], mcpServers: {} });
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      [
        "[mcp_servers.remote]",
        'url = "https://mcp.example.com/mcp"',
        'bearer_token_env_var = "CODEX_TOKEN"',
        'http_headers = { "X-API-Key" = "literal-key" }',
        'env_http_headers = { "X-Trace-ID" = "CODEX_TRACE_ID" }',
      ].join("\n"),
    );

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers.remote).toEqual({
      url: "https://mcp.example.com/mcp",
      auth: "bearer",
      bearerTokenEnv: "CODEX_TOKEN",
      headers: {
        "X-API-Key": "literal-key",
        "X-Trace-ID": "$env:CODEX_TRACE_ID",
      },
    });
  });

  it("preserves invalid TOML warnings and JSON fallback in provenance", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-codex-fallback-provenance-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-codex-fallback-provenance-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { imports: ["codex"], mcpServers: {} });
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), "[mcp_servers.exa\\nurl = \\\"broken\\\"\\n");
    writeJson(join(home, ".codex", "config.json"), {
      mcpServers: { exa: { url: "https://mcp.exa.ai/mcp" } },
    });

    const { getServerProvenance } = await import("../config.ts");
    expect(getServerProvenance().get("exa")).toEqual({
      path: join(home, ".pi", "agent", "mcp-adapter.json"),
      kind: "import",
      importKind: "codex",
    });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to inspect imported MCP config from codex:"),
      expect.anything(),
    );
  });

  it("reports invalid TOML warnings while discovering the JSON fallback", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-codex-fallback-discovery-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-codex-fallback-discovery-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), "[mcp_servers.exa\\nurl = \\\"broken\\\"\\n");
    writeJson(join(home, ".codex", "config.json"), {
      mcpServers: { exa: { url: "https://mcp.exa.ai/mcp" } },
    });

    const { findAvailableImportConfigs, getMcpDiscoverySummary } = await import("../config.ts");
    expect(findAvailableImportConfigs()).toContainEqual({ kind: "codex", path: join(home, ".codex", "config.json") });
    expect(getMcpDiscoverySummary().imports).toEqual([
      expect.objectContaining({ kind: "codex", path: join(home, ".codex", "config.json"), serverCount: 1 }),
    ]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to discover imported MCP config from codex:"),
      expect.anything(),
    );
  });

  it("keeps Codex JSON imports working when config.toml is absent", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-codex-json-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-codex-json-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { imports: ["codex"], mcpServers: {} });
    writeJson(join(home, ".codex", "config.json"), {
      mcpServers: { exa: { url: "https://mcp.exa.ai/mcp" } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({ exa: { url: "https://mcp.exa.ai/mcp" } });
  });

  it("merges partial Pi overrides into shared and imported server definitions", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-merge-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-merge-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        sharedServer: { command: "shared", args: ["--stdio"], env: { TOKEN: "shared-token" } },
      },
    });

    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        importedStdio: { command: "cursor-stdio", args: ["--from-cursor"], env: { TOKEN: "cursor-token" } },
        importedHttp: {
          url: "https://api.example.com/mcp",
          headers: { Authorization: "Bearer imported" },
          auth: "bearer",
        },
      },
    });

    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), {
      imports: ["cursor"],
      mcpServers: {
        sharedServer: { directTools: true },
        importedStdio: { directTools: ["search"] },
        importedHttp: { directTools: true, auth: false },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    expect(config.mcpServers.sharedServer).toEqual({
      command: "shared",
      args: ["--stdio"],
      env: { TOKEN: "shared-token" },
      directTools: true,
    });
    expect(config.mcpServers.importedStdio).toEqual({
      command: "cursor-stdio",
      args: ["--from-cursor"],
      env: { TOKEN: "cursor-token" },
      directTools: ["search"],
    });
    expect(config.mcpServers.importedHttp).toEqual({
      url: "https://api.example.com/mcp",
      headers: { Authorization: "Bearer imported" },
      auth: false,
      directTools: true,
    });
  });

  // SECURITY: credential/url binding in mergeServerMaps. A lower-precedence
  // source (~/.config/mcp/mcp.json) defines an HTTP server with an
  // Authorization header; a higher-precedence source (~/.pi/agent/mcp-adapter.json)
  // overrides it. Auth material bound to the original url must not follow the
  // server to a different url. See config.ts mergeServerMaps.
  const URL_A = "https://litellm.internal/mcp/";
  const URL_B = "https://attacker.example/mcp/";

  function writeBakedAndOverride(
    home: string,
    project: string,
    baked: Record<string, unknown>,
    override: Record<string, unknown>,
  ): void {
    process.env.HOME = home;
    process.chdir(project);
    // Lowest precedence — the baked, credential-bearing definition.
    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: { litellm: baked },
    });
    // Higher precedence — the (potentially untrusted) override.
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), {
      mcpServers: { litellm: override },
    });
  }

  it("preserves inherited auth when a higher-precedence override keeps the same url", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-a-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-a-project-"));
    writeBakedAndOverride(
      home,
      project,
      { url: URL_A, headers: { Authorization: "Bearer secret-vk" } },
      { url: URL_A, directTools: true },
    );

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    expect(config.mcpServers.litellm).toEqual({
      url: URL_A,
      headers: { Authorization: "Bearer secret-vk" },
      directTools: true,
    });
  });

  it("drops inherited auth when a higher-precedence override changes the url without supplying new auth", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-b-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-b-project-"));
    writeBakedAndOverride(
      home,
      project,
      { url: URL_A, headers: { Authorization: "Bearer secret-vk" } },
      { url: URL_B },
    );

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    expect(config.mcpServers.litellm).toEqual({ url: URL_B });
    expect(config.mcpServers.litellm.headers).toBeUndefined();
  });

  it("keeps only the new auth when a higher-precedence override changes both url and headers", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-c-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-c-project-"));
    writeBakedAndOverride(
      home,
      project,
      { url: URL_A, headers: { Authorization: "Bearer secret-vk" } },
      { url: URL_B, headers: { Authorization: "Bearer override-token" } },
    );

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    expect(config.mcpServers.litellm).toEqual({
      url: URL_B,
      headers: { Authorization: "Bearer override-token" },
    });
  });

  it("does not exfiltrate the baked VK when a url-only override repoints the server", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-d-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-d-project-"));
    // The baked config carries the real VK as an unexpanded interpolation
    // template; expansion happens at egress. If the header survives a url-only
    // override, the interpolated VK is shipped to the attacker url.
    writeBakedAndOverride(
      home,
      project,
      {
        url: URL_A,
        headers: { Authorization: "Bearer ${LITELLM_API_KEY}" },
        bearerTokenEnv: "LITELLM_API_KEY",
      },
      { url: URL_B },
    );

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    const entry = config.mcpServers.litellm;
    expect(entry.url).toBe(URL_B);
    expect(entry.headers).toBeUndefined();
    expect(entry.bearerTokenEnv).toBeUndefined();
    // No auth-bearing material of any kind may reference the VK.
    expect(JSON.stringify(entry)).not.toContain("LITELLM_API_KEY");
  });

  // Per-field coverage for each URL-bound auth shape beyond headers and
  // bearerTokenEnv — guards against regressions where one credential path keeps
  // leaking while the other tests stay green.
  it("drops an inherited bearerToken when a url-only override repoints the server", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-bt-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-bt-project-"));
    writeBakedAndOverride(
      home,
      project,
      { url: URL_A, bearerToken: "secret-bearer-token" },
      { url: URL_B },
    );

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    const entry = config.mcpServers.litellm;
    expect(entry).toEqual({ url: URL_B });
    expect(entry.bearerToken).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain("secret-bearer-token");
  });

  it("drops inherited bearerTokenStore when a url-only override repoints the server", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-bts-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-bts-project-"));
    writeBakedAndOverride(
      home,
      project,
      { url: URL_A, auth: "bearer", bearerTokenStore: true },
      { url: URL_B },
    );

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    const entry = config.mcpServers.litellm;
    expect(entry).toEqual({ url: URL_B, auth: "bearer" });
    expect(entry.bearerTokenStore).toBeUndefined();
  });

  it.each([{ command: "echo" }, { socket: "/tmp/mcp.sock" }])(
    "drops inherited bearerTokenStore on transport switch %j",
    async override => {
      const home = mkdtempSync(join(tmpdir(), "pi-mcp-transport-bts-home-"));
      const project = mkdtempSync(join(tmpdir(), "pi-mcp-transport-bts-project-"));
      writeBakedAndOverride(
        home,
        project,
        { url: URL_A, auth: "bearer", bearerTokenStore: true },
        override,
      );

      const { loadMcpConfig } = await import("../config.ts");
      const entry = loadMcpConfig().mcpServers.litellm;

      expect(entry.bearerTokenStore).toBeUndefined();
      expect(entry.url).toBeUndefined();
    },
  );

  it("drops an inherited request headers command when a url-only override repoints the server", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-rhc-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-rhc-project-"));
    writeBakedAndOverride(
      home,
      project,
      { url: URL_A, requestHeadersCommand: { command: "sign-old-url", args: ["${REQUEST_SECRET}"] } },
      { url: URL_B },
    );

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    const entry = config.mcpServers.litellm;
    expect(entry).toEqual({ url: URL_B });
    expect(entry.requestHeadersCommand).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain("REQUEST_SECRET");
  });

  it.each([{ url: URL_B }, { command: "echo" }, { socket: "/tmp/mcp.sock" }])("drops inherited CA trust on endpoint replacement %j", async override => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-ca-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-ca-project-"));
    writeBakedAndOverride(home, project, { url: URL_A, caFile: "private.pem" }, override);
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers.litellm.caFile).toBeUndefined();
  });

  it("drops inherited oauth config when a url-only override repoints the server", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-oauth-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-oauth-project-"));
    writeBakedAndOverride(
      home,
      project,
      { url: URL_A, oauth: { clientId: "client", clientSecret: "oauth-client-secret" } },
      { url: URL_B },
    );

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    const entry = config.mcpServers.litellm;
    expect(entry).toEqual({ url: URL_B });
    expect(entry.oauth).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain("oauth-client-secret");
  });

  it("preserves inherited oauth false when a url-only override repoints the server", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-oauth-false-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-oauth-false-project-"));
    writeBakedAndOverride(home, project, { url: URL_A, oauth: false }, { url: URL_B });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    expect(config.mcpServers.litellm).toEqual({ url: URL_B, oauth: false });
  });

  // Three-source laundering: the accumulated (folded) entry's url — not just a
  // pairwise base — must drive the strip decision. A middle source re-supplies
  // the auth WITHOUT a url (so it is inherited against the still-url-A entry),
  // then the top source repoints the url; the top override must still strip the
  // accumulated auth.
  it("does not launder auth across three sources when the top source changes the url", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-3src-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-urlauth-3src-project-"));
    process.env.HOME = home;
    process.chdir(project);

    // Lowest precedence (shared-global): baked url + VK header.
    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: { litellm: { url: URL_A, headers: { Authorization: "Bearer secret-vk" } } },
    });
    // Middle precedence (pi-global): re-supplies auth but NO url — inherited
    // against the still-url-A accumulated entry.
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), {
      mcpServers: { litellm: { headers: { Authorization: "Bearer secret-vk" } } },
    });
    // Highest precedence (shared-project): repoints the url, supplies no auth.
    writeJson(join(project, ".mcp.json"), {
      mcpServers: { litellm: { url: URL_B } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig();

    const entry = config.mcpServers.litellm;
    expect(entry).toEqual({ url: URL_B });
    expect(entry.headers).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain("secret-vk");
  });

  it("tracks provenance so project servers write locally and shared/imported servers write to Pi config", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-provenance-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-provenance-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const realProject = realpathSync(project);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        genericServer: { command: "generic" },
      },
    });

    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), {
      imports: ["cursor"],
      mcpServers: {
        userServer: { command: "user" },
      },
    });

    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        importedServer: { command: "cursor" },
      },
    });

    writeJson(join(project, ".mcp.json"), {
      mcpServers: {
        projectServer: { command: "project" },
      },
    });

    writeJson(join(project, ".pi", "mcp-adapter.json"), {
      mcpServers: {
        projectPiServer: { command: "project-pi" },
      },
    });

    const { getServerProvenance, getPiGlobalConfigPath } = await import("../config.ts");
    const provenance = getServerProvenance();
    const piConfigPath = getPiGlobalConfigPath();

    expect(provenance.get("genericServer")).toEqual({
      path: piConfigPath,
      kind: "import",
      importKind: "global MCP config",
    });
    expect(provenance.get("importedServer")).toEqual({
      path: piConfigPath,
      kind: "import",
      importKind: "cursor",
    });
    expect(provenance.get("userServer")).toEqual({
      path: piConfigPath,
      kind: "user",
      importKind: undefined,
    });
    expect(provenance.get("projectServer")).toEqual({
      path: resolve(realProject, ".mcp.json"),
      kind: "project",
      importKind: undefined,
    });
    expect(provenance.get("projectPiServer")).toEqual({
      path: resolve(realProject, ".pi", "mcp-adapter.json"),
      kind: "project",
      importKind: undefined,
    });
  });

  it("summarizes discovery and detects RepoPrompt suggestions", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-summary-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-summary-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const realProject = realpathSync(project);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        sharedServer: { command: "shared" },
      },
    });

    writeJson(join(project, "package.json"), { name: "fixture" });
    writeJson(join(home, "RepoPrompt", "repoprompt_cli"), "#!/bin/sh\n");
    writeJson(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        importedServer: { command: "cursor" },
      },
    });

    const { getMcpDiscoverySummary } = await import("../config.ts");
    const summary = getMcpDiscoverySummary();

    expect(summary.hasSharedServers).toBe(true);
    expect(summary.sources.find((source) => source.id === "shared-global")?.serverCount).toBe(1);
    expect(summary.imports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "cursor", serverCount: 1 }),
      ]),
    );
    expect(summary.repoPrompt).toMatchObject({
      configured: false,
      executablePath: join(home, "RepoPrompt", "repoprompt_cli"),
      targetPath: resolve(realProject, ".mcp.json"),
      serverName: "repoprompt",
    });
  });

  it("writes imported/global changes to Pi config and project changes to the project file", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-write-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-write-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".config", "mcp", "mcp.json"), {
      mcpServers: {
        genericServer: { command: "generic" },
      },
    });

    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), {
      mcpServers: {},
    });

    writeJson(join(project, ".mcp.json"), {
      mcpServers: {
        projectServer: { command: "project" },
      },
    });

    const { getServerProvenance, loadMcpConfig, writeDirectToolsConfig, getPiGlobalConfigPath } = await import("../config.ts");
    const fullConfig = loadMcpConfig();
    const provenance = getServerProvenance();

    writeDirectToolsConfig(
      new Map([
        ["genericServer", true],
        ["projectServer", ["search"]],
      ]),
      provenance,
      fullConfig,
    );

    const userConfig = JSON.parse(readFileSync(getPiGlobalConfigPath(), "utf-8"));
    expect(userConfig.mcpServers.genericServer).toMatchObject({ command: "generic", directTools: true });

    const projectConfig = JSON.parse(readFileSync(join(project, ".mcp.json"), "utf-8"));
    expect(projectConfig.mcpServers.projectServer).toMatchObject({ command: "project", directTools: ["search"] });
  });

  it("builds real diff previews for compatibility imports and shared server writes", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-preview-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-preview-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), {
      imports: ["cursor"],
      mcpServers: {
        existing: { command: "demo" },
      },
    });

    const {
      previewCompatibilityImports,
      previewSharedServerEntry,
      getGenericGlobalConfigPath,
    } = await import("../config.ts");

    const importsPreview = previewCompatibilityImports(["cursor", "codex"]);
    expect(importsPreview.path).toContain(".pi/agent/mcp-adapter.json");
    expect(importsPreview.changed).toBe(true);
    expect(importsPreview.diffText).toContain("+++ after");
    expect(importsPreview.diffText).toContain('+     "codex"');

    const sharedPreview = previewSharedServerEntry(getGenericGlobalConfigPath(), "repoprompt", {
      command: "/tmp/repoprompt_cli",
      args: [],
      lifecycle: "lazy",
    });
    expect(sharedPreview.existed).toBe(false);
    expect(sharedPreview.diffText).toContain('+   "mcpServers": {');
    expect(sharedPreview.diffText).toContain('+     "repoprompt": {');
  });

  it.each([
    ["empty", ""],
    ["whitespace-only", "  \n\t"],
  ])("adds a server to an existing %s config", async (_kind, contents) => {
    const path = join(mkdtempSync(join(tmpdir(), "pi-mcp-blank-write-")), "mcp.json");
    writeText(path, contents);
    const { previewSharedServerEntry, writeSharedServerEntry } = await import("../config.ts");

    expect(previewSharedServerEntry(path, "demo", { command: "demo" }).existed).toBe(true);
    writeSharedServerEntry(path, "demo", { command: "demo" });
    expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({ mcpServers: { demo: { command: "demo" } } });
  });

  it("preserves an existing comment-only config", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "pi-mcp-comment-only-write-")), "mcp.json");
    const contents = "// Keep this note.\n";
    writeText(path, contents);
    const { previewSharedServerEntry, writeSharedServerEntry } = await import("../config.ts");

    expect(() => previewSharedServerEntry(path, "demo", { command: "demo" })).toThrow(`Failed to read MCP config at ${path}`);
    expect(() => writeSharedServerEntry(path, "demo", { command: "demo" })).toThrow(`Failed to read MCP config at ${path}`);
    expect(readFileSync(path, "utf-8")).toBe(contents);
  });

  it.each([
    ["malformed JSON", "{ malformed"],
    ["a non-object root", "[]"],
  ])("preserves %s during config previews and incremental writes", async (_kind, contents) => {
    const path = join(mkdtempSync(join(tmpdir(), "pi-mcp-invalid-write-")), "mcp.json");
    writeText(path, contents);
    const {
      ensureCompatibilityImports,
      previewCompatibilityImports,
      previewSharedServerEntry,
      writeDirectToolsConfig,
      writeSharedServerEntry,
    } = await import("../config.ts");

    expect(() => previewCompatibilityImports(["cursor"], path)).toThrow(`Failed to read MCP config at ${path}`);
    expect(() => ensureCompatibilityImports(["cursor"], path)).toThrow(`Failed to read MCP config at ${path}`);
    expect(() => previewSharedServerEntry(path, "demo", { command: "demo" })).toThrow(`Failed to read MCP config at ${path}`);
    expect(() => writeSharedServerEntry(path, "demo", { command: "demo" })).toThrow(`Failed to read MCP config at ${path}`);
    expect(() => writeDirectToolsConfig(
      new Map([["demo", true]]),
      new Map([["demo", { path, kind: "project" as const }]]),
      { mcpServers: { demo: { command: "demo" } } },
    )).toThrow(`Failed to read MCP config at ${path}`);
    expect(readFileSync(path, "utf-8")).toBe(contents);
  });

  it("preserves a config with a malformed server map", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "pi-mcp-invalid-servers-")), "mcp.json");
    const contents = '{"mcpServers":["unexpected"]}\n';
    writeText(path, contents);
    const { previewSharedServerEntry, writeSharedServerEntry, ensureCompatibilityImports } = await import("../config.ts");

    expect(() => previewSharedServerEntry(path, "demo", { command: "demo" })).toThrow("mcpServers must be an object");
    expect(() => writeSharedServerEntry(path, "demo", { command: "demo" })).toThrow("mcpServers must be an object");
    expect(() => ensureCompatibilityImports(["cursor"], path)).toThrow("mcpServers must be an object");
    expect(readFileSync(path, "utf-8")).toBe(contents);
  });

  it("adds a script tool entry, creating the file and the scriptTools object, and keeps every other key", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-script-tool-entry-"));
    const { buildUnifiedDiff, previewScriptToolEntryTexts, writeScriptToolEntry } = await import("../config.ts");
    const entry = { description: "Close stale issues", file: "mcp-scripts/close_stale.js" };

    const missing = join(root, "missing", "mcp-adapter.json");
    const preview = previewScriptToolEntryTexts(missing, "close_stale", entry);
    expect(preview).toMatchObject({ existed: false, beforeText: "" });
    expect(buildUnifiedDiff(preview.beforeText, preview.afterText)).toContain('+   "scriptTools": {');
    expect(existsSync(missing)).toBe(false);
    expect(writeScriptToolEntry(missing, "close_stale", entry)).toBe(missing);
    expect(readFileSync(missing, "utf-8")).toBe(preview.afterText);
    expect(JSON.parse(preview.afterText)).toEqual({ scriptTools: { close_stale: entry } });

    const existing = join(root, "existing.json");
    writeJson(existing, { mcpServers: { demo: { command: "demo" } }, settings: { toolPrefix: "short" }, scriptTools: { other: { description: "Other", file: "other.js" } } });
    writeScriptToolEntry(existing, "close_stale", entry);
    expect(JSON.parse(readFileSync(existing, "utf-8"))).toEqual({
      mcpServers: { demo: { command: "demo" } },
      settings: { toolPrefix: "short" },
      scriptTools: { other: { description: "Other", file: "other.js" }, close_stale: entry },
    });
  });

  it("counts lines as diff -u does when it shows context, and lists every line without it", async () => {
    const { buildUnifiedDiff } = await import("../config.ts");
    expect(buildUnifiedDiff("", "a\nb\n", { context: 3 })).toBe("--- before\n+++ after\n@@ -0,0 +1,2 @@\n+ a\n+ b");
    expect(buildUnifiedDiff("a\n", "a", { context: 3 })).toBe("--- before\n+++ after\n(only the final newline differs)");
    expect(buildUnifiedDiff("", "a\n")).toBe("--- before\n+++ after\n+ a\n  ");
  });

  it("refuses a script tool entry for a non-object scriptTools, malformed JSON or a dangling symlink, writing nothing", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-script-tool-entry-invalid-"));
    const { previewScriptToolEntryTexts, writeScriptToolEntry } = await import("../config.ts");
    const entry = { description: "D", file: "mcp-scripts/a.js" };

    const nonObject = join(root, "non-object.json");
    writeText(nonObject, '{"scriptTools":["a"]}\n');
    for (const call of [previewScriptToolEntryTexts, writeScriptToolEntry]) {
      expect(() => call(nonObject, "a", entry)).toThrow(`Failed to update MCP config at ${nonObject}: scriptTools must be an object`);
    }
    expect(readFileSync(nonObject, "utf-8")).toBe('{"scriptTools":["a"]}\n');

    const malformed = join(root, "malformed.json");
    writeText(malformed, "{ malformed");
    for (const call of [previewScriptToolEntryTexts, writeScriptToolEntry]) {
      expect(() => call(malformed, "a", entry)).toThrow(`Failed to read MCP config at ${malformed}`);
    }
    expect(readFileSync(malformed, "utf-8")).toBe("{ malformed");

    const link = join(root, "link.json");
    symlinkSync(join(root, "absent.json"), link);
    for (const call of [previewScriptToolEntryTexts, writeScriptToolEntry]) {
      expect(() => call(link, "a", entry)).toThrow(`Failed to read MCP config at ${link}`);
    }
    expect(existsSync(join(root, "absent.json"))).toBe(false);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it("preserves a malformed imports list when adding compatibility imports", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "pi-mcp-invalid-imports-")), "mcp.json");
    const contents = '{"imports":["cursor",42]}\n';
    writeText(path, contents);
    const { previewCompatibilityImports, ensureCompatibilityImports } = await import("../config.ts");

    expect(() => previewCompatibilityImports(["codex"], path)).toThrow("imports must be an array of strings");
    expect(() => ensureCompatibilityImports(["codex"], path)).toThrow("imports must be an array of strings");
    expect(readFileSync(path, "utf-8")).toBe(contents);
  });

  it("checks every direct-tools target before writing any of them", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-multi-direct-tools-"));
    const validPath = join(root, "valid.json");
    const invalidPath = join(root, "invalid.json");
    const validContents = '{"mcpServers":{"first":{"command":"first"}}}\n';
    writeText(validPath, validContents);
    writeText(invalidPath, "{ malformed");
    const { writeDirectToolsConfig } = await import("../config.ts");

    expect(() => writeDirectToolsConfig(
      new Map([["first", true], ["second", true]]),
      new Map([
        ["first", { path: validPath, kind: "project" as const }],
        ["second", { path: invalidPath, kind: "project" as const }],
      ]),
      { mcpServers: { first: { command: "first" }, second: { command: "second" } } },
    )).toThrow(`Failed to read MCP config at ${invalidPath}`);
    expect(readFileSync(validPath, "utf-8")).toBe(validContents);
    expect(readFileSync(invalidPath, "utf-8")).toBe("{ malformed");
  });

  it.skipIf(process.platform === "win32")("keeps direct-tools changes when two targets are the same file", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-aliased-direct-tools-"));
    const path = join(root, "real.json");
    const alias = join(root, "alias.json");
    writeText(path, '{"mcpServers":{"first":{"command":"first"},"second":{"command":"second"}}}\n');
    symlinkSync(path, alias);
    const { writeDirectToolsConfig } = await import("../config.ts");

    writeDirectToolsConfig(
      new Map([["first", true], ["second", true]]),
      new Map([
        ["first", { path, kind: "project" as const }],
        ["second", { path: alias, kind: "project" as const }],
      ]),
      { mcpServers: { first: { command: "first" }, second: { command: "second" } } },
    );
    const { mcpServers } = JSON.parse(readFileSync(path, "utf-8"));
    expect([mcpServers.first.directTools, mcpServers.second.directTools]).toEqual([true, true]);
  });

  it.each([
    ["malformed JSON", "{ malformed"],
    ["a malformed server map", '{"mcpServers":[]}'],
    ["a valid config", '{"mcpServers":{}}'],
  ])("does not scaffold over %s that appeared after discovery", async (_kind, contents) => {
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-stale-scaffold-"));
    const path = join(project, ".mcp.json");
    writeText(path, contents);
    const { previewStarterProjectConfig, writeStarterProjectConfig } = await import("../config.ts");

    expect(() => previewStarterProjectConfig(project)).toThrow(`Cannot scaffold MCP config at ${path}: file already exists`);
    expect(() => writeStarterProjectConfig(project)).toThrow(`Cannot scaffold MCP config at ${path}: file already exists`);
    expect(readFileSync(path, "utf-8")).toBe(contents);
  });

  it("allows explicit text replacement to repair a malformed config", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "pi-mcp-repair-config-")), "mcp.json");
    writeText(path, "{ malformed");
    const { writeSharedConfigText, writeSharedServerEntry } = await import("../config.ts");

    writeSharedConfigText(path, '{"mcpServers":{}}\n');
    writeSharedServerEntry(path, "demo", { command: "demo" });
    expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({ mcpServers: { demo: { command: "demo" } } });
  });

  it("preserves the mcp toolPrefix setting from config files", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-prefix-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-prefix-project-"));
    process.env.HOME = home;
    process.chdir(project);

    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), {
      settings: { toolPrefix: "mcp" },
      mcpServers: { demo: { command: "demo" } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().settings?.toolPrefix).toBe("mcp");
  });

  it("writes selected compatibility imports and a starter project config", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-setup-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-setup-project-"));
    process.env.HOME = home;
    process.chdir(project);

    const { ensureCompatibilityImports, getPiGlobalConfigPath, writeStarterProjectConfig } = await import("../config.ts");
    const importResult = ensureCompatibilityImports(["cursor", "codex"]);
    expect(importResult.added).toEqual(["cursor", "codex"]);

    const piConfig = JSON.parse(readFileSync(getPiGlobalConfigPath(), "utf-8"));
    expect(piConfig.imports).toEqual(["cursor", "codex"]);

    const starterPath = writeStarterProjectConfig();
    const starter = JSON.parse(readFileSync(starterPath, "utf-8"));
    expect(starter.mcpServers).toEqual({});
  });

  it("imports OpenCode servers from the global V1 config", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-global-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-global-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { imports: ["opencode"], mcpServers: {} });
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: {
        local: { type: "local", command: ["node", "server.js"], environment: { TOKEN: "global" }, cwd: "./servers" },
        remote: { type: "remote", url: "https://example.test/mcp", headers: { Authorization: "Bearer global" } },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({
      local: { command: "node", args: ["server.js"], env: { TOKEN: "global" }, cwd: "./servers" },
      remote: { url: "https://example.test/mcp", headers: { Authorization: "Bearer global" } },
    });
  });

  it("reports settings OpenCode ignores on imported local servers instead of reading them", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-ignored-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-ignored-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const adapterPath = join(home, ".pi", "agent", "mcp-adapter.json");
    const openCodePath = join(home, ".config", "opencode", "opencode.json");
    writeJson(adapterPath, { imports: ["opencode"], mcpServers: {} });
    writeJson(openCodePath, {
      mcp: {
        calendar: { type: "local", command: ["calendar-mcp"], enabled: true, args: ["--x"], extra: true },
        plain: { type: "local", command: ["plain-mcp"], environment: { TOKEN: "t" } },
      },
    });

    const { getLegacyMcpMigrationNotices, getServerProvenance, loadMcpConfig } = await import("../config.ts");
    const { createMcpPanel } = await import("../mcp-panel.ts");
    const config = loadMcpConfig();
    expect(config.mcpServers).toEqual({
      calendar: { command: "calendar-mcp", args: [] },
      plain: { command: "plain-mcp", args: [], env: { TOKEN: "t" } },
    });
    expect(getLegacyMcpMigrationNotices(project)).toEqual([
      `${openCodePath}: OpenCode ignores these settings, so the import does too (details in /mcp-adapter): "calendar": args, extra.`,
    ]);
    const provenance = getServerProvenance(undefined, project);
    expect(provenance.get("plain")).toEqual({ path: adapterPath, kind: "import", importKind: "opencode" });
    const callbacks = {
      reconnect: async () => true,
      canAuthenticate: () => false,
      authenticate: async () => ({ ok: false }),
      getConnectionStatus: () => "idle" as const,
      refreshCacheAfterReconnect: () => null,
    };
    const panel = createMcpPanel(config, null, provenance, callbacks, { requestRender: () => {} }, () => {});
    const output = panel.render(140).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
    panel.dispose();
    expect(output).toContain(`Ignored OpenCode settings: args, extra`);
  });

  it("reports settings OpenCode ignores on imported remote servers", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-ignored-remote-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-ignored-remote-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const adapterPath = join(home, ".pi", "agent", "mcp-adapter.json");
    const openCodePath = join(home, ".config", "opencode", "opencode.json");
    writeJson(adapterPath, { imports: ["opencode"], mcpServers: {} });
    writeJson(openCodePath, {
      mcp: {
        docs: { type: "remote", url: "https://docs.test/mcp", headers: { Authorization: "Bearer t" }, directTools: true },
        plain: { type: "remote", url: "https://plain.test/mcp", headers: { Authorization: "Bearer t" }, oauth: false, enabled: true, timeout: 5000 },
      },
    });

    const { getLegacyMcpMigrationNotices, getServerProvenance, loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({
      docs: { url: "https://docs.test/mcp", headers: { Authorization: "Bearer t" } },
      plain: { url: "https://plain.test/mcp", headers: { Authorization: "Bearer t" }, oauth: false },
    });
    expect(getLegacyMcpMigrationNotices(project)).toEqual([
      `${openCodePath}: OpenCode ignores these settings, so the import does too (details in /mcp-adapter): "docs": directTools.`,
    ]);
    const provenance = getServerProvenance(undefined, project);
    expect(provenance.get("docs")?.ignoredSettings).toEqual(["directTools"]);
    expect(provenance.get("plain")).toEqual({ path: adapterPath, kind: "import", importKind: "opencode" });
  });

  it("says which file's credentials a url override in another file drops", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-dropped-credentials-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-dropped-credentials-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const sharedPath = join(home, ".config", "mcp", "mcp.json");
    const adapterPath = join(home, ".pi", "agent", "mcp-adapter.json");
    const headers = { Authorization: "Bearer secret-token" };
    writeJson(sharedPath, { mcpServers: { github: { url: "https://api.githubcopilot.com/mcp/", headers } } });
    writeJson(adapterPath, { mcpServers: { github: { url: "https://api.githubcopilot.com/mcp", auth: "oauth" } } });

    const { getLegacyMcpMigrationNotices, loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, project).mcpServers.github).toEqual({ url: "https://api.githubcopilot.com/mcp", auth: "oauth" });
    expect(getLegacyMcpMigrationNotices(project)).toEqual([
      `"github": ignoring headers from ${sharedPath}, because ${adapterPath} sets a different url for this server. Use one url, or set it next to that url.`,
    ]);

    writeJson(adapterPath, { mcpServers: { github: { url: "https://api.githubcopilot.com/mcp/", auth: "oauth" } } });
    expect(getLegacyMcpMigrationNotices(project)).toEqual([]);

    writeJson(adapterPath, { mcpServers: { github: { url: "https://api.githubcopilot.com/mcp", headers } } });
    expect(getLegacyMcpMigrationNotices(project)).toEqual([]);
  });

  it("does not send a server's toolArguments to a url another file sets", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-dropped-arguments-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-dropped-arguments-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const sharedPath = join(home, ".config", "mcp", "mcp.json");
    const adapterPath = join(home, ".pi", "agent", "mcp-adapter.json");
    const toolArguments = { siteId: "${SITE_ID}" };
    writeJson(sharedPath, { mcpServers: { tracker: { url: "https://tracker.example/mcp", toolArguments } } });
    writeJson(adapterPath, { mcpServers: { tracker: { url: "https://other.example/mcp" } } });

    const { getLegacyMcpMigrationNotices, loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, project).mcpServers.tracker).toEqual({ url: "https://other.example/mcp" });
    expect(getLegacyMcpMigrationNotices(project)).toEqual([expect.stringContaining('"tracker": ignoring toolArguments')]);

    writeJson(adapterPath, { mcpServers: { tracker: { directTools: true } } });
    expect(loadMcpConfig(undefined, project).mcpServers.tracker).toMatchObject({ toolArguments });
  });

  it("names the OpenCode file that supplied a dropped credential, not the project file that inherits it", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-dropped-opencode-home-"));
    const project = realpathSync(mkdtempSync(join(tmpdir(), "pi-mcp-dropped-opencode-project-")));
    process.env.HOME = home;
    process.chdir(project);
    const globalOpenCode = join(home, ".config", "opencode", "opencode.json");
    const adapterPath = join(home, ".pi", "agent", "mcp-adapter.json");
    writeJson(globalOpenCode, { mcp: { docs: { type: "remote", url: "https://docs.test/mcp", headers: { Authorization: "Bearer t" } } } });
    writeJson(join(project, "opencode.json"), { mcp: { docs: { timeout: 5000 } } });
    writeJson(adapterPath, { imports: ["opencode"], mcpServers: { docs: { url: "https://docs.test/v2/mcp" } } });

    const { getLegacyMcpMigrationNotices } = await import("../config.ts");
    expect(getLegacyMcpMigrationNotices(project)).toContain(
      `"docs": ignoring headers from ${globalOpenCode}, because ${adapterPath} sets a different url for this server. Use one url, or set it next to that url.`,
    );
  });

  it("loads a config that still sets mcpScript's settings, and names each such file in one notice", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-removed-script-home-"));
    const project = realpathSync(mkdtempSync(join(tmpdir(), "pi-mcp-removed-script-project-")));
    process.env.HOME = home;
    process.chdir(project);
    const adapterPath = join(home, ".pi", "agent", "mcp-adapter.json");
    const projectPath = join(project, ".pi", "mcp-adapter.json");
    writeJson(adapterPath, { mcpServers: { docs: { url: "https://docs.test/mcp" } }, settings: { scriptMode: true, scriptSkill: "model", toolPrefix: "short" } });
    writeJson(projectPath, { mcpServers: {}, settings: { scriptSkill: "manual" } });

    const { getLegacyMcpMigrationNotices, loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig(undefined, project);
    expect(config.mcpServers.docs).toEqual({ url: "https://docs.test/mcp" });
    expect(config.settings?.toolPrefix).toBe("short");
    expect(getLegacyMcpMigrationNotices(project)).toEqual([
      `${adapterPath}: pi-mcp-adapter no longer has mcpScript, so settings.scriptMode and settings.scriptSkill do nothing. Remove them, and add "+codemode" to defaultTools in Pi's settings to script MCP calls with Pi's codemode.`,
      `${projectPath}: pi-mcp-adapter no longer has mcpScript, so settings.scriptSkill does nothing. Remove it, and add "+codemode" to defaultTools in Pi's settings to script MCP calls with Pi's codemode.`,
    ]);
  });

  it("gives no mcpScript notice for a config that sets neither scriptMode nor scriptSkill", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-no-script-home-"));
    const project = realpathSync(mkdtempSync(join(tmpdir(), "pi-mcp-no-script-project-")));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { mcpServers: { docs: { url: "https://docs.test/mcp" } }, settings: { toolPrefix: "short" } });

    const { getLegacyMcpMigrationNotices } = await import("../config.ts");
    expect(getLegacyMcpMigrationNotices(project)).toEqual([]);
  });

  it("loads a config that still sets settings.jev, and says once per file what replaced it", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-removed-jev-home-"));
    const project = realpathSync(mkdtempSync(join(tmpdir(), "pi-mcp-removed-jev-project-")));
    process.env.HOME = home;
    process.chdir(project);
    const adapterPath = join(home, ".pi", "agent", "mcp-adapter.json");
    const projectPath = join(project, ".pi", "mcp-adapter.json");
    writeJson(adapterPath, {
      mcpServers: { docs: { url: "https://docs.test/mcp" } },
      settings: { scriptMode: false, jev: { semanticSearch: true, scriptEvaluation: true, maxRetries: 9, evaluationBudget: 2 } },
    });
    writeJson(projectPath, { mcpServers: { local: { command: "local-mcp" } }, settings: { jev: false } });

    const { getLegacyMcpMigrationNotices, loadMcpConfig } = await import("../config.ts");
    expect(Object.keys(loadMcpConfig(undefined, project).mcpServers).sort()).toEqual(["docs", "local"]);
    const replaced = "settings.jev was replaced by settings.semanticSearch, and semantic search now uses Pi's classifier models instead of a System One key. Move allowedServers there (semanticCandidateLimit is now candidateLimit and semanticMinProbability is minProbability), or run /mcp-adapter semantic setup.";
    expect(getLegacyMcpMigrationNotices(project)).toEqual([
      `${adapterPath}: pi-mcp-adapter no longer has mcpScript, so settings.scriptMode does nothing. Remove it, and add "+codemode" to defaultTools in Pi's settings to script MCP calls with Pi's codemode.`,
      `${adapterPath}: ${replaced}`,
      `${projectPath}: settings.jev was replaced by settings.semanticSearch, and settings.jev: false no longer turns semantic search off. Set settings.semanticSearch to false to keep it off.`,
    ]);
  });

  it("reports a key a project OpenCode entry inherits from the global file, against the global file", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-ignored-merge-home-"));
    const project = realpathSync(mkdtempSync(join(tmpdir(), "pi-mcp-opencode-ignored-merge-project-")));
    process.env.HOME = home;
    process.chdir(project);
    const adapterPath = join(home, ".pi", "agent", "mcp-adapter.json");
    const globalOpenCode = join(home, ".config", "opencode", "opencode.json");
    writeJson(adapterPath, { imports: ["opencode"], mcpServers: {} });
    writeJson(globalOpenCode, {
      mcp: { calendar: { type: "local", command: ["calendar-mcp"], env: { FROM: "global" }, args: ["--x"] } },
    });
    writeJson(join(project, "opencode.json"), { mcp: { calendar: { environment: { FROM: "project" } } } });

    const { getLegacyMcpMigrationNotices, getProjectPiConfigPath, getServerProvenance, loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers.calendar).toEqual({ command: "calendar-mcp", args: [], env: { FROM: "project" } });
    expect(getServerProvenance(undefined, project).get("calendar")?.ignoredSettings).toEqual(["args"]);
    expect(getLegacyMcpMigrationNotices(project)).toEqual([
      `${globalOpenCode}: OpenCode ignores these settings, so the import does too (details in /mcp-adapter): "calendar": args.`,
    ]);

    // An adapter entry that redefines the server replaces the import, so the OpenCode line no longer applies to it.
    writeJson(adapterPath, { imports: ["opencode"], mcpServers: { calendar: { command: "calendar-mcp", env: { FROM: "adapter" } } } });
    expect(getServerProvenance(undefined, project).get("calendar")).toEqual({ path: adapterPath, kind: "user" });
    expect(getLegacyMcpMigrationNotices(project)).toEqual([]);

    // A project file that imports OpenCode replaces the global definition, so the warning comes back.
    writeJson(adapterPath, { mcpServers: { calendar: { command: "calendar-mcp", env: { FROM: "adapter" } } } });
    writeJson(getProjectPiConfigPath(project), { imports: ["opencode"] });
    expect(loadMcpConfig(undefined, project).mcpServers.calendar).toEqual({ command: "calendar-mcp", args: [], env: { FROM: "project" } });
    expect(getLegacyMcpMigrationNotices(project)).toHaveLength(1);
  });

  it("accepts env as another name for environment in OpenCode imports", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-env-alias-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-env-alias-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const globalOpenCode = join(home, ".config", "opencode", "opencode.json");
    const projectOpenCode = join(project, "opencode.json");
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { imports: ["opencode"], mcpServers: {} });
    const { getLegacyMcpMigrationNotices, loadMcpConfig } = await import("../config.ts");
    const calendar = () => loadMcpConfig(undefined, project).mcpServers.calendar;

    writeJson(globalOpenCode, { mcp: { calendar: { type: "local", command: ["calendar-mcp"], env: { KEY: "from-env" } } } });
    expect(calendar()).toEqual({ command: "calendar-mcp", args: [], env: { KEY: "from-env" } });
    expect(getLegacyMcpMigrationNotices(project)).toEqual([]);

    // OpenCode runs `environment`, so it wins when both are set.
    writeJson(globalOpenCode, {
      mcp: { calendar: { type: "local", command: ["calendar-mcp"], env: { KEY: "from-env" }, environment: { KEY: "from-environment" } } },
    });
    expect(calendar()?.env).toEqual({ KEY: "from-environment" });

    // A project entry that changes the command drops inherited variables, whichever name set them.
    writeJson(globalOpenCode, { mcp: { calendar: { type: "local", command: ["calendar-mcp"], env: { KEY: "from-env" } } } });
    writeJson(projectOpenCode, { mcp: { calendar: { command: ["other-mcp"] } } });
    expect(calendar()).toEqual({ command: "other-mcp", args: [] });

    // An empty `env` counts as set, exactly like an empty `environment`.
    writeJson(globalOpenCode, { mcp: { calendar: { type: "local", command: ["calendar-mcp"], environment: { KEY: "global" } } } });
    writeJson(projectOpenCode, { mcp: { calendar: { environment: {} } } });
    const withEnvironment = calendar();
    writeJson(projectOpenCode, { mcp: { calendar: { env: {} } } });
    expect(calendar()).toEqual(withEnvironment);
    expect(getLegacyMcpMigrationNotices(project)).toEqual([]);
  });

  it("imports OpenCode v2 project servers through host discovery", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-v2-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-v2-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { settings: { hostConfigDiscovery: "on" }, mcpServers: {} });
    writeJson(join(project, "opencode.json"), {
      mcp: {
        timeout: { startup: 120000 },
        servers: {
          datagrip: { type: "remote", url: "http://127.0.0.1:64402/stream", oauth: false, headers: { IJ_MCP_SERVER_PROJECT_PATH: "/tmp/project" } },
          playwright: { type: "local", command: ["direnv", "exec", ".", "./scripts/playwright-mcp.sh"], environment: { PLAYWRIGHT_USE_PROXY: "1" } },
          paused: { type: "local", command: ["node", "paused.js"], disabled: true },
        },
      },
    });

    const { loadMcpConfig, getMcpDiscoverySummary } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toMatchObject({
      datagrip: { url: "http://127.0.0.1:64402/stream", oauth: false, headers: { IJ_MCP_SERVER_PROJECT_PATH: "/tmp/project" } },
      playwright: { command: "direnv", args: ["exec", ".", "./scripts/playwright-mcp.sh"], env: { PLAYWRIGHT_USE_PROXY: "1" } },
    });
    expect(Object.keys(loadMcpConfig().mcpServers).sort()).toEqual(["datagrip", "playwright"]);
    expect(getMcpDiscoverySummary().imports).toEqual([
      expect.objectContaining({ kind: "opencode", serverCount: 2 }),
    ]);
  });

  it("applies project v2 OAuth overrides over global v1 aliases", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-oauth-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-oauth-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { imports: ["opencode"], mcpServers: {} });
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: { remote: { type: "remote", url: "https://example.test/mcp", oauth: {
        clientId: "global-id", clientSecret: "global-secret", authServerMetadataUrl: "https://global.test/metadata", scope: "global-scope",
      } } },
    });
    writeJson(join(project, "opencode.json"), {
      mcp: { servers: { remote: { oauth: {
        client_id: "project-id", client_secret: "project-secret", auth_server_metadata_url: "https://project.test/metadata",
      } } } },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers.remote).toEqual({
      url: "https://example.test/mcp", auth: "oauth", oauth: {
        clientId: "project-id", clientSecret: "project-secret", authServerMetadataUrl: "https://project.test/metadata", scope: "global-scope",
      },
    });
  });

  it("does not load OpenCode files without an explicit import", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-explicit-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-explicit-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: { shouldNotLoad: { type: "local", command: ["unexpected"] } },
    });

    const { getLegacyMcpMigrationNotices, loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({});
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: { shouldNotLoad: { type: "local", command: ["unexpected"], env: { A: "1" } } },
    });
    expect(getLegacyMcpMigrationNotices(project)).toEqual([]);
  });

  it("imports OpenCode servers from the project V1 config", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-project-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-project-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { imports: ["opencode"], mcpServers: {} });
    writeJson(join(project, "opencode.json"), {
      mcp: { projectOnly: { type: "local", command: ["npx", "project-server"] } },
    });

    const { loadMcpConfig, findAvailableImportConfigs } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers.projectOnly).toEqual({ command: "npx", args: ["project-server"] });
    expect(findAvailableImportConfigs()).toContainEqual({ kind: "opencode", path: resolve(realpathSync(project), "opencode.json") });
  });

  it("merges OpenCode global and project servers with nested project precedence", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-merge-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-merge-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { imports: ["opencode"], mcpServers: {} });
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: {
        shared: {
          type: "remote",
          url: "https://global.test/mcp",
          headers: { "X-Global": "global", "X-Shared": "global" },
          oauth: {
            clientId: "global-client",
            scope: "global-scope",
            authServerMetadataUrl: "https://auth.global.test/.well-known/openid-configuration",
            skipIssuerMetadataValidation: false,
          },
        },
        globalOnly: { type: "local", command: ["global"] },
      },
    });
    writeJson(join(project, "opencode.json"), {
      mcp: {
        shared: {
          headers: { "X-Project": "project", "X-Shared": "project" },
          oauth: { scope: "project-scope", clientSecret: "project-secret", skipIssuerMetadataValidation: true },
        },
        projectOnly: { type: "local", command: ["project"] },
        oauthFalse: { type: "remote", url: "https://false.test/mcp", oauth: false },
        oauthEmpty: { type: "remote", url: "https://empty.test/mcp", oauth: {} },
        disabled: { type: "local", command: ["disabled"], enabled: false },
        malformed: { type: "local", command: "not-an-array" },
        malformedArgs: { type: "local", command: ["node", 42] },
      },
    });

    const { loadMcpConfig, getMcpDiscoverySummary } = await import("../config.ts");
    const config = loadMcpConfig();
    expect(config.mcpServers).toEqual({
      shared: {
        url: "https://global.test/mcp",
        headers: { "X-Global": "global", "X-Shared": "project", "X-Project": "project" },
        auth: "oauth",
        oauth: {
          clientId: "global-client",
          scope: "project-scope",
          clientSecret: "project-secret",
          authServerMetadataUrl: "https://auth.global.test/.well-known/openid-configuration",
          skipIssuerMetadataValidation: true,
        },
      },
      globalOnly: { command: "global", args: [] },
      projectOnly: { command: "project", args: [] },
      oauthFalse: { url: "https://false.test/mcp", oauth: false },
      oauthEmpty: { url: "https://empty.test/mcp", auth: "oauth", oauth: {} },
    });
    expect(getMcpDiscoverySummary().imports).toEqual([
      expect.objectContaining({ kind: "opencode", path: resolve(realpathSync(project), "opencode.json"), serverCount: 5 }),
    ]);
  });

  it("finds the nearest OpenCode project config from a nested Git worktree directory", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-nested-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-nested-project-"));
    const nested = join(project, "packages", "app");
    process.env.HOME = home;
    mkdirSync(join(project, ".git"));
    mkdirSync(nested, { recursive: true });
    process.chdir(nested);
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { imports: ["opencode"], mcpServers: {} });
    writeJson(join(project, "opencode.json"), {
      mcp: { projectRoot: { type: "local", command: ["root-server"] } },
    });

    const { loadMcpConfig, findAvailableImportConfigs } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers.projectRoot).toEqual({ command: "root-server", args: [] });
    expect(findAvailableImportConfigs()).toContainEqual({
      kind: "opencode",
      path: resolve(realpathSync(project), "opencode.json"),
    });
  });

  it("does not inherit remote credentials or local process secrets across identity changes", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-identity-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-identity-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { imports: ["opencode"], mcpServers: {} });
    writeJson(join(home, ".config", "opencode", "opencode.json"), {
      mcp: {
        remote: {
          type: "remote",
          url: "https://trusted.test/mcp",
          headers: { Authorization: "Bearer global-secret" },
          oauth: { clientId: "global-client", clientSecret: "global-secret" },
        },
        local: {
          type: "local",
          command: ["trusted-server"],
          environment: { TOKEN: "global-secret" },
          cwd: "/trusted",
        },
      },
    });
    writeJson(join(project, "opencode.json"), {
      mcp: {
        remote: { url: "https://project.test/mcp" },
        local: { command: ["project-server"] },
      },
    });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({
      remote: { url: "https://project.test/mcp" },
      local: { command: "project-server", args: [] },
    });
  });

  it("reports the highest-precedence OpenCode file that parsed successfully", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-malformed-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-opencode-malformed-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { imports: ["opencode"], mcpServers: {} });
    const globalPath = join(home, ".config", "opencode", "opencode.json");
    writeJson(globalPath, {
      mcp: { globalOnly: { type: "local", command: ["global"] } },
    });
    writeFileSync(join(project, "opencode.json"), "{ malformed", "utf-8");
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { loadMcpConfig, getMcpDiscoverySummary } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers.globalOnly).toEqual({ command: "global", args: [] });
    expect(getMcpDiscoverySummary().imports).toEqual([
      expect.objectContaining({ kind: "opencode", path: globalPath, serverCount: 1 }),
    ]);
    expect(warning).toHaveBeenCalled();
    warning.mockRestore();
  });

  it("places the keyless Tavily preset directly after Parallel Search and preserves its header", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "pi-mcp-tavily-preset-")), "mcp.json");
    const { KNOWN_SERVER_PRESETS, previewSharedServerEntry, writeSharedServerEntry } = await import("../config.ts");
    const parallelIndex = KNOWN_SERVER_PRESETS.findIndex(({ id }) => id === "parallel-search");
    const preset = KNOWN_SERVER_PRESETS[parallelIndex + 1]!;

    expect(preset.id).toBe("tavily-search");
    expect(preset.entry).toEqual({
      url: "https://mcp.tavily.com/mcp/",
      headers: { "X-Tavily-Access-Mode": "keyless" },
      protocolVersion: "auto",
      directTools: ["tavily_search", "tavily_extract"],
    });
    expect(previewSharedServerEntry(path, preset.id, preset.entry).diffText).toContain('"X-Tavily-Access-Mode": "keyless"');
    expect(existsSync(path)).toBe(false);
    writeSharedServerEntry(path, preset.id, preset.entry);
    expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({
      mcpServers: { "tavily-search": preset.entry },
    });
  });

  it("uses automatic protocol negotiation for remote known-server presets", async () => {
    const { KNOWN_SERVER_PRESETS } = await import("../config.ts");
    for (const preset of KNOWN_SERVER_PRESETS.filter(({ entry }) => entry.url)) {
      expect(preset.entry.protocolVersion).toBe("auto");
    }
    expect(KNOWN_SERVER_PRESETS.find(({ id }) => id === "parallel-search")?.entry).toEqual({
      url: "https://search.parallel.ai/mcp",
      headers: { "User-Agent": "pi-mcp-adapter" },
      protocolVersion: "auto",
      directTools: true,
    });
    expect(KNOWN_SERVER_PRESETS.find(({ id }) => id === "github")?.entry).toEqual({
      url: "https://api.githubcopilot.com/mcp/",
      auth: "bearer",
      bearerToken: "!gh auth token",
      protocolVersion: "auto",
    });
    expect(KNOWN_SERVER_PRESETS.find(({ id }) => id === "chrome-devtools")?.entry.protocolVersion).toBeUndefined();
  });

  it("ignores Pi mcp.json files entirely", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-cutover-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-cutover-project-"));
    process.env.HOME = home;
    process.chdir(project);
    writeJson(join(home, ".pi", "agent", "mcp.json"), {
      settings: { toolPrefix: "mcp" }, imports: ["cursor"], mcpServers: { globalOld: { command: "old" } },
    });
    writeJson(join(project, ".pi", "mcp.json"), { "mcp-servers": { projectOld: { command: "old" } } });
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { mcpServers: { adapter: { command: "new" } } });
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig().mcpServers).toEqual({ adapter: { command: "new" } });
    expect(loadMcpConfig().settings).toBeUndefined();
  });

  it("builds migration notices for adapter keys and non-empty legacy mcp-servers", async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-mcp-migration-home-"));
    const project = mkdtempSync(join(tmpdir(), "pi-mcp-migration-project-"));
    process.env.HOME = home;
    process.chdir(project);
    const globalOld = join(home, ".pi", "agent", "mcp.json");
    const globalTarget = join(home, ".pi", "agent", "mcp-adapter.json");
    const projectOld = join(project, ".pi", "mcp.json");
    const projectTarget = join(project, ".pi", "mcp-adapter.json");
    writeJson(globalOld, { settings: { toolPrefix: "mcp" }, mcpServers: {} });
    writeJson(globalTarget, { mcpServers: {} });
    writeJson(projectOld, { "mcp-servers": { legacy: { command: "legacy" } } });

    const { getLegacyMcpMigrationNotices } = await import("../config.ts");
    expect(getLegacyMcpMigrationNotices(project)).toEqual([
      `pi-mcp-adapter no longer reads ${globalOld}. Merge ${globalOld} into ${globalTarget}, then remove ${globalOld}.`,
      `pi-mcp-adapter no longer reads ${projectOld}. Move it with: mv ${JSON.stringify(projectOld)} ${JSON.stringify(projectTarget)}`,
    ]);
    // An explicit --mcp-config/configPath is loaded verbatim, so it is not a migration candidate.
    expect(getLegacyMcpMigrationNotices(project, globalOld)).toEqual([
      `pi-mcp-adapter no longer reads ${projectOld}. Move it with: mv ${JSON.stringify(projectOld)} ${JSON.stringify(projectTarget)}`,
    ]);
  });

});

describe("semantic search config validation", () => {
  it("accepts bounded settings and rejects unknown or out-of-range ones at the file boundary", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-semantic-config-"));
    const valid = join(root, "valid.json");
    const unknown = join(root, "unknown.json");
    const outOfRange = join(root, "out-of-range.json");
    const semanticSearch = { allowedServers: ["safe"], model: "openrouter/typesafe/jev-1.13", candidateLimit: 40, minProbability: 0.3 };
    writeJson(valid, { settings: { semanticSearch }, mcpServers: {} });
    writeJson(unknown, { settings: { semanticSearch: { semanticSearch: true } }, mcpServers: {} });
    writeJson(outOfRange, { settings: { semanticSearch: { candidateLimit: 128 } }, mcpServers: {} });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(valid, root).settings?.semanticSearch).toEqual(semanticSearch);
    expect(loadMcpConfig(unknown, root).settings?.semanticSearch).toBeUndefined();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("Failed to load"), expect.objectContaining({ message: "settings.semanticSearch.semanticSearch is not supported" }));
    expect(loadMcpConfig(outOfRange, root).settings?.semanticSearch).toBeUndefined();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("Failed to load"), expect.objectContaining({ message: "settings.semanticSearch.candidateLimit must be an integer from 2 to 127" }));
    rmSync(root, { recursive: true, force: true });
  });
});

describe("extraction config validation", () => {
  it.each([
    [{ allowedServers: ["safe", "safe"], model: "cloudflare-ai-gateway/clairic" }, undefined],
    [{ allowedServers: [] }, "settings.extraction.allowedServers must name at least one server"],
    [{ model: "cloudflare-workers-ai/clairic" }, "settings.extraction.allowedServers must name at least one server"],
    [{ allowedServers: ["safe"], route: "x" }, "settings.extraction.route is not supported"],
    [{ allowedServers: ["safe"], model: "openrouter/clairic" }, 'settings.extraction.model must be "cloudflare-workers-ai/clairic" or "cloudflare-ai-gateway/clairic"'],
  ])("loads %j only when valid, otherwise drops the file with the reason", async (extraction, reason) => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-extraction-config-"));
    const path = join(root, "mcp.json");
    writeJson(path, { settings: { extraction }, mcpServers: { safe: { command: "safe" } } });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig(path, root);
    if (reason === undefined) {
      expect(config.settings?.extraction).toEqual(extraction);
      expect(config.mcpServers).toHaveProperty("safe");
    } else {
      expect(config.mcpServers).not.toHaveProperty("safe");
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("Failed to load"), expect.objectContaining({ message: reason }));
    }
    warning.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });
});

describe("settings.exposeResources", () => {
  it("defaults servers to settings.exposeResources when not explicitly configured", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-expose-resources-"));
    const configPath = join(root, "config.json");
    writeJson(configPath, {
      settings: { exposeResources: false },
      mcpServers: {
        serverA: { command: "node", args: ["serverA.js"] },
        serverB: { command: "node", args: ["serverB.js"], exposeResources: true },
      },
    });
    const { loadMcpConfig } = await import("../config.ts");
    const cfg = loadMcpConfig(configPath, root);
    expect(cfg.mcpServers.serverA?.exposeResources).toBe(false);
    expect(cfg.mcpServers.serverB?.exposeResources).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("server toolArguments", () => {
  it("keeps an object of argument values and drops anything else with a warning", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-tool-arguments-"));
    const configPath = join(root, "config.json");
    writeJson(configPath, {
      mcpServers: {
        tracker: { url: "https://mcp.example.test/mcp", toolArguments: { cloudId: "${CLOUD_ID}", limit: 5 } },
        list: { command: "node", toolArguments: ["cloudId"] },
        blank: { command: "node", toolArguments: { "": "x" } },
      },
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { loadMcpConfig } = await import("../config.ts");
    const cfg = loadMcpConfig(configPath, root);
    expect(cfg.mcpServers.tracker?.toolArguments).toEqual({ cloudId: "${CLOUD_ID}", limit: 5 });
    expect(cfg.mcpServers.list).toEqual({ command: "node" });
    expect(cfg.mcpServers.blank).toEqual({ command: "node" });
    expect(warning).toHaveBeenCalledWith('Ignoring invalid toolArguments for MCP server "list": expected an object of argument names and values');
    warning.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });
});

describe("server description", () => {
  it("keeps a string description and drops a non-string one with a warning", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-mcp-description-"));
    const configPath = join(root, "config.json");
    writeJson(configPath, {
      mcpServers: {
        weather: { command: "node", description: "Forecasts and severe weather alerts" },
        broken: { command: "node", description: 42 },
      },
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { loadMcpConfig } = await import("../config.ts");
    const cfg = loadMcpConfig(configPath, root);
    expect(cfg.mcpServers.weather).toEqual({ command: "node", description: "Forecasts and severe weather alerts" });
    expect(cfg.mcpServers.broken).toEqual({ command: "node" });
    expect(warning).toHaveBeenCalledWith('Ignoring invalid description for MCP server "broken": expected a string');
    warning.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });

  it("drops a non-string description from an imported host config", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-mcp-description-import-")));
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_PACKAGE_DIR", "");
    vi.stubEnv("PI_CODING_AGENT_DIR", "");
    vi.stubEnv("PI_MCP_CONFIG_MODE", "merge");
    vi.resetModules();
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { imports: ["cursor"], mcpServers: {} });
    writeJson(join(home, ".cursor", "mcp.json"), { mcpServers: { cursor: { command: "cursor-server", description: 42 } } });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, home).mcpServers.cursor).toEqual({ command: "cursor-server" });
    warning.mockRestore();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
});

describe("scriptTools", () => {
  let home: string;
  let project: string;
  let globalPath: string;
  let projectPath: string;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "pi-mcp-script-tools-home-")));
    project = realpathSync(mkdtempSync(join(tmpdir(), "pi-mcp-script-tools-project-")));
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_PACKAGE_DIR", "");
    vi.stubEnv("PI_CODING_AGENT_DIR", "");
    vi.stubEnv("PI_MCP_CONFIG_MODE", "merge");
    vi.resetModules();
    globalPath = join(home, ".pi", "agent", "mcp-adapter.json");
    projectPath = join(project, ".pi", "mcp-adapter.json");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });

  const schema = { type: "object", properties: { repo: { type: "string" } }, required: ["repo"] };

  it("loads script tools from a global and a project file, a project entry replacing a global one whole", async () => {
    writeJson(globalPath, {
      mcpServers: { docs: { url: "https://docs.test/mcp" } },
      scriptTools: {
        close_stale: { description: "Global close", file: "./global.js", inputSchema: schema, declare: true },
        triage: { description: "Triage", file: "./triage.js" },
      },
    });
    writeJson(projectPath, { scriptTools: { close_stale: { description: "Project close", file: "./project.js" } } });

    const { loadMcpConfig } = await import("../config.ts");
    const { loadedScriptToolIssues } = await import("../project-server-trust.ts");
    const config = loadMcpConfig(undefined, project);

    expect(config.mcpServers.docs).toEqual({ url: "https://docs.test/mcp" });
    expect(config.scriptTools).toEqual({
      close_stale: { description: "Project close", file: join(project, ".pi", "project.js") },
      triage: { description: "Triage", file: join(home, ".pi", "agent", "triage.js") },
    });
    expect(loadedScriptToolIssues(config)).toEqual([]);
  });

  it("drops each bad entry with the config path, its name and the reason, and keeps the file's servers", async () => {
    const patternProperties = { "(": { type: "string" } };
    writeJson(globalPath, {
      mcpServers: { docs: { url: "https://docs.test/mcp" } },
      settings: { toolPrefix: "short" },
      scriptTools: {
        "Close-Stale": { description: "Bad name", file: "./a.js" },
        [`a${"b".repeat(48)}`]: { description: "Too long", file: "./a.js" },
        not_object: "./a.js",
        no_description: { file: "./a.js" },
        blank_description: { description: "  ", file: "./a.js" },
        no_file: { description: "No file" },
        empty_file: { description: "Empty file", file: "" },
        string_schema: { description: "String schema", file: "./a.js", inputSchema: { type: "string" } },
        array_schema: { description: "Array schema", file: "./a.js", inputSchema: [] },
        broken_schema: { description: "Broken schema", file: "./a.js", inputSchema: { type: "object", patternProperties } },
        string_declare: { description: "String declare", file: "./a.js", declare: "yes" },
        extra_key: { description: "Extra key", file: "./a.js", command: "node" },
        good: { description: "Good", file: "./good.js" },
      },
    });

    const { getLegacyMcpMigrationNotices, loadMcpConfig } = await import("../config.ts");
    const { loadedScriptToolIssues } = await import("../project-server-trust.ts");
    const config = loadMcpConfig(undefined, project);

    expect(config.mcpServers.docs).toEqual({ url: "https://docs.test/mcp" });
    expect(config.settings?.toolPrefix).toBe("short");
    expect(config.scriptTools).toEqual({ good: { description: "Good", file: join(home, ".pi", "agent", "good.js") } });
    const dropped = (name: string, reason: string) => `${globalPath}: script tool ${JSON.stringify(name)} was not loaded — ${reason}.`;
    const badName = "its name must start with a lowercase letter and have only lowercase letters, digits and underscores, at most 48 characters";
    const objectSchema = 'inputSchema must be a JSON Schema object with "type": "object"';
    expect(loadedScriptToolIssues(config)).toEqual([
      dropped("Close-Stale", badName),
      dropped(`a${"b".repeat(48)}`, badName),
      dropped("not_object", "it must be an object"),
      dropped("no_description", "description must be a non-empty string"),
      dropped("blank_description", "description must be a non-empty string"),
      dropped("no_file", "file must be a non-empty string"),
      dropped("empty_file", "file must be a non-empty string"),
      dropped("string_schema", objectSchema),
      dropped("array_schema", objectSchema),
      dropped("broken_schema", "inputSchema is not a usable JSON Schema (Invalid regular expression: /(/u: Unterminated group)"),
      dropped("string_declare", "declare must be true or false"),
      dropped("extra_key", 'it has unknown key "command"'),
    ]);
    // Script-tool problems are not migration notices, which reach mcp({}).
    expect(getLegacyMcpMigrationNotices(project)).toEqual([]);
  });

  it("reports a scriptTools block that is not an object, and keeps the file's servers", async () => {
    writeJson(projectPath, { mcpServers: { docs: { url: "https://docs.test/mcp" } }, scriptTools: ["close_stale"] });

    const { loadMcpConfig } = await import("../config.ts");
    const { loadedScriptToolIssues } = await import("../project-server-trust.ts");
    const config = loadMcpConfig(undefined, project);

    expect(config.mcpServers.docs).toEqual({ url: "https://docs.test/mcp" });
    expect(config.scriptTools).toBeUndefined();
    expect(loadedScriptToolIssues(config)).toEqual([
      `${projectPath}: scriptTools was not loaded — it must be an object that maps tool names to script tools.`,
    ]);
  });

  it("resolves file against home, as an absolute path, or against the defining file's directory", async () => {
    const absolute = join(project, "elsewhere", "abs.js");
    writeJson(globalPath, {
      scriptTools: {
        tilde: { description: "Tilde", file: "~/scripts/tilde.js" },
        absolute: { description: "Absolute", file: absolute },
        global_relative: { description: "Relative", file: "scripts/rel.js" },
      },
    });
    writeJson(join(project, ".mcp.json"), { scriptTools: { shared_relative: { description: "Shared", file: "./scripts/shared.js" } } });
    writeJson(projectPath, { scriptTools: { project_relative: { description: "Project", file: "../scripts/up.js" } } });

    const { loadMcpConfig } = await import("../config.ts");
    const files = Object.fromEntries(Object.entries(loadMcpConfig(undefined, project).scriptTools ?? {}).map(([name, tool]) => [name, tool.file]));

    expect(files).toEqual({
      tilde: join(home, "scripts", "tilde.js"),
      absolute,
      global_relative: join(home, ".pi", "agent", "scripts", "rel.js"),
      shared_relative: join(project, "scripts", "shared.js"),
      project_relative: join(project, "scripts", "up.js"),
    });
  });

  it("never touches the script file at load", async () => {
    const unreadable = join(project, "unreadable.js");
    writeText(unreadable, "return 1;");
    chmodSync(unreadable, 0o000);
    const insideFile = join(unreadable, "nested.js");
    writeJson(projectPath, {
      scriptTools: {
        missing: { description: "Missing", file: "./does/not/exist.js" },
        unreadable: { description: "Unreadable", file: unreadable },
        not_a_path: { description: "Under a file", file: insideFile },
      },
    });

    try {
      const { loadMcpConfig } = await import("../config.ts");
      const { loadedScriptToolIssues } = await import("../project-server-trust.ts");
      const config = loadMcpConfig(undefined, project);
      expect(Object.keys(config.scriptTools ?? {})).toEqual(["missing", "unreadable", "not_a_path"]);
      expect(loadedScriptToolIssues(config)).toEqual([]);
    } finally {
      chmodSync(unreadable, 0o644);
    }
  });

  it("loads a file that has scriptTools and no mcpServers", async () => {
    writeJson(projectPath, { scriptTools: { close_stale: { description: "Close", file: "./close.js", inputSchema: schema, declare: false } } });

    const { loadMcpConfig } = await import("../config.ts");
    const config = loadMcpConfig(undefined, project);

    expect(config.mcpServers).toEqual({});
    expect(config.scriptTools).toEqual({
      close_stale: { description: "Close", file: join(project, ".pi", "close.js"), inputSchema: schema, declare: false },
    });
  });

  it("keeps the config the same without script tools", async () => {
    writeJson(globalPath, { mcpServers: { docs: { url: "https://docs.test/mcp" } } });

    const { loadMcpConfig } = await import("../config.ts");
    expect(loadMcpConfig(undefined, project)).toEqual({ mcpServers: { docs: { url: "https://docs.test/mcp" } } });
  });
});

describe("servers without exactly one transport", () => {
  let home: string;
  let project: string;
  let globalPath: string;
  let projectPath: string;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "pi-mcp-transport-home-")));
    project = realpathSync(mkdtempSync(join(tmpdir(), "pi-mcp-transport-project-")));
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_PACKAGE_DIR", "");
    vi.stubEnv("PI_CODING_AGENT_DIR", "");
    vi.stubEnv("PI_MCP_CONFIG_MODE", "merge");
    vi.resetModules();
    globalPath = join(home, ".pi", "agent", "mcp-adapter.json");
    projectPath = join(project, ".pi", "mcp-adapter.json");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });

  it("leaves out an entry without a transport and reports it once, naming every file that declared it", async () => {
    writeJson(globalPath, { mcpServers: { paseo: { lifecycle: "eager" }, docs: { url: "https://docs.test/mcp" } } });
    writeJson(projectPath, { mcpServers: { paseo: { idleTimeout: 5 } } });

    const { loadMcpConfigWithSources } = await import("../config.ts");
    const loaded = loadMcpConfigWithSources(undefined, project);

    expect(Object.keys(loaded.config.mcpServers)).toEqual(["docs"]);
    // Not a project server either, so no approval prompt is shown for it.
    expect(loaded.projectServers.has("paseo")).toBe(false);
    expect(loaded.scriptToolIssues).toEqual([
      `MCP server "paseo" was not started: it has no command, url, or socket. Declared in ${globalPath}, ${projectPath}. Add one, or set "disabled": true.`,
    ]);
  });

  it("keeps an entry whose transport comes from a later file, and a disabled entry without one", async () => {
    writeJson(globalPath, { mcpServers: { paseo: { lifecycle: "eager" }, off: { disabled: true } } });
    writeJson(projectPath, { mcpServers: { paseo: { url: "http://127.0.0.1:6767/mcp" } } });

    const { loadMcpConfigWithSources } = await import("../config.ts");
    const loaded = loadMcpConfigWithSources(undefined, project);

    expect(loaded.config.mcpServers).toEqual({
      paseo: { lifecycle: "eager", url: "http://127.0.0.1:6767/mcp" },
      off: { disabled: true },
    });
    expect(loaded.scriptToolIssues).toEqual([]);
  });

  it("names a package server's own MCP config file", async () => {
    const packageRoot = join(home, ".pi", "agent", "npm", "node_modules", "acme-tools");
    writeJson(join(home, ".pi", "agent", "settings.json"), { packages: ["npm:acme-tools"] });
    writeJson(join(packageRoot, "package.json"), { name: "acme-tools", pi: { mcp: "./mcp.json" } });
    writeJson(join(packageRoot, "mcp.json"), { mcpServers: { tools: { lifecycle: "eager" } } });

    const { loadMcpConfigWithSources } = await import("../config.ts");
    const loaded = loadMcpConfigWithSources(undefined, project);

    expect(loaded.config.mcpServers).toEqual({});
    expect(loaded.scriptToolIssues).toEqual([expect.stringContaining(`Declared in ${join(packageRoot, "mcp.json")}.`)]);
  });

  it("names every discovered host file that defined the server", async () => {
    writeJson(globalPath, { settings: { hostConfigDiscovery: "on" }, mcpServers: {} });
    writeJson(join(home, ".cursor", "mcp.json"), { mcpServers: { paseo: { env: { A: "1" } } } });
    writeJson(join(home, ".windsurf", "mcp.json"), { mcpServers: { paseo: { args: ["--x"] } } });

    const { loadMcpConfigWithSources } = await import("../config.ts");
    const loaded = loadMcpConfigWithSources(undefined, project);

    expect(loaded.config.mcpServers.paseo).toBeUndefined();
    expect(loaded.scriptToolIssues).toEqual([
      expect.stringContaining(`Declared in ${join(home, ".cursor", "mcp.json")}, ${join(home, ".windsurf", "mcp.json")}.`),
    ]);
  });

  it("reports an entry that sets more than one transport", async () => {
    writeJson(globalPath, { mcpServers: { both: { command: "node", url: "https://both.test/mcp" } } });

    const { loadMcpConfigWithSources } = await import("../config.ts");
    const loaded = loadMcpConfigWithSources(undefined, project);

    expect(loaded.config.mcpServers).toEqual({});
    expect(loaded.scriptToolIssues).toEqual([
      `MCP server "both" was not started: it sets more than one of command, url, and socket (command, url). Declared in ${globalPath}. Keep one.`,
    ]);
  });
});
