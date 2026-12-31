// config.ts - Config loading with import support
import { chmodSync, existsSync, lstatSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseToml } from "smol-toml";
import stripJsonComments from "strip-json-comments";
import { getAgentPath, getConfigDirName } from "./agent-dir.ts";
import { getAgentPluginSummaries, loadAgentPluginConfigs, type AgentPluginSummary } from "./agent-plugin-loader.ts";
import { cloneBuiltInAgentPluginEntry, isBuiltInAgentPlugin, mergeBuiltInAgentPluginEntries } from "./agent-plugin-provenance.ts";
import { loadClaudePluginBundles } from "./claude-plugin-loader.ts";
import { loadPackageMcpConfigs } from "./package-mcp-loader.ts";
import { validateExtractionSettings } from "./extraction-settings.ts";
import { validateSemanticSearchSettings } from "./semantic-settings.ts";
import { parseScriptTools } from "./script-tools.ts";
import { configuredTransports, formatServerNamespace, isServerDisabled, type ClaudePluginConfig, type HostConfigDiscovery, type McpConfig, type OAuthConfig, type ServerEntry, type McpSettings, type ImportKind, type ScriptToolDefinition, type ServerProvenance } from "./types.ts";
import { interpolateEnvVars, parseJsonWithComments, providerAuthUrlError, stripUtf8Bom, toStringRecord } from "./utils.ts";

const GENERIC_GLOBAL_CONFIG_PATH = join(homedir(), ".config", "mcp", "mcp.json");
const AGENTS_GLOBAL_CONFIG_PATHS = [
  join(homedir(), ".agents", "mcp.json"),
  join(homedir(), ".agents", "mcp", "mcp.json"),
] as const;
const PROJECT_CONFIG_NAME = ".mcp.json";
const PI_MCP_CONFIG_NAME = "mcp.json";
const ADAPTER_CONFIG_NAME = "mcp-adapter.json";
const REPOPROMPT_BINARY_CANDIDATES = [
  join(homedir(), "RepoPrompt", "repoprompt_cli"),
  "/Applications/Repo Prompt.app/Contents/MacOS/repoprompt-mcp",
];

export interface KnownServerPreset {
  id: string;
  name: string;
  summary: string;
  entry: ServerEntry;
  /** Offered only when one of these app paths exists; the local server is probed after adding. */
  desktopApp?: { paths: readonly string[]; enableSteps: string };
}

export const KNOWN_SERVER_PRESETS: readonly KnownServerPreset[] = [
  {
    id: "deepwiki",
    name: "DeepWiki",
    summary: "Ask questions about public GitHub repositories.",
    entry: { url: "https://mcp.deepwiki.com/mcp", protocolVersion: "auto" },
  },
  {
    id: "context7",
    name: "Context7",
    summary: "Look up current library documentation and examples.",
    entry: { url: "https://mcp.context7.com/mcp", protocolVersion: "auto" },
  },
  {
    id: "parallel-search",
    name: "Parallel Search",
    summary: "Search the web and fetch pages without an API key.",
    entry: {
      url: "https://search.parallel.ai/mcp",
      headers: { "User-Agent": "pi-mcp-adapter" },
      protocolVersion: "auto",
      directTools: true,
    },
  },
  {
    id: "tavily-search",
    name: "Tavily Search",
    summary: "Search the web and extract page content without an API key.",
    entry: {
      url: "https://mcp.tavily.com/mcp/",
      headers: { "X-Tavily-Access-Mode": "keyless" },
      protocolVersion: "auto",
      directTools: ["tavily_search", "tavily_extract"],
    },
  },
  {
    id: "notion",
    name: "Notion",
    summary: "Search and work with your Notion workspace.",
    entry: { url: "https://mcp.notion.com/mcp", auth: "oauth", protocolVersion: "auto" },
  },
  {
    id: "github",
    name: "GitHub",
    summary: "Work with GitHub using your GitHub CLI sign-in. Needs `gh` installed and `gh auth login` done.",
    // GitHub's OAuth server has no dynamic client registration, so MCP OAuth can't sign in;
    // the GitHub CLI token works and is read at connect time, never written to config.
    entry: { url: "https://api.githubcopilot.com/mcp/", auth: "bearer", bearerToken: "!gh auth token", protocolVersion: "auto" },
  },
  {
    id: "chrome-devtools",
    name: "Chrome DevTools",
    summary: "Inspect and automate a local Chrome browser.",
    entry: { command: "npx", args: ["-y", "chrome-devtools-mcp@1.6.0"] },
  },
  {
    id: "figma",
    name: "Figma (desktop)",
    summary: "Read designs through the Figma desktop app. Needs a Dev or Full seat on a paid Figma plan.",
    entry: { url: "http://127.0.0.1:3845/mcp", protocolVersion: "auto" },
    desktopApp: {
      paths: [
        "/Applications/Figma.app",
        join(homedir(), "Applications", "Figma.app"),
        join(homedir(), "AppData", "Local", "Figma", "Figma.exe"),
      ],
      enableSteps: "To enable it, open a Design file in Figma, switch to Dev Mode (Shift+D), and click 'Enable desktop MCP server' in the inspect panel.",
    },
  },
];

const IMPORT_PATHS: Record<ImportKind, string[]> = {
  cursor: [join(homedir(), ".cursor", "mcp.json")],
  "claude-code": [
    join(homedir(), ".claude", "mcp.json"),
    join(homedir(), ".claude.json"),
    join(homedir(), ".claude", "claude_desktop_config.json"),
  ],
  "claude-desktop": [join(homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json")],
  codex: [
    join(homedir(), ".codex", "config.toml"),
    join(homedir(), ".codex", "config.json"),
  ],
  opencode: [
    join(homedir(), ".config", "opencode", "opencode.json"),
    "./opencode.json",
  ],
  windsurf: [join(homedir(), ".windsurf", "mcp.json")],
  vscode: [".vscode/mcp.json"],
};

interface ConfigSourceSpec {
  id: "shared-global" | "agents-global" | "agents-nested-global" | "pi-mcp-global" | "pi-global" | "shared-project-ancestor" | "pi-project-ancestor" | "shared-project" | "pi-mcp-project" | "pi-project";
  label: string;
  readPath: string;
  writePath: string;
  kind: "user" | "project" | "import";
  importKind?: string;
  shared: boolean;
  scope: "global" | "project";
}

export interface ConfigDiscoveryPath {
  label: string;
  path: string;
  exists: boolean;
}

export interface DiscoveredImportConfig {
  kind: ImportKind;
  path: string;
}

export interface ConfigDiscoverySource extends ConfigDiscoveryPath {
  id: ConfigSourceSpec["id"];
  scope: ConfigSourceSpec["scope"];
  kind: "shared" | "pi";
  serverCount: number;
}

export interface ImportConfigSummary extends DiscoveredImportConfig {
  serverCount: number;
}

export interface HostConfigSummary extends ImportConfigSummary {
  active: boolean;
}

export interface McpConfigConflict {
  serverName: string;
  sources: Array<{ kind: "shared" | "pi" | "host"; path: string }>;
  winner: { kind: "shared" | "pi" | "host"; path: string };
}

export interface RepoPromptDiscovery {
  configured: boolean;
  configuredPath?: string;
  executablePath?: string;
  targetPath?: string;
  serverName?: string;
  entry?: ServerEntry;
}

export interface McpDiscoverySummary {
  sources: ConfigDiscoverySource[];
  imports: ImportConfigSummary[];
  hostConfigs: HostConfigSummary[];
  hostConfigDiscovery: HostConfigDiscovery;
  agentPlugins: AgentPluginSummary[];
  conflicts: McpConfigConflict[];
  hasAnyConfig: boolean;
  hasAnyDetectedPaths: boolean;
  hasSharedServers: boolean;
  hasPiOwnedServers: boolean;
  totalServerCount: number;
  fingerprint: string;
  repoPrompt: RepoPromptDiscovery;
  knownServerPresets: readonly KnownServerPreset[];
}

export interface McpStandardConfigSummary {
  sources: ConfigDiscoverySource[];
  hasSharedServers: boolean;
  fingerprint: string;
}

export interface ConfigWritePreview {
  path: string;
  existed: boolean;
  changed: boolean;
  beforeText: string;
  afterText: string;
  diffText: string;
}

export type SharedConfigTarget = "project" | "global";

export function getPiGlobalConfigPath(overridePath?: string): string {
  return overridePath ? resolve(overridePath) : getAgentPath(ADAPTER_CONFIG_NAME);
}

export function getPiMcpGlobalConfigPath(): string {
  return getAgentPath(PI_MCP_CONFIG_NAME);
}

/** @internal Pi's built-in MCP stores OAuth sign-ins here, keyed by `String(new URL(serverUrl))`. */
export function getPiMcpAuthPath(): string {
  return getAgentPath("mcp-auth.json");
}

export function getGenericGlobalConfigPath(): string {
  return GENERIC_GLOBAL_CONFIG_PATH;
}

export function getProjectConfigPath(cwd = process.cwd()): string {
  return resolve(cwd, PROJECT_CONFIG_NAME);
}

export function getProjectPiConfigPath(cwd = process.cwd()): string {
  return resolve(cwd, getConfigDirName(), ADAPTER_CONFIG_NAME);
}

export function getProjectPiMcpConfigPath(cwd = process.cwd()): string {
  return resolve(cwd, getConfigDirName(), PI_MCP_CONFIG_NAME);
}

let piMcpConfigEnabled = false;

/** @internal Set once by the extension on Pi 0.99+, so every loader in the process agrees. */
export function setPiMcpConfigEnabled(enabled: boolean): void {
  piMcpConfigEnabled = enabled;
}

/** @internal */
export function isPiMcpConfigEnabled(): boolean {
  return piMcpConfigEnabled;
}

/** Adapter content in an old adapter `mcp.json` on Pi versions without their own MCP config. */
function legacyMcpConfigHasContent(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    const raw = parseJsonWithComments(readFileSync(filePath, "utf-8"));
    if (!isRecord(raw)) return false;
    const hasServers = (value: unknown) => isRecord(value) && Object.keys(value).length > 0;
    return hasServers(raw.mcpServers)
      || hasServers(raw["mcp-servers"])
      || raw.settings !== undefined
      || raw.imports !== undefined
      || raw.claudePlugins !== undefined;
  } catch {
    return false;
  }
}

export function getLegacyMcpMigrationNotices(cwd = process.cwd(), overridePath?: string): string[] {
  return [
    ...getPiMcpConfigNotices(cwd, overridePath),
    ...getOpenCodeImportNotices(cwd, overridePath),
    ...getDroppedCredentialNotices(cwd, overridePath),
    ...getRemovedSettingNotices(cwd, overridePath),
  ];
}

/** Settings that only configured mcpScript. They still load, and do nothing. */
const REMOVED_SCRIPT_SETTINGS = ["scriptMode", "scriptSkill"] as const;

/** Notices for each config file that still sets settings that now do nothing: mcpScript's, and `settings.jev`. */
function getRemovedSettingNotices(cwd: string, overridePath?: string): string[] {
  return getConfigSources(overridePath, cwd).flatMap((source) => {
    const settings = readSourceConfig(source.id, source.readPath)?.settings as Record<string, unknown> | undefined;
    if (!settings) return [];
    const notices: string[] = [];
    const keys = REMOVED_SCRIPT_SETTINGS.filter((key) => settings[key] !== undefined).map((key) => `settings.${key}`);
    if (keys.length > 0) {
      const [verb, pronoun] = keys.length === 1 ? ["does", "it"] : ["do", "them"];
      notices.push(`${source.readPath}: pi-mcp-adapter no longer has mcpScript, so ${keys.join(" and ")} ${verb} nothing. Remove ${pronoun}, and add "+codemode" to defaultTools in Pi's settings to script MCP calls with Pi's codemode.`);
    }
    if (settings.jev === false) {
      notices.push(`${source.readPath}: settings.jev was replaced by settings.semanticSearch, and settings.jev: false no longer turns semantic search off. Set settings.semanticSearch to false to keep it off.`);
    } else if (settings.jev !== undefined) {
      notices.push(`${source.readPath}: settings.jev was replaced by settings.semanticSearch, and semantic search now uses Pi's classifier models instead of a System One key. Move allowedServers there (semanticCandidateLimit is now candidateLimit and semanticMinProbability is minProbability), or run /mcp-adapter semantic setup.`);
    }
    return notices;
  });
}

/** server name -> credential field -> the file that supplied it. */
type CredentialFiles = Map<string, Map<string, string>>;

function credentialFiles(servers: Record<string, ServerEntry>, fileOf: (name: string, field: string) => string): CredentialFiles {
  return new Map(Object.entries(servers).map(([name, definition]) => [
    name,
    new Map(CREDENTIAL_FIELDS.filter((field) => definition[field] !== undefined).map((field) => [field, fileOf(name, field)])),
  ]));
}

/**
 * Replays the server merges of loadMcpConfigWithSources with the file behind each credential field,
 * and reports the fields mergeServerMaps drops because a later file points the server at another url.
 */
function getDroppedCredentialNotices(cwd: string, overridePath?: string): string[] {
  const notices: string[] = [];
  const merge = (
    base: Record<string, ServerEntry>,
    baseFiles: CredentialFiles,
    next: Record<string, ServerEntry>,
    nextFiles: CredentialFiles,
    urlFile: (name: string) => string,
  ): [Record<string, ServerEntry>, CredentialFiles] => {
    const files: CredentialFiles = new Map(baseFiles);
    for (const [name, definition] of Object.entries(next)) {
      const existing = base[name];
      const fieldFiles = new Map(files.get(name));
      const byFile = new Map<string, string[]>();
      for (const field of existing ? droppedUrlBoundAuth(existing, definition) : []) {
        const from = fieldFiles.get(field);
        if (from !== undefined) byFile.set(from, [...byFile.get(from) ?? [], field]);
        fieldFiles.delete(field);
      }
      for (const [from, fields] of byFile) {
        notices.push(`"${name}": ignoring ${fields.join(", ")} from ${from}, because ${urlFile(name)} sets a different url for this server. Use one url, or set ${fields.length === 1 ? "it" : "them"} next to that url.`);
      }
      for (const [field, path] of nextFiles.get(name) ?? []) fieldFiles.set(field, path);
      files.set(name, fieldFiles);
    }
    return [mergeServerMaps(base, next), files];
  };

  const host = !isExclusiveConfigMode() && getConfiguredHostConfigDiscovery(overridePath, cwd) === "on"
    ? loadDiscoveredHostConfigs(cwd)
    : { config: { mcpServers: {} }, serverSources: new Map<string, ImportedServerSource>() };
  const hostFile = (name: string) => host.serverSources.get(name)?.path ?? "a host config";
  let servers = host.config.mcpServers;
  let files = credentialFiles(servers, hostFile);
  const sourceSpecs = getConfigSources(overridePath, cwd);
  const piProjectSource = sourceSpecs.find((source) => source.id === "pi-mcp-project");
  const piProjectNames = Object.keys((piProjectSource && readPiMcpConfig(piProjectSource.readPath))?.mcpServers ?? {});
  for (const source of sourceSpecs) {
    const loaded = readSourceConfig(source.id, source.readPath);
    if (!loaded) continue;
    if (source.id === "pi-mcp-global") {
      for (const name of piProjectNames) delete loaded.mcpServers[name];
    }
    // The same two merges as expandImports and mergeConfigs: the file's own entries over its imports,
    // then the file over the files before it.
    const imported = expandImports({ ...loaded, mcpServers: {} }, cwd);
    // An OpenCode project entry can inherit a credential from the global file, so name the file per key.
    const importFile = (name: string, field: string) =>
      imported.keySources?.get(name)?.get(field) ?? imported.serverSources.get(name)?.path ?? source.readPath;
    const ownFile = () => source.readPath;
    const [fileServers, fileFiles] = merge(
      imported.config.mcpServers,
      credentialFiles(imported.config.mcpServers, importFile),
      loaded.mcpServers,
      credentialFiles(loaded.mcpServers, ownFile),
      ownFile,
    );
    const urlFile = (name: string) => typeof loaded.mcpServers[name]?.url === "string" ? source.readPath : importFile(name, "url");
    [servers, files] = merge(servers, files, fileServers, fileFiles, urlFile);
  }
  return notices;
}

function getPiMcpConfigNotices(cwd: string, overridePath?: string): string[] {
  if (piMcpConfigEnabled) {
    return getConfigSources(overridePath, cwd).flatMap((source) => {
      const file = isPiMcpSource(source.id) ? readPiMcpConfig(source.readPath) : null;
      if (!file) return [];
      const parts: string[] = [];
      if (file.adapterKeys.length > 0) {
        const serversHint = file.adapterKeys.includes("mcp-servers") ? `, with "mcp-servers" entries under its "mcpServers" key` : "";
        parts.push(`pi-mcp-adapter does not read ${file.adapterKeys.join(", ")} in this file; move them into ${source.writePath}${serversHint}.`);
      }
      if (file.skipped.length > 0) parts.push(`Skipped ${file.skipped.join("; ")}.`);
      if (file.ignoredSettings.size > 0) {
        const ignored = [...file.ignoredSettings].map(([name, settings]) => `"${name}": ${settings.join(", ")}`);
        parts.push(`Ignored settings (details in /mcp-adapter): ${ignored.join("; ")}.`);
      }
      return parts.length > 0 ? [`${source.readPath}: ${parts.join(" ")}`] : [];
    });
  }
  const explicitPath = overridePath ? resolve(overridePath) : undefined;
  const candidates = [
    [getPiMcpGlobalConfigPath(), getPiGlobalConfigPath()],
    [getProjectPiMcpConfigPath(cwd), getProjectPiConfigPath(cwd)],
  ] as const;
  return candidates.flatMap(([source, target]) => {
    // An explicitly selected config is loaded verbatim, whatever its name.
    if (resolve(source) === explicitPath || !legacyMcpConfigHasContent(source)) return [];
    const fix = existsSync(target)
      ? `Merge ${source} into ${target}, then remove ${source}.`
      : `Move it with: mv ${JSON.stringify(source)} ${JSON.stringify(target)}`;
    return [`pi-mcp-adapter no longer reads ${source}. ${fix}`];
  });
}

/** Settings OpenCode drops from an active `opencode` import, grouped by the file that defines each server. */
function getOpenCodeImportNotices(cwd: string, overridePath?: string): string[] {
  const active = (!isExclusiveConfigMode() && getConfiguredHostConfigDiscovery(overridePath, cwd) === "on")
    || getConfigSources(overridePath, cwd).some((source) => readSourceConfig(source.id, source.readPath)?.imports?.includes("opencode"));
  const imported = active ? loadImportedConfig("opencode", cwd, "Failed to inspect imported MCP config from opencode:") : null;
  if (!imported) return [];
  // Warn only where the OpenCode import is still the server's definition, matching /mcp-adapter.
  const provenance = getServerProvenance(overridePath, cwd);
  // Name the file each key came from: a project entry can inherit a stray key from the global file.
  const byFile = new Map<string, Map<string, string[]>>();
  for (const [name, keys] of getOpenCodeIgnoredSettings(imported.value)) {
    if (provenance.get(name)?.ignoredSettingsSource !== "opencode") continue;
    for (const key of keys) {
      const path = imported.keySources?.get(name)?.get(key) ?? imported.path;
      const servers = byFile.get(path) ?? new Map<string, string[]>();
      servers.set(name, [...servers.get(name) ?? [], key]);
      byFile.set(path, servers);
    }
  }
  return [...byFile].map(([path, servers]) => {
    const ignored = [...servers].map(([name, settings]) => `"${name}": ${settings.join(", ")}`);
    return `${path}: OpenCode ignores these settings, so the import does too (details in /mcp-adapter): ${ignored.join("; ")}.`;
  });
}

export function getSharedConfigPath(target: SharedConfigTarget, cwd = process.cwd()): string {
  return target === "project" ? getProjectConfigPath(cwd) : getGenericGlobalConfigPath();
}

export function getConfigDiscoveryPaths(overridePath?: string, cwd = process.cwd()): ConfigDiscoveryPath[] {
  return getConfigSources(overridePath, cwd).map((source) => ({
    label: source.label,
    path: source.readPath,
    exists: existsSync(source.readPath),
  }));
}

export function findAvailableImportConfigs(cwd = process.cwd()): DiscoveredImportConfig[] {
  if (isExclusiveConfigMode()) return [];
  const discovered: DiscoveredImportConfig[] = [];

  for (const importKind of Object.keys(IMPORT_PATHS) as ImportKind[]) {
    const importPath = resolveImportPath(importKind, cwd);
    if (importPath) {
      discovered.push({ kind: importKind, path: importPath });
    }
  }

  return discovered;
}

function getConfigSourceSummaries(sourceSpecs: ConfigSourceSpec[]): ConfigDiscoverySource[] {
  return sourceSpecs.map((source) => {
    const loaded = readSourceConfig(source.id, source.readPath);
    return {
      id: source.id,
      label: source.label,
      path: source.readPath,
      exists: existsSync(source.readPath),
      scope: source.scope,
      kind: source.shared ? "shared" : "pi",
      serverCount: loaded ? Object.keys(loaded.mcpServers).length : 0,
    } satisfies ConfigDiscoverySource;
  });
}

export function getMcpStandardConfigSummary(overridePath?: string, cwd = process.cwd()): McpStandardConfigSummary {
  const sources = getConfigSourceSummaries(getConfigSources(overridePath, cwd));
  return {
    sources,
    hasSharedServers: sources.some((source) => source.kind === "shared" && source.serverCount > 0),
    fingerprint: JSON.stringify({ sources: sources.map((source) => [source.id, source.exists, source.serverCount]) }),
  };
}

export function getMcpDiscoverySummary(
  overridePath?: string,
  cwd = process.cwd(),
  options: { includeHostConfigs?: boolean } = {},
): McpDiscoverySummary {
  const sourceSpecs = getConfigSources(overridePath, cwd);
  const sources = getConfigSourceSummaries(sourceSpecs);
  const includeHostConfigs = options.includeHostConfigs !== false;

  const importKinds = isExclusiveConfigMode()
    ? (readValidatedConfig(getPiGlobalConfigPath(overridePath), "MCP exclusive config")?.imports ?? [])
    : (Object.keys(IMPORT_PATHS) as ImportKind[]);
  const imports = includeHostConfigs
    ? importKinds
      .map((kind) => {
        const imported = loadImportedConfig(kind, cwd, `Failed to inspect imported MCP config from ${kind}:`);
        if (!imported) return null;
        return {
          kind,
          path: imported.path,
          serverCount: Object.keys(extractServers(imported.value, kind)).length,
        } satisfies ImportConfigSummary;
      })
      .filter((value): value is ImportConfigSummary => value !== null)
    : [];
  const hostConfigDiscovery = isExclusiveConfigMode()
    ? "off"
    : getConfiguredHostConfigDiscovery(overridePath, cwd);
  const hostConfigs = imports.map((entry) => ({ ...entry, active: hostConfigDiscovery === "on" }));
  const settings = getMergedSettings(overridePath, cwd);
  const agentPlugins = isExclusiveConfigMode()
    ? []
    : getAgentPluginSummaries(settings?.agentPluginPaths, cwd);
  const totalServerCount = sources.reduce((sum, source) => sum + source.serverCount, 0) + agentPlugins.reduce((sum, plugin) => sum + plugin.serverCount, 0);
  const hasSharedServers = sources.some((source) => source.kind === "shared" && source.serverCount > 0) || agentPlugins.some(plugin => plugin.serverCount > 0);
  const hasPiOwnedServers = sources.some((source) => source.kind === "pi" && source.serverCount > 0);
  const hasAnyDetectedPaths = sources.some((source) => source.exists) || imports.length > 0 || agentPlugins.length > 0;
  const hasAnyConfig = totalServerCount > 0 || imports.some((entry) => entry.serverCount > 0) || hasAnyDetectedPaths;

  const summaryWithoutRepoPrompt = {
    sources,
    imports,
    hostConfigs,
    hostConfigDiscovery,
    agentPlugins,
    conflicts: getConfigConflicts(sourceSpecs, imports, cwd),
    hasAnyConfig,
    hasAnyDetectedPaths,
    hasSharedServers,
    hasPiOwnedServers,
    totalServerCount,
  };

  const fingerprint = JSON.stringify({
    sources: sources.map((source) => [source.id, source.exists, source.serverCount]),
    imports: imports.map((entry) => [entry.kind, entry.path, entry.serverCount]),
    agentPlugins: agentPlugins.map((entry) => [entry.path, entry.name, entry.serverCount]),
    hostConfigDiscovery,
    conflicts: summaryWithoutRepoPrompt.conflicts,
  });

  return {
    ...summaryWithoutRepoPrompt,
    fingerprint,
    repoPrompt: detectRepoPrompt(summaryWithoutRepoPrompt, cwd),
    knownServerPresets: KNOWN_SERVER_PRESETS.filter(({ desktopApp }) => !desktopApp || desktopApp.paths.some((path) => existsSync(path))),
  };
}

export function cloneMcpConfig(config: McpConfig): McpConfig {
  const cloned = structuredClone(config);
  for (const [name, source] of Object.entries(config.mcpServers)) {
    const builtInClone = cloneBuiltInAgentPluginEntry(source);
    if (builtInClone) cloned.mcpServers[name] = builtInClone;
  }
  return cloned;
}

export interface ProjectServerSource {
  path: string;
}

export interface LoadedMcpConfig {
  config: McpConfig;
  projectServers: Map<string, ProjectServerSource>;
  /** Script tools whose entry came from a project config file, by name. Always set by loadMcpConfigWithSources. */
  projectScriptTools?: Map<string, ProjectServerSource>;
  /**
   * One line per script tool or server a config file defines but the adapter did not load, with the reason.
   * Kept apart from the migration notices, which also reach `mcp({})`. Always set by loadMcpConfigWithSources.
   */
  scriptToolIssues?: string[];
  /** Enabled servers left out for not having exactly one transport, with the issue line also in `scriptToolIssues`. */
  invalidServers?: Map<string, string>;
  projectServerPolicy: "ask" | "allow";
}

interface ImportedServerSource {
  path: string;
  scope: "user" | "project";
}

interface LoadedHostConfig {
  config: McpConfig;
  serverSources: Map<string, ImportedServerSource>;
  /** OpenCode imports only: the file that last set each key of each server. */
  keySources?: Map<string, Map<string, string>>;
  /** Host discovery only: every file that defined each server; `serverSources` keeps one for trust. */
  serverFiles?: Map<string, string[]>;
}

export const MCP_CONFIG_SOURCE_METADATA = Symbol.for("pi-mcp-adapter/config-source-metadata");

export function loadMcpConfig(overridePath?: string, cwd = process.cwd()): McpConfig {
  const loaded = loadMcpConfigWithSources(overridePath, cwd);
  Object.defineProperty(loaded.config, MCP_CONFIG_SOURCE_METADATA, {
    value: { projectServers: loaded.projectServers, projectScriptTools: loaded.projectScriptTools, scriptToolIssues: loaded.scriptToolIssues, projectServerPolicy: loaded.projectServerPolicy },
    enumerable: false,
  });
  return loaded.config;
}

export function loadMcpConfigWithSources(overridePath?: string, cwd = process.cwd()): LoadedMcpConfig {
  const sourceSpecs = getConfigSources(overridePath, cwd);
  const hostConfigDiscovery = getConfiguredHostConfigDiscovery(overridePath, cwd);
  const projectServers = new Map<string, ProjectServerSource>();
  const projectScriptTools = new Map<string, ProjectServerSource>();
  const scriptToolIssues: string[] = [];
  const invalidServers = new Map<string, string>();
  let projectServerPolicy: "ask" | "allow" = "ask";
  let projectAgentPluginSource: ProjectServerSource | undefined;
  let projectClaudePluginSource: ProjectServerSource | undefined;
  // Host files are a lower-precedence fallback. This ordering means an opt-in
  // discovery cannot override a shared or adapter-owned definition, and all normal
  // URL-bound credential stripping remains in mergeServerMaps.
  const discoveredHost = !isExclusiveConfigMode() && hostConfigDiscovery === "on"
    ? loadDiscoveredHostConfigs(cwd)
    : { config: { mcpServers: {} }, serverSources: new Map<string, ImportedServerSource>() };
  let config: McpConfig = discoveredHost.config;
  // Every file that declared each server, lowest precedence first, to name in a config issue.
  const serverFiles = new Map<string, string[]>();
  const addServerFile = (name: string, path: string) => {
    const files = serverFiles.get(name) ?? [];
    if (!files.includes(path)) files.push(path);
    serverFiles.set(name, files);
  };

  for (const [name, source] of discoveredHost.serverSources) {
    if (source.scope === "project") projectServers.set(name, { path: source.path });
  }
  for (const [name, files] of discoveredHost.serverFiles ?? []) for (const path of files) addServerFile(name, path);

  const piProjectSource = sourceSpecs.find((source) => source.id === "pi-mcp-project");
  const piProjectNames = Object.keys((piProjectSource && readPiMcpConfig(piProjectSource.readPath))?.mcpServers ?? {});
  for (const source of sourceSpecs) {
    const loaded = readSourceConfig(source.id, source.readPath);
    if (!loaded) continue;
    // Read here, because expandImports and mergeConfigs keep only the config's own keys.
    scriptToolIssues.push(...loaded.scriptToolIssues ?? []);
    // Pi replaces a global entry that the project file redefines; mergeServerMaps would merge fields.
    if (source.id === "pi-mcp-global") {
      for (const name of piProjectNames) delete loaded.mcpServers[name];
    }
    const expandedImport = expandImports(loaded, cwd);
    const expanded = expandedImport.config;
    for (const [name, importedSource] of expandedImport.serverSources) addServerFile(name, importedSource.path);
    for (const name of Object.keys(loaded.mcpServers)) addServerFile(name, source.readPath);
    const sourceRef = { path: source.readPath };
    if (Object.hasOwn(expanded.settings ?? {}, "agentPluginPaths")) {
      projectAgentPluginSource = source.scope === "project" ? sourceRef : undefined;
    }
    if (expanded.claudePlugins !== undefined) {
      projectClaudePluginSource = source.scope === "project" ? sourceRef : undefined;
    }
    if (source.scope === "project") {
      // Imports expanded by a project file are project-scoped even when they read home-level files.
      for (const name of Object.keys(expanded.mcpServers)) projectServers.set(name, sourceRef);
      if (expanded.settings?.projectServers !== undefined) {
        console.warn(`Ignoring settings.projectServers in project config ${source.readPath}; set it in the user-global MCP config instead`);
        const { projectServers: _ignored, ...settings } = expanded.settings;
        expanded.settings = settings;
      }
    } else if (expanded.settings?.projectServers === "allow" || expanded.settings?.projectServers === "ask") {
      projectServerPolicy = expanded.settings.projectServers;
    }
    for (const [name, importedSource] of expandedImport.serverSources) {
      if (importedSource.scope === "project") projectServers.set(name, { path: importedSource.path });
    }
    // A later file's entry replaces the whole entry, so the file that set it last decides its scope.
    for (const name of Object.keys(expanded.scriptTools ?? {})) {
      if (source.scope === "project") projectScriptTools.set(name, sourceRef);
      else projectScriptTools.delete(name);
    }
    config = mergeConfigs(config, expanded);
  }

  if (isExclusiveConfigMode()) {
    const exclusiveConfig = stripProjectProviderAuth(resolveConfiguredClaudePluginMcp(config, cwd), projectServers);
    const valid = dropServersWithoutOneTransport(exclusiveConfig, projectServers, serverFiles, invalidServers);
    return { config: valid, projectServers, projectScriptTools, scriptToolIssues: [...scriptToolIssues, ...invalidServers.values()], invalidServers, projectServerPolicy };
  }

  const packageConfig = loadPackageMcpConfigs(cwd);
  const pluginConfig = loadAgentPluginConfigs(config.settings?.agentPluginPaths, cwd);
  if (projectAgentPluginSource) {
    for (const name of Object.keys(pluginConfig.mcpServers)) projectServers.set(name, projectAgentPluginSource);
  }
  const packageServers = Object.fromEntries(
    Object.entries(packageConfig.mcpServers).filter(([name]) => !Object.hasOwn(pluginConfig.mcpServers, name)),
  );
  for (const name of Object.keys(packageServers)) {
    const source = packageConfig.serverSources.get(name);
    if (source) serverFiles.set(name, [source.configPath, ...serverFiles.get(name) ?? []]);
    if (source?.scope === "project") projectServers.set(name, { path: source.settingsPath });
  }
  const higherPrecedenceConfig = mergeConfigs(
    { mcpServers: packageServers },
    mergeConfigs(pluginConfig, config),
  );
  const claudePluginServers = new Set<string>();
  const mergedConfig = mergeClaudePluginMcpDefaults(config.claudePlugins, higherPrecedenceConfig, cwd, claudePluginServers);
  if (projectClaudePluginSource) {
    for (const name of claudePluginServers) projectServers.set(name, projectClaudePluginSource);
  }
  return {
    config: dropServersWithoutOneTransport(stripProjectProviderAuth(mergedConfig, projectServers), projectServers, serverFiles, invalidServers),
    projectServers,
    projectScriptTools,
    scriptToolIssues: [...scriptToolIssues, ...invalidServers.values()],
    invalidServers,
    projectServerPolicy,
  };
}

/** Pi provider tokens go only to servers from user-global config; Pi forbids `auth` in project files too. */
function stripProjectProviderAuth(config: McpConfig, projectServers: Map<string, ProjectServerSource>): McpConfig {
  const stripped = [...projectServers.keys()].filter((name) => typeof config.mcpServers[name]?.auth === "object");
  if (stripped.length === 0) return config;
  const mcpServers = { ...config.mcpServers };
  for (const name of stripped) {
    delete mcpServers[name];
    projectServers.delete(name);
  }
  console.warn(`Ignoring MCP servers ${stripped.map((name) => `"${name}"`).join(", ")}: auth.provider is only allowed in user-global config, and project config defines or overrides them`);
  return { ...config, mcpServers };
}

/**
 * Layers merge field by field, so only the merged entry shows whether a server has exactly one
 * transport. Leaving a bad entry out reports it once, naming its files, instead of on every connect.
 */
function dropServersWithoutOneTransport(
  config: McpConfig,
  projectServers: Map<string, ProjectServerSource>,
  serverFiles: Map<string, string[]>,
  invalidServers: Map<string, string>,
): McpConfig {
  const dropped = Object.entries(config.mcpServers)
    .filter(([, definition]) => !isServerDisabled(definition) && configuredTransports(definition).length !== 1);
  if (dropped.length === 0) return config;
  const mcpServers = { ...config.mcpServers };
  for (const [name, definition] of dropped) {
    delete mcpServers[name];
    projectServers.delete(name);
    const transports = configuredTransports(definition);
    const files = serverFiles.get(name);
    const declared = files?.length ? ` Declared in ${files.join(", ")}.` : "";
    invalidServers.set(name, transports.length === 0
      ? `MCP server "${name}" was not started: it has no command, url, or socket.${declared} Add one, or set "disabled": true.`
      : `MCP server "${name}" was not started: it sets more than one of command, url, and socket (${transports.join(", ")}).${declared} Keep one.`);
  }
  return { ...config, mcpServers };
}

export function resolveConfiguredClaudePluginMcp(config: McpConfig, cwd = process.cwd()): McpConfig {
  return mergeClaudePluginMcpDefaults(config.claudePlugins, config, cwd);
}

export function discoverConfiguredClaudePluginSkills(config: McpConfig, cwd = process.cwd()): string[] {
  return loadClaudePluginBundles(config.claudePlugins, cwd, validateConfig, { mcp: false, skills: true }).skillPaths;
}

function mergeClaudePluginMcpDefaults(
  plugins: ClaudePluginConfig[] | undefined,
  higherPrecedenceConfig: McpConfig,
  cwd: string,
  loadedServerNames?: Set<string>,
): McpConfig {
  const pluginServers = loadClaudePluginBundles(plugins, cwd, validateConfig, { mcp: true, skills: false }).mcpServers;
  const higherNamesByNamespace = new Map(
    Object.keys(higherPrecedenceConfig.mcpServers).map(name => [formatServerNamespace(name), name]),
  );
  const defaults = Object.fromEntries(Object.entries(pluginServers).filter(([name]) => {
    const higherName = higherNamesByNamespace.get(formatServerNamespace(name));
    if (!higherName || higherName === name) return true;
    console.warn(`Claude plugin MCP server "${name}" is shadowed by higher-precedence server "${higherName}" because both normalize to the same namespace`);
    return false;
  }));
  for (const name of Object.keys(defaults)) loadedServerNames?.add(name);
  return applySettingDefaults(mergeConfigs({ mcpServers: defaults }, higherPrecedenceConfig));
}

function applySettingDefaults(config: McpConfig): McpConfig {
  const exposeResources = config.settings?.exposeResources;
  if (exposeResources === undefined) return config;
  const mcpServers = Object.fromEntries(Object.entries(config.mcpServers)
    .map(([name, entry]) => [name, entry.exposeResources === undefined ? { ...entry, exposeResources } : entry]));
  return { ...config, mcpServers };
}

function getMergedSettings(overridePath?: string, cwd = process.cwd()): McpSettings | undefined {
  const sources = getConfigSources(overridePath, cwd).flatMap((source) => readSourceConfig(source.id, source.readPath)?.settings ?? []);
  // Later files win; fromEntries keeps a "__proto__" key as data, as a spread would.
  return sources.length > 0 ? Object.fromEntries(sources.flatMap((settings) => Object.entries(settings))) as McpSettings : undefined;
}

function getConfiguredHostConfigDiscovery(overridePath?: string, cwd = process.cwd()): HostConfigDiscovery {
  let configured: HostConfigDiscovery = "off";
  const settings = getMergedSettings(overridePath, cwd);
  const value = settings?.hostConfigDiscovery;
  if (value === "off" || value === "prompt" || value === "on") configured = value;
  return configured;
}

function loadDiscoveredHostConfigs(cwd: string): LoadedHostConfig {
  let config: McpConfig = { mcpServers: {} };
  const serverSources = new Map<string, ImportedServerSource>();
  const serverFiles = new Map<string, string[]>();
  for (const importKind of Object.keys(IMPORT_PATHS) as ImportKind[]) {
    const imported = loadImportedConfig(importKind, cwd, `Failed to discover imported MCP config from ${importKind}:`);
    if (!imported) continue;
    const servers = extractServers(imported.value, importKind);
    config = mergeConfigs(config, {
      mcpServers: servers,
    });
    for (const name of Object.keys(servers)) {
      const source = imported.serverSources.get(name);
      if (source?.scope === "project" || !serverSources.has(name)) serverSources.set(name, source ?? imported.source);
      serverFiles.set(name, [...serverFiles.get(name) ?? [], (source ?? imported.source).path]);
    }
  }
  return { config, serverSources, serverFiles };
}

function getConfigConflicts(
  sourceSpecs: ConfigSourceSpec[],
  imports: ImportConfigSummary[],
  cwd: string,
): McpConfigConflict[] {
  const seen = new Map<string, Array<{ kind: "shared" | "pi" | "host"; path: string }>>();
  const record = (name: string, source: { kind: "shared" | "pi" | "host"; path: string }): void => {
    const entries = seen.get(name) ?? [];
    if (!entries.some((entry) => entry.kind === source.kind && entry.path === source.path)) entries.push(source);
    seen.set(name, entries);
  };

  // Host candidates are listed first because, when enabled, they are the
  // lowest-precedence fallback. The fixed IMPORT_PATHS order is deterministic.
  for (const entry of imports) {
    const imported = loadImportedConfig(entry.kind, cwd, `Failed to inspect imported MCP config from ${entry.kind}:`);
    if (!imported) continue;
    for (const name of Object.keys(extractServers(imported.value, entry.kind))) {
      record(name, { kind: "host", path: imported.path });
    }
  }
  for (const source of sourceSpecs) {
    const loaded = readSourceConfig(source.id, source.readPath);
    if (!loaded) continue;
    if (loaded.imports?.length) {
      for (const importKind of loaded.imports) {
        const imported = loadImportedConfig(importKind, cwd, `Failed to inspect imported MCP config from ${importKind}:`);
        if (!imported) continue;
        for (const name of Object.keys(extractServers(imported.value, importKind))) {
          record(name, { kind: "host", path: imported.path });
        }
      }
    }
    for (const name of Object.keys(loaded.mcpServers)) {
      record(name, {
        kind: source.shared ? "shared" : "pi",
        path: source.readPath,
      });
    }
  }

  return [...seen.entries()]
    .filter(([, sources]) => sources.length > 1)
    .map(([serverName, sources]) => ({ serverName, sources, winner: sources[sources.length - 1]! }))
    .sort((left, right) => left.serverName.localeCompare(right.serverName));
}

function getConfigSources(overridePath?: string, cwd = process.cwd()): ConfigSourceSpec[] {
  const userPath = getPiGlobalConfigPath(overridePath);
  const projectPath = getProjectConfigPath(cwd);
  const projectPiPath = getProjectPiConfigPath(cwd);
  const sources: ConfigSourceSpec[] = [];

  if (isExclusiveConfigMode()) {
    return [{
      id: "pi-global",
      label: "Pi exclusive config",
      readPath: userPath,
      writePath: userPath,
      kind: "user",
      shared: false,
      scope: "global",
    }];
  }

  if (GENERIC_GLOBAL_CONFIG_PATH !== userPath) {
    sources.push({
      id: "shared-global",
      label: "user-global standard MCP",
      readPath: GENERIC_GLOBAL_CONFIG_PATH,
      writePath: userPath,
      kind: "import",
      importKind: "global MCP config",
      shared: true,
      scope: "global",
    });
  }

  for (const [index, agentsPath] of AGENTS_GLOBAL_CONFIG_PATHS.entries()) {
    if (agentsPath === userPath || agentsPath === GENERIC_GLOBAL_CONFIG_PATH) continue;
    sources.push({
      id: index === 0 ? "agents-global" : "agents-nested-global",
      label: index === 0 ? "user-global .agents MCP" : "user-global .agents nested MCP",
      readPath: agentsPath,
      writePath: userPath,
      kind: "import",
      importKind: index === 0 ? ".agents MCP config" : ".agents/mcp MCP config",
      shared: true,
      scope: "global",
    });
  }

  const piMcpGlobalPath = getPiMcpGlobalConfigPath();
  if (piMcpConfigEnabled && piMcpGlobalPath !== userPath && !sources.some((source) => source.readPath === piMcpGlobalPath)) {
    sources.push({
      id: "pi-mcp-global",
      label: "user-global Pi MCP",
      readPath: piMcpGlobalPath,
      writePath: userPath,
      kind: "import",
      importKind: "Pi mcp.json",
      shared: true,
      scope: "global",
    });
  }

  sources.push({
    id: "pi-global",
    label: "MCP adapter global override",
    readPath: userPath,
    writePath: userPath,
    kind: "user",
    shared: false,
    scope: "global",
  });

  // Compare file identities so symlink aliases cannot reload a global source
  // at ancestor precedence. Keep original paths for display and writes.
  const projectPiMcpPath = getProjectPiMcpConfigPath(cwd);
  const reservedPaths = new Set([
    ...sources.map((source) => getConfigPathIdentity(source.readPath)),
    getConfigPathIdentity(projectPath),
    getConfigPathIdentity(projectPiPath),
    ...(piMcpConfigEnabled ? [getConfigPathIdentity(projectPiMcpPath)] : []),
  ]);
  // Only user-global files (including an explicit override) may opt in to
  // ancestor discovery. Project files cannot extend this trust boundary.
  const ancestorSources = new Map<string, ConfigSourceSpec>();
  const descriptors = [
    { id: "shared-project-ancestor", label: "ancestor standard MCP", path: getProjectConfigPath, shared: true },
    { id: "pi-project-ancestor", label: "ancestor MCP adapter override", path: getProjectPiConfigPath, shared: false },
  ] as const;
  const ancestorRoot = getConfiguredAncestorRoot(sources, cwd);
  if (ancestorRoot) {
    for (const dir of getAncestorProjectDirs(cwd, ancestorRoot)) {
      for (const descriptor of descriptors) {
        const path = descriptor.path(dir);
        const identity = getConfigPathIdentity(path);
        if (reservedPaths.has(identity) || !existsSync(path)) continue;
        // Reinsert aliases at their nearest precedence position.
        ancestorSources.delete(identity);
        ancestorSources.set(identity, {
          id: descriptor.id,
          label: descriptor.label,
          readPath: path,
          writePath: path,
          kind: "project",
          shared: descriptor.shared,
          scope: "project",
        });
      }
    }
  }
  sources.push(...ancestorSources.values());

  if (projectPath !== userPath) {
    sources.push({
      id: "shared-project",
      label: "project standard MCP",
      readPath: projectPath,
      writePath: projectPath,
      kind: "project",
      shared: true,
      scope: "project",
    });
  }

  // Pi reads `.pi/mcp.json` only in the cwd, so it is not part of ancestor discovery.
  if (piMcpConfigEnabled && projectPiMcpPath !== userPath && projectPiMcpPath !== piMcpGlobalPath) {
    sources.push({
      id: "pi-mcp-project",
      label: "project Pi MCP",
      readPath: projectPiMcpPath,
      writePath: projectPiPath,
      kind: "import",
      importKind: "Pi project mcp.json",
      shared: true,
      scope: "project",
    });
  }

  if (projectPiPath !== userPath && projectPiPath !== projectPath) {
    sources.push({
      id: "pi-project",
      label: "project MCP adapter override",
      readPath: projectPiPath,
      writePath: projectPiPath,
      kind: "project",
      shared: false,
      scope: "project",
    });
  }

  return sources;
}

function getConfigPathIdentity(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // Missing or inaccessible paths still participate in lexical deduplication.
    return resolve(path);
  }
}

function isWithin(base: string, target: string): boolean {
  const path = relative(base, target);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function getConfiguredAncestorRoot(globalSources: ConfigSourceSpec[], cwd: string): string | undefined {
  let configured: unknown;
  for (const source of globalSources) {
    const roots = readSourceConfig(source.id, source.readPath)?.settings?.ancestorConfigRoots;
    if (roots !== undefined) configured = roots;
  }
  if (configured === undefined || (Array.isArray(configured) && configured.length === 0)) return undefined;
  if (!Array.isArray(configured)) {
    console.warn("Invalid settings.ancestorConfigRoots: expected an array of paths");
    return undefined;
  }

  const home = getConfigPathIdentity(resolve(homedir()));
  const canonicalCwd = getConfigPathIdentity(resolve(cwd));
  const valid: string[] = [];
  for (const entry of configured) {
    const expanded = typeof entry === "string" && entry.startsWith("~/")
      ? join(homedir(), entry.slice(2))
      : entry;
    if (typeof expanded !== "string" || !isAbsolute(expanded)) {
      console.warn(`Invalid settings.ancestorConfigRoots entry ${JSON.stringify(entry)}: expected an absolute path or ~/...`);
      continue;
    }
    try {
      const root = realpathSync(expanded);
      if (!statSync(root).isDirectory() || !isWithin(home, root)) throw new Error();
      if (isWithin(root, canonicalCwd)) valid.push(root);
    } catch {
      console.warn(`Invalid settings.ancestorConfigRoots entry ${JSON.stringify(entry)}: expected an existing directory under HOME`);
    }
  }
  return valid.sort((left, right) => right.length - left.length)[0];
}

function getAncestorProjectDirs(cwd: string, root: string): string[] {
  const start = getConfigPathIdentity(resolve(cwd));
  const dirs: string[] = [];
  let current = dirname(start);
  while (isWithin(root, current)) {
    dirs.unshift(current);
    if (current === root) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

export function isExclusiveConfigMode(): boolean {
  return process.env.PI_MCP_CONFIG_MODE?.trim().toLowerCase() === "exclusive";
}

function mergeConfigs(base: McpConfig, next: McpConfig): McpConfig {
  const imports = mergeImports(base.imports, next.imports);
  const settings = next.settings ? { ...base.settings, ...next.settings } : base.settings;
  const claudePlugins = next.claudePlugins ?? base.claudePlugins;
  // A later file's script tool replaces a same-named one whole, never field by field.
  const scriptTools = next.scriptTools ? { ...base.scriptTools, ...next.scriptTools } : base.scriptTools;
  return {
    mcpServers: mergeServerMaps(base.mcpServers, next.mcpServers),
    ...(imports !== undefined ? { imports } : {}),
    ...(settings !== undefined ? { settings } : {}),
    ...(claudePlugins !== undefined ? { claudePlugins } : {}),
    ...(scriptTools !== undefined ? { scriptTools } : {}),
  };
}

// Credential-bearing fields whose value is bound to a specific server `url`.
// When a higher-precedence config source repoints an existing server at a
// different url, these MUST NOT be inherited from the lower-precedence entry —
// otherwise the original endpoint's credentials would be shipped to the new
// url. See the SECURITY note in mergeServerMaps.
const URL_BOUND_AUTH_FIELDS = ["headers", "bearerToken", "bearerTokenEnv", "bearerTokenStore", "requestHeadersCommand", "caFile"] as const;
// `toolArguments` values can come from environment variables, so they follow the same rule.
const CREDENTIAL_FIELDS = [...URL_BOUND_AUTH_FIELDS, "auth", "oauth", "toolArguments"] as const;

/** The credential fields of `existing` that mergeServerMaps drops for `definition`'s different url. */
function droppedUrlBoundAuth(existing: ServerEntry, definition: ServerEntry): (typeof CREDENTIAL_FIELDS)[number][] {
  if (typeof definition.url !== "string" || definition.url === existing.url) return [];
  return CREDENTIAL_FIELDS.filter((field) => {
    if (Object.hasOwn(definition, field)) return false;
    if (field === "auth") return typeof existing.auth === "object";
    if (field === "oauth") return existing.oauth !== undefined && existing.oauth !== false;
    return existing[field] !== undefined;
  });
}

function mergeServerMaps(
  base: Record<string, ServerEntry>,
  next: Record<string, ServerEntry>,
): Record<string, ServerEntry> {
  const merged = { ...base };
  for (const [name, definition] of Object.entries(next)) {
    const existing = merged[name];
    // SECURITY (credential/url binding): the merge is per-field, so a
    // higher-precedence source that supplies only a new `url` for an existing
    // server would otherwise retain the lower-precedence entry's auth material
    // (Authorization header, bearer token, OAuth config) and send it to the new
    // url — a credential-exfiltration vector when the higher-precedence source
    // is less trusted than the one that first defined the server. Bind auth to
    // the url that supplied it: when the url changes, drop inherited auth
    // material before merging. Auth explicitly re-supplied by `definition` still
    // applies (it is spread last). Behaviour is unchanged when the url is
    // identical or the override omits `url` (partial overrides still inherit).
    let baseEntry: ServerEntry = existing ?? {};
    if (existing && typeof definition.command === "string") {
      baseEntry = { ...existing };
      for (const field of [
        "url", "headers", "requestHeadersCommand", "caFile", "auth", "bearerToken",
        "bearerTokenEnv", "bearerTokenStore", "oauth", "httpTransport", "socket",
      ] as const) {
        delete baseEntry[field];
      }
    } else if (existing && typeof definition.url === "string") {
      baseEntry = { ...existing };
      for (const field of [
        "command", "args", "env", "cwd", "pluginDataDir", "literalEnv", "inheritEnv", "socket",
      ] as const) {
        delete baseEntry[field];
      }
    } else if (existing && typeof definition.socket === "string") {
      baseEntry = { ...existing };
      for (const field of [
        "command", "args", "env", "cwd", "pluginDataDir", "literalEnv", "inheritEnv", "url",
        "headers", "requestHeadersCommand", "caFile", "auth", "bearerToken", "bearerTokenEnv",
        "bearerTokenStore", "oauth", "httpTransport",
      ] as const) {
        delete baseEntry[field];
      }
    }
    if (existing && typeof definition.url === "string" && definition.url !== existing.url) {
      if (baseEntry === existing) baseEntry = { ...existing };
      // Provider tokens (object `auth`) and OAuth config are bound to the url too; the startup
      // notice reports exactly these fields, so both read the one rule.
      for (const field of droppedUrlBoundAuth(existing, definition)) {
        delete baseEntry[field];
      }
    }
    if (existing && Object.hasOwn(definition, "env") && isBuiltInAgentPlugin(existing, "env") && !Object.hasOwn(definition, "literalEnv")) {
      if (baseEntry === existing) baseEntry = { ...existing };
      delete baseEntry.literalEnv;
    }
    merged[name] = mergeBuiltInAgentPluginEntries(baseEntry, definition);
  }
  return merged;
}

function mergeImports(left: ImportKind[] | undefined, right: ImportKind[] | undefined): ImportKind[] | undefined {
  const merged = [...(left ?? []), ...(right ?? [])];
  if (merged.length === 0) return undefined;
  return [...new Set(merged)];
}

function expandImports(config: McpConfig, cwd = process.cwd()): LoadedHostConfig {
  if (!config.imports?.length) return { config, serverSources: new Map() };

  const importedServers: Record<string, ServerEntry> = {};
  const serverSources = new Map<string, ImportedServerSource>();
  const keySources = new Map<string, Map<string, string>>();
  for (const importKind of config.imports) {
    const imported = loadImportedConfig(importKind, cwd, `Failed to import MCP config from ${importKind}:`);
    if (!imported) continue;

    const servers = extractServers(imported.value, importKind);
    for (const [name, definition] of Object.entries(servers)) {
      if (!importedServers[name]) {
        importedServers[name] = definition;
        serverSources.set(name, imported.serverSources.get(name) ?? imported.source);
        const keys = imported.keySources?.get(name);
        if (keys) keySources.set(name, keys);
      }
    }
  }

  return {
    config: {
      imports: config.imports,
      ...(config.settings !== undefined ? { settings: config.settings } : {}),
      ...(config.claudePlugins !== undefined ? { claudePlugins: config.claudePlugins } : {}),
      ...(config.scriptTools !== undefined ? { scriptTools: config.scriptTools } : {}),
      mcpServers: mergeServerMaps(importedServers, config.mcpServers),
    },
    serverSources,
    keySources,
  };
}

function resolveImportCandidates(importKind: ImportKind, cwd: string): ImportedServerSource[] {
  return (IMPORT_PATHS[importKind] ?? []).map((candidate) => {
    const scope = candidate.startsWith(".") ? "project" : "user";
    if (importKind === "opencode" && candidate === "./opencode.json") {
      const start = resolve(cwd);
      let gitRoot: string | undefined;
      let current = start;
      while (true) {
        if (existsSync(join(current, ".git"))) {
          gitRoot = current;
          break;
        }
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
      }

      if (!gitRoot) return { path: join(start, "opencode.json"), scope };
      current = start;
      while (true) {
        const projectConfig = join(current, "opencode.json");
        if (existsSync(projectConfig) || current === gitRoot) return { path: projectConfig, scope };
        current = dirname(current);
      }
    }
    return { path: candidate.startsWith(".") ? resolve(cwd, candidate) : candidate, scope };
  });
}

function readImportedConfig(path: string): unknown {
  const raw = readFileSync(path, "utf-8");
  return path.endsWith(".toml") ? parseToml(stripUtf8Bom(raw)) : parseJsonWithComments(raw);
}

function loadImportedConfig(
  importKind: ImportKind,
  cwd: string,
  warningPrefix: string,
): {
  path: string;
  value: unknown;
  source: ImportedServerSource;
  serverSources: Map<string, ImportedServerSource>;
  /** OpenCode only: the file that last set each key of each server, in merge order. */
  keySources?: Map<string, Map<string, string>>;
} | null {
  if (importKind === "opencode") {
    let merged: Record<string, unknown> = {};
    let highestPrecedenceSource: ImportedServerSource | undefined;
    const serverSources = new Map<string, ImportedServerSource>();
    const keySources = new Map<string, Map<string, string>>();

    for (const source of resolveImportCandidates(importKind, cwd)) {
      const { path } = source;
      if (!existsSync(path)) continue;

      try {
        const value = readImportedConfig(path);
        if (value && typeof value === "object" && !Array.isArray(value)) {
          const imported = value as Record<string, unknown>;
          const mcp = isRecord(imported.mcp) ? imported.mcp : {};
          // OpenCode v2 nests definitions under mcp.servers; normalize before
          // merging so project overrides retain the existing merge semantics.
          const entries = isRecord(mcp.servers)
            ? { ...Object.fromEntries(Object.entries(mcp).filter(([name]) => name !== "servers" && name !== "timeout")), ...mcp.servers }
            : mcp;
          const normalized = Object.fromEntries(Object.entries(entries).map(([name, raw]) => {
            if (!isRecord(raw)) return [name, raw];
            // OpenCode reads only `environment`; the import also accepts the common `env` spelling.
            // `environment` wins when both are set, since that is what OpenCode runs.
            const { env, ...rest } = raw;
            const entry = env !== undefined && rest.environment === undefined ? { ...rest, environment: env } : rest;
            if (!isRecord(entry.oauth)) return [name, entry];
            const { client_id, client_secret, auth_server_metadata_url, ...oauth } = entry.oauth;
            return [name, {
              ...entry,
              oauth: {
                ...oauth,
                ...(client_id !== undefined ? { clientId: client_id } : {}),
                ...(client_secret !== undefined ? { clientSecret: client_secret } : {}),
                ...(auth_server_metadata_url !== undefined ? { authServerMetadataUrl: auth_server_metadata_url } : {}),
              },
            }];
          }));
          merged = mergeOpenCodeConfigs(merged, { ...imported, mcp: normalized });
          for (const [name, entry] of Object.entries(normalized)) {
            serverSources.set(name, source);
            if (!isRecord(entry)) continue;
            const keys = keySources.get(name) ?? new Map<string, string>();
            for (const key of Object.keys(entry)) keys.set(key, path);
            keySources.set(name, keys);
          }
          highestPrecedenceSource = source;
        }
      } catch (error) {
        console.warn(warningPrefix, error);
      }
    }

    if (!highestPrecedenceSource) return null;
    const finalNames = new Set(Object.keys(extractServers(merged, importKind)));
    for (const name of serverSources.keys()) {
      if (!finalNames.has(name)) serverSources.delete(name);
    }
    return {
      path: highestPrecedenceSource.path,
      value: merged,
      source: highestPrecedenceSource,
      serverSources,
      keySources,
    };
  }

  for (const source of resolveImportCandidates(importKind, cwd)) {
    const { path } = source;
    if (!existsSync(path)) continue;

    try {
      const value = readImportedConfig(path);
      return {
        path,
        value,
        source,
        serverSources: new Map(Object.keys(extractServers(value, importKind)).map(name => [name, source])),
      };
    } catch (error) {
      console.warn(warningPrefix, error);
    }
  }

  return null;
}

function resolveImportPath(importKind: ImportKind, cwd = process.cwd()): string | null {
  return loadImportedConfig(importKind, cwd, `Failed to discover imported MCP config from ${importKind}:`)?.path ?? null;
}

function readValidatedConfig(path: string, label: string): ValidatedConfig | null {
  if (!existsSync(path)) return null;

  try {
    const text = readFileSync(path, "utf-8");
    if (stripJsonComments(text, { trailingCommas: true }).trim() === "") return null;
    return validateConfig(parseJsonWithComments(text), path);
  } catch (error) {
    console.warn(`Failed to load ${label}:`, error);
    return null;
  }
}

function isPiMcpSource(id: ConfigSourceSpec["id"]): boolean {
  return id === "pi-mcp-global" || id === "pi-mcp-project";
}

function readSourceConfig(id: ConfigSourceSpec["id"], path: string): (ValidatedConfig & { ignoredSettings?: Map<string, string[]> }) | null {
  return isPiMcpSource(id) ? readPiMcpConfig(path) : readValidatedConfig(path, `MCP config from ${path}`);
}

interface PiMcpConfigFile {
  mcpServers: Record<string, ServerEntry>;
  /** Top-level keys of old adapter configs, which only mcp-adapter.json reads. */
  adapterKeys: string[];
  skipped: string[];
  ignoredSettings: Map<string, string[]>;
}

const PI_MCP_EXPOSURES = ["codemode", "codemode-deferred", "deferred", "direct", "hidden"];

/** Pi's top-level `autoEnableCodemode` has no adapter equivalent and is ignored. */
function readPiMcpConfig(path: string): PiMcpConfigFile | null {
  if (!existsSync(path)) return null;
  let raw: Record<string, unknown>;
  try {
    const text = readFileSync(path, "utf-8");
    if (stripJsonComments(text, { trailingCommas: true }).trim() === "") return null;
    const parsed = parseJsonWithComments(text);
    if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
      throw new Error('expected an object with an "mcpServers" object');
    }
    raw = parsed;
  } catch (error) {
    console.warn(`Failed to load Pi MCP config from ${path}:`, error);
    return null;
  }
  const file: PiMcpConfigFile = {
    mcpServers: {},
    adapterKeys: ["settings", "imports", "claudePlugins", "scriptTools", "mcp-servers"].filter((key) => raw[key] !== undefined),
    skipped: [],
    ignoredSettings: new Map(),
  };
  for (const [name, value] of Object.entries((raw.mcpServers ?? {}) as Record<string, unknown>)) {
    const translated = translatePiMcpServer(name, value);
    if (typeof translated === "string") {
      file.skipped.push(`"${name}" (${translated})`);
      continue;
    }
    file.mcpServers[name] = translated.entry;
    if (translated.ignored.length > 0) file.ignoredSettings.set(name, translated.ignored);
  }
  return file;
}

/** Returns why the entry is skipped when Pi would reject it or the adapter can't run it. */
export function translatePiMcpServer(name: string, value: unknown): { entry: ServerEntry; ignored: string[] } | string {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return 'invalid server name (use letters, digits, "_" and "-")';
  if (!isRecord(value)) return "must be an object";
  const { type, command, args, env, cwd, url, headers, oauth, exposure, toolExposure, enabled, timeout, auth, description, ...unknown } = value;
  const isExposure = (candidate: unknown) => typeof candidate === "string" && PI_MCP_EXPOSURES.includes(candidate);
  if (exposure !== undefined && !isExposure(exposure)) return `exposure must be one of ${PI_MCP_EXPOSURES.join(", ")}`;
  if (toolExposure !== undefined && (!isRecord(toolExposure) || !Object.values(toolExposure).every(isExposure))) {
    return `toolExposure must map tool names to one of ${PI_MCP_EXPOSURES.join(", ")}`;
  }
  if (enabled !== undefined && typeof enabled !== "boolean") return "enabled must be a boolean";
  if (timeout !== undefined && (typeof timeout !== "number" || !(timeout > 0))) return "timeout must be a positive number of seconds";
  if (description !== undefined && typeof description !== "string") return "description must be a string";
  if (type === "sse") return "legacy SSE transport is not supported; use the streamable HTTP URL";
  const ignored = Object.keys(unknown);

  let entry: ServerEntry;
  let otherTransportKeys: string[];
  if (typeof url === "string" && (type === undefined || type === "http" || type === "streamable-http")) {
    if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) return "url must be an http or https URL";
    if (headers !== undefined && !isStringRecord(headers)) return "headers must map names to strings";
    const translatedOAuth = oauth === undefined ? undefined : translatePiOAuth(oauth);
    if (typeof translatedOAuth === "string") return translatedOAuth;
    entry = { url, ...(headers !== undefined ? { headers } : {}), ...(translatedOAuth ? { oauth: translatedOAuth.oauth } : {}) };
    if (auth !== undefined) {
      if (!isRecord(auth) || typeof auth.provider !== "string" || !auth.provider) return "auth.provider must be a provider name";
      const urlError = providerAuthUrlError(url);
      if (urlError) return urlError;
      entry.auth = { provider: auth.provider };
    }
    ignored.push(...translatedOAuth?.ignored ?? []);
    otherTransportKeys = ["command", "args", "env", "cwd"];
  } else if (typeof command === "string" && (type === undefined || type === "stdio")) {
    if (args !== undefined && !(Array.isArray(args) && args.every((arg) => typeof arg === "string"))) return "args must be an array of strings";
    if (env !== undefined && !isStringRecord(env)) return "env must map names to strings";
    if (cwd !== undefined && typeof cwd !== "string") return "cwd must be a string";
    entry = {
      command,
      ...(args !== undefined ? { args: args as string[] } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
    };
    otherTransportKeys = ["url", "headers", "oauth", "auth"];
  } else {
    return 'needs either "command" (stdio) or "url" (streamable HTTP)';
  }
  ignored.push(...otherTransportKeys.filter((key) => value[key] !== undefined));
  if (description !== undefined) entry.description = description;

  // `codemode-deferred` is an alias of `codemode` since Pi 0.99.2; both are proxy-only here.
  const serverExposure = exposure === undefined || exposure === "codemode-deferred" ? "codemode" : exposure;
  if (enabled === false || serverExposure === "hidden") entry.disabled = true;
  if (serverExposure === "direct") entry.directTools = true;
  if (serverExposure === "deferred") entry.directTools = "search";
  if (timeout !== undefined) entry.requestTimeoutMs = Math.round(timeout * 1000);

  // excludeTools matches a superset of Pi's hidden entries (prefixed names, aliases, `?` as a
  // wildcard), so it never exposes a tool Pi hides.
  const directTools: string[] = [];
  const excludeTools: string[] = [];
  for (const [tool, rawValue] of Object.entries(toolExposure ?? {})) {
    const toolValue = rawValue === "codemode-deferred" ? "codemode" : rawValue;
    if (toolValue === serverExposure) continue;
    if (toolValue === "hidden") excludeTools.push(tool);
    else if (toolValue === "direct" && !tool.includes("*") && serverExposure === "codemode") directTools.push(tool);
    else ignored.push(`toolExposure ${JSON.stringify(tool)}: ${toolValue}`);
  }
  if (directTools.length > 0) entry.directTools = directTools;
  if (excludeTools.length > 0) entry.excludeTools = excludeTools;
  return { entry, ignored };
}

function translatePiOAuth(oauth: unknown): { oauth: OAuthConfig; ignored: string[] } | string {
  if (!isRecord(oauth)) return "oauth must be an object";
  const { clientId, clientSecret, scope, clientName, callbackPort, callbackUrl, ...unknown } = oauth;
  const copied = { clientId, clientSecret, scope, clientName };
  for (const [key, field] of Object.entries(copied)) {
    if (field !== undefined && (typeof field !== "string" || (key === "clientName" && !field.trim()))) {
      return `oauth.${key} must be a ${key === "clientName" ? "non-empty " : ""}string`;
    }
  }
  if (callbackPort !== undefined && (typeof callbackPort !== "number" || !Number.isInteger(callbackPort) || callbackPort < 1 || callbackPort > 65535)) {
    return "oauth.callbackPort must be a port number";
  }
  const result = Object.fromEntries(Object.entries(copied).filter(([, field]) => field !== undefined)) as OAuthConfig;
  if (callbackUrl !== undefined) {
    const parsed = typeof callbackUrl === "string" && URL.canParse(callbackUrl) ? new URL(callbackUrl) : undefined;
    if (!parsed || parsed.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) || parsed.search !== "" || parsed.hash !== "") {
      return "oauth.callbackUrl must be an http URI on localhost, 127.0.0.1, or [::1] without query or fragment";
    }
    if (parsed.port && callbackPort !== undefined && Number(parsed.port) !== callbackPort) {
      return "oauth.callbackUrl and oauth.callbackPort name different ports";
    }
    // Pi sends a URI with a port as written; without one it adds callbackPort or a free port.
    result.redirectUri = parsed.port ? callbackUrl as string : `http://${parsed.hostname}:${callbackPort ?? "{port}"}${parsed.pathname}`;
  } else if (callbackPort !== undefined) {
    result.redirectUri = `http://127.0.0.1:${callbackPort}/callback`;
  }
  return { oauth: result, ignored: Object.keys(unknown).map((key) => `oauth.${key}`) };
}

/** A config file as read, with the reasons any of its script tools were not loaded. */
type ValidatedConfig = McpConfig & { scriptToolIssues?: string[] };

/**
 * `sourcePath` is the config file's own path. Only a file read from a path has script tools,
 * because their relative `file` paths resolve against it; Claude plugin configs have none.
 */
function validateConfig(raw: unknown, sourcePath?: string): ValidatedConfig {
  if (!isRecord(raw)) {
    return { mcpServers: {} };
  }

  const parsedScriptTools = sourcePath !== undefined && raw.scriptTools !== undefined
    ? parseScriptTools(raw.scriptTools, sourcePath)
    : undefined;
  const hasScriptTools = parsedScriptTools !== undefined && Object.keys(parsedScriptTools.scriptTools).length > 0;
  return {
    mcpServers: toServerEntries(raw.mcpServers ?? raw["mcp-servers"]),
    ...(Array.isArray(raw.imports) ? { imports: raw.imports as ImportKind[] } : {}),
    ...(raw.settings !== undefined ? { settings: parseSettings(raw.settings) } : {}),
    ...(raw.claudePlugins !== undefined ? { claudePlugins: parseClaudePlugins(raw.claudePlugins) } : {}),
    ...(hasScriptTools ? { scriptTools: parsedScriptTools.scriptTools } : {}),
    ...(parsedScriptTools?.issues.length ? { scriptToolIssues: parsedScriptTools.issues } : {}),
  };
}

function parseSettings(value: unknown): McpSettings {
  if (!isRecord(value)) throw new Error("settings must be an object");
  const settings = { ...value } as McpSettings;
  if (value.semanticSearch !== undefined) validateSemanticSearchSettings(value.semanticSearch);
  if (value.extraction !== undefined) validateExtractionSettings(value.extraction);
  return settings;
}

function parseClaudePlugins(value: unknown): ClaudePluginConfig[] {
  if (!Array.isArray(value)) {
    console.warn("Invalid claudePlugins config: expected an array");
    return [];
  }

  const plugins: ClaudePluginConfig[] = [];
  for (const [index, entry] of value.entries()) {
    if (!isRecord(entry) || typeof entry.path !== "string" || entry.path.trim().length === 0) {
      console.warn(`Invalid claudePlugins[${index}]: expected an object with a non-empty path`);
      continue;
    }
    if ((entry.mcp !== undefined && typeof entry.mcp !== "boolean") || (entry.skills !== undefined && typeof entry.skills !== "boolean")) {
      console.warn(`Invalid claudePlugins[${index}] for ${entry.path}: mcp and skills must be booleans`);
      continue;
    }
    if (entry.mcp !== true && entry.skills !== true) {
      console.warn(`Invalid claudePlugins[${index}] for ${entry.path}: enable mcp, skills, or both`);
      continue;
    }
    plugins.push({
      path: entry.path,
      ...(entry.mcp !== undefined ? { mcp: entry.mcp } : {}),
      ...(entry.skills !== undefined ? { skills: entry.skills } : {}),
    });
  }
  return plugins;
}

function toServerEntries(servers: unknown): Record<string, ServerEntry> {
  if (!isRecord(servers)) return {};
  const entries: Record<string, ServerEntry> = {};
  for (const [name, entry] of Object.entries(servers)) {
    if (!isServerEntry(entry)) continue;
    const auth: unknown = entry.auth;
    if (typeof auth === "object") {
      const provider = isRecord(auth) ? auth.provider : undefined;
      const error = typeof provider !== "string" || !provider ? "auth.provider must be a provider name"
        : typeof entry.url !== "string" ? "auth.provider requires a url"
        // A URL with env references is checked once resolved, when it connects.
        : interpolateEnvVars(entry.url, {}) !== entry.url ? undefined
        : providerAuthUrlError(entry.url);
      if (error) {
        console.warn(`Ignoring MCP server "${name}": ${error}`);
        continue;
      }
    }
    let server = entry;
    if (entry.description !== undefined && typeof entry.description !== "string") {
      console.warn(`Ignoring invalid description for MCP server "${name}": expected a string`);
      const { description: _description, ...rest } = server;
      server = rest;
    }
    const toolArguments: unknown = entry.toolArguments;
    if (toolArguments !== undefined && (!isRecord(toolArguments) || Object.hasOwn(toolArguments, ""))) {
      console.warn(`Ignoring invalid toolArguments for MCP server "${name}": expected an object of argument names and values`);
      const { toolArguments: _toolArguments, ...rest } = server;
      server = rest;
    }
    entries[name] = server;
  }
  return entries;
}

function isServerEntry(value: unknown): value is ServerEntry {
  return isRecord(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
}

// OpenCode's schema allows only these keys on a server (V1 and V2 forms) and silently drops the rest.
const OPENCODE_LOCAL_SERVER_KEYS = new Set(["type", "command", "cwd", "environment", "enabled", "disabled", "codemode", "timeout", "protocol"]);
const OPENCODE_REMOTE_SERVER_KEYS = new Set(["type", "url", "headers", "oauth", "enabled", "disabled", "codemode", "timeout", "protocol"]);

/** Keys of imported OpenCode servers that OpenCode ignores, so the import ignores them too. */
function getOpenCodeIgnoredSettings(merged: unknown): Map<string, string[]> {
  const ignored = new Map<string, string[]>();
  const entries = isRecord(merged) && isRecord(merged.mcp) ? merged.mcp : {};
  for (const name of Object.keys(extractServers(merged, "opencode"))) {
    const entry = entries[name];
    if (!isRecord(entry) || (entry.type !== "local" && entry.type !== "remote")) continue;
    const allowed = entry.type === "local" ? OPENCODE_LOCAL_SERVER_KEYS : OPENCODE_REMOTE_SERVER_KEYS;
    const keys = Object.keys(entry).filter((key) => !allowed.has(key));
    if (keys.length > 0) ignored.set(name, keys);
  }
  return ignored;
}

function mergeOpenCodeConfigs(base: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
  const baseMcp = base.mcp;
  const nextMcp = next.mcp;
  const mergedMcp: Record<string, unknown> = {
    ...(baseMcp && typeof baseMcp === "object" && !Array.isArray(baseMcp) ? baseMcp : {}),
  };

  if (nextMcp && typeof nextMcp === "object" && !Array.isArray(nextMcp)) {
    for (const [name, nextEntry] of Object.entries(nextMcp)) {
      const baseEntry = mergedMcp[name];
      if (
        baseEntry && typeof baseEntry === "object" && !Array.isArray(baseEntry)
        && nextEntry && typeof nextEntry === "object" && !Array.isArray(nextEntry)
      ) {
        const safeBase = { ...(baseEntry as Record<string, unknown>) };
        const override = nextEntry as Record<string, unknown>;
        if (typeof override.type === "string" && override.type !== safeBase.type) {
          for (const field of ["command", "environment", "cwd", "url", "headers", "oauth"]) delete safeBase[field];
        }
        if (typeof override.url === "string" && override.url !== safeBase.url) {
          delete safeBase.headers;
          delete safeBase.oauth;
        }
        if (Array.isArray(override.command)) {
          const baseCommand = safeBase.command;
          const commandChanged = !Array.isArray(baseCommand)
            || override.command.length !== baseCommand.length
            || override.command.some((value, index) => value !== baseCommand[index]);
          if (commandChanged) {
            delete safeBase.environment;
            delete safeBase.cwd;
          }
        }

        const mergedEntry = { ...safeBase, ...override };
        for (const field of ["environment", "headers", "oauth"]) {
          const baseField = safeBase[field];
          const nextField = override[field];
          if (
            baseField && typeof baseField === "object" && !Array.isArray(baseField)
            && nextField && typeof nextField === "object" && !Array.isArray(nextField)
          ) {
            mergedEntry[field] = { ...(baseField as Record<string, unknown>), ...(nextField as Record<string, unknown>) };
          }
        }
        mergedMcp[name] = mergedEntry;
      } else {
        mergedMcp[name] = nextEntry;
      }
    }
  }

  return { ...base, ...next, mcp: mergedMcp };
}

function extractServers(config: unknown, kind: ImportKind): Record<string, ServerEntry> {
  if (!config || typeof config !== "object") return {};

  const obj = config as Record<string, unknown>;

  let servers: unknown;
  switch (kind) {
    case "claude-desktop":
    case "claude-code":
      servers = obj.mcpServers;
      break;
    case "codex":
      servers = obj.mcp_servers ?? obj.mcpServers;
      break;
    case "cursor":
    case "windsurf":
    case "vscode":
      servers = obj.mcpServers ?? obj["mcp-servers"];
      break;
    case "opencode":
      servers = obj.mcp;
      break;
    default:
      return {};
  }

  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return {};
  }

  const mappedServers: Record<string, ServerEntry> = {};
  for (const [name, entry] of Object.entries(servers)) {
    if (kind === "opencode") {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const raw = entry as Record<string, unknown>;
      if (raw.enabled === false || raw.disabled === true) continue;

      if (raw.type === "local" && Array.isArray(raw.command) && raw.command.length > 0 && raw.command.every((value): value is string => typeof value === "string")) {
        const env = toStringRecord(raw.environment);
        const command = raw.command[0];
        if (command === undefined) continue;
        const mapped: ServerEntry = {
          command,
          args: raw.command.slice(1),
          ...(env ? { env } : {}),
          ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
        };
        mappedServers[name] = mapped;
        continue;
      }

      if (raw.type === "remote" && typeof raw.url === "string") {
        const headers = toStringRecord(raw.headers);
        const mapped: ServerEntry = {
          url: raw.url,
          ...(headers ? { headers } : {}),
        };
        if (raw.oauth === false) {
          mapped.oauth = false;
        } else if (raw.oauth && typeof raw.oauth === "object" && !Array.isArray(raw.oauth)) {
          const oauth = raw.oauth as Record<string, unknown>;
          mapped.auth = "oauth";
          const clientId = oauth.clientId;
          const clientSecret = oauth.clientSecret;
          const authServerMetadataUrl = oauth.authServerMetadataUrl;
          mapped.oauth = {
            ...(typeof clientId === "string" ? { clientId } : {}),
            ...(typeof clientSecret === "string" ? { clientSecret } : {}),
            ...(typeof oauth.clientMetadataUrl === "string" ? { clientMetadataUrl: oauth.clientMetadataUrl } : {}),
            ...(typeof oauth.scope === "string" ? { scope: oauth.scope } : {}),
            ...(typeof authServerMetadataUrl === "string" ? { authServerMetadataUrl } : {}),
            ...(typeof oauth.skipIssuerMetadataValidation === "boolean"
              ? { skipIssuerMetadataValidation: oauth.skipIssuerMetadataValidation }
              : {}),
          };
        }
        mappedServers[name] = mapped;
      }
      continue;
    }

    if (!isRecord(entry)) continue;
    if (kind !== "codex") {
      mappedServers[name] = entry;
      continue;
    }

    const mapped = { ...entry };
    const bearerTokenEnv = mapped.bearer_token_env_var;
    const httpHeaders = mapped.http_headers;
    const envHttpHeaders = mapped.env_http_headers;

    if (typeof bearerTokenEnv === "string") {
      mapped.bearerTokenEnv = bearerTokenEnv;
      if (mapped.auth === undefined) mapped.auth = "bearer";
    }
    if (httpHeaders && typeof httpHeaders === "object" && !Array.isArray(httpHeaders)) {
      mapped.headers = { ...(mapped.headers as Record<string, string> | undefined), ...(httpHeaders as Record<string, string>) };
    }
    if (envHttpHeaders && typeof envHttpHeaders === "object" && !Array.isArray(envHttpHeaders)) {
      const headers = { ...(mapped.headers as Record<string, string> | undefined) };
      for (const [header, envVar] of Object.entries(envHttpHeaders)) {
        if (typeof envVar === "string" && headers[header] === undefined) headers[header] = `$env:${envVar}`;
      }
      mapped.headers = headers;
    }

    delete mapped.bearer_token_env_var;
    delete mapped.http_headers;
    delete mapped.env_http_headers;
    mappedServers[name] = mapped as ServerEntry;
  }

  return toServerEntries(mappedServers);
}

function serializeRawConfig(raw: Record<string, unknown>): string {
  return `${JSON.stringify(raw, null, 2)}\n`;
}

/**
 * A line diff of two texts. By default every line is listed; with `context`, only changed lines and
 * that many lines around them, in `@@` hunks.
 */
export function buildUnifiedDiff(beforeText: string, afterText: string, options: { context?: number } = {}): string {
  if (beforeText === afterText) return "(no changes)";

  // With context, lines are counted as in `diff -u`: a final newline ends a line rather than starting
  // a blank one, so an empty text has no lines.
  const split = (text: string) => options.context !== undefined && (text === "" || text.endsWith("\n"))
    ? text.split("\n").slice(0, -1)
    : text.split("\n");
  const before = split(beforeText);
  const after = split(afterText);
  const rows = before.length;
  const cols = after.length;
  const lcs = Array.from({ length: rows + 1 }, () => Array<number>(cols + 1).fill(0));

  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      const row = lcs[i];
      const nextRow = lcs[i + 1];
      if (!row || !nextRow) continue;
      row[j] = before[i] === after[j]
        ? (nextRow[j + 1] ?? 0) + 1
        : Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
    }
  }

  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < rows || j < cols) {
    if (i < rows && j < cols && before[i] === after[j]) {
      lines.push(`  ${before[i]}`);
      i++;
      j++;
      continue;
    }
    if (j < cols && (i === rows || (lcs[i]?.[j + 1] ?? 0) >= (lcs[i + 1]?.[j] ?? 0))) {
      lines.push(`+ ${after[j]}`);
      j++;
      continue;
    }
    if (i < rows) {
      lines.push(`- ${before[i]}`);
      i++;
    }
  }

  const body = options.context === undefined ? lines : contextHunks(lines, options.context);
  // The texts differ, so with no changed line only the final newline was added or removed.
  if (body.length === 0) body.push("(only the final newline differs)");
  return ["--- before", "+++ after", ...body].join("\n");
}

// Removals come before additions within each run of changes, as in `diff -u`.
function contextHunks(lines: readonly string[], context: number): string[] {
  const ordered: string[] = [];
  for (let k = 0; k < lines.length;) {
    if (lines[k]!.startsWith(" ")) {
      ordered.push(lines[k++]!);
      continue;
    }
    const run: string[] = [];
    while (k < lines.length && !lines[k]!.startsWith(" ")) run.push(lines[k++]!);
    // Loops, not push(...run): a spread past about 100,000 arguments throws RangeError.
    for (const line of run) if (line.startsWith("-")) ordered.push(line);
    for (const line of run) if (line.startsWith("+")) ordered.push(line);
  }
  const changed = ordered.flatMap((line, index) => line.startsWith(" ") ? [] : [index]);
  const hunks: string[] = [];
  // Line numbers of ordered[cursor] in the before and after texts.
  let cursor = 0;
  let beforeLine = 1;
  let afterLine = 1;
  for (let k = 0; k < changed.length; k++) {
    const start = Math.max(0, changed[k]! - context);
    while (k + 1 < changed.length && changed[k + 1]! - changed[k]! - 1 <= 2 * context) k++;
    const end = Math.min(ordered.length, changed[k]! + context + 1);
    for (; cursor < start; cursor++) {
      if (!ordered[cursor]!.startsWith("+")) beforeLine++;
      if (!ordered[cursor]!.startsWith("-")) afterLine++;
    }
    const hunk = ordered.slice(start, end);
    const beforeCount = hunk.filter((line) => !line.startsWith("+")).length;
    const afterCount = hunk.filter((line) => !line.startsWith("-")).length;
    hunks.push(`@@ -${beforeCount === 0 ? beforeLine - 1 : beforeLine},${beforeCount} +${afterCount === 0 ? afterLine - 1 : afterLine},${afterCount} @@`);
    for (const line of hunk) hunks.push(line);
  }
  return hunks;
}

function buildConfigWritePreview(filePath: string, nextRaw: Record<string, unknown>): ConfigWritePreview {
  const { existed, beforeText, afterText } = configWriteTexts(filePath, nextRaw);
  return {
    path: filePath,
    existed,
    changed: beforeText !== afterText,
    beforeText,
    afterText,
    diffText: buildUnifiedDiff(beforeText, afterText),
  };
}

function configWriteTexts(filePath: string, nextRaw: Record<string, unknown>): Pick<ConfigWritePreview, "existed" | "beforeText" | "afterText"> {
  const existed = existsSync(filePath);
  const beforeRaw = readRawConfigObject(filePath);
  const beforeText = existed ? serializeRawConfig(beforeRaw) : "";
  const afterText = serializeRawConfig(nextRaw);
  return { existed, beforeText, afterText };
}

function readRawConfigObject(filePath: string): Record<string, unknown> {
  if (!lstatSync(filePath, { throwIfNoEntry: false })) return {};

  try {
    const text = readFileSync(filePath, "utf-8");
    if (text.trim() === "") return {};
    const raw = parseJsonWithComments(text);
    if (!isRecord(raw)) throw new Error("top-level value must be an object");
    return raw;
  } catch (error) {
    throw new Error(`Failed to read MCP config at ${filePath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function writeConfigText(writePath: string, text: string): void {
  const originalPath = writePath;
  let mode: number | undefined;
  try {
    writePath = realpathSync(writePath);
    mode = statSync(writePath).mode & 0o777;
  } catch (error) {
    if (lstatSync(originalPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`Cannot write MCP config at ${originalPath}: symbolic link target is unavailable`, { cause: error });
    }
  }
  mkdirSync(dirname(writePath), { recursive: true });
  const tmpPath = `${writePath}.${process.pid}.tmp`;
  rmSync(tmpPath, { force: true });
  try {
    writeFileSync(tmpPath, text, mode === undefined ? "utf-8" : { encoding: "utf-8", mode });
    if (mode !== undefined) chmodSync(tmpPath, mode);
    renameSync(tmpPath, writePath);
  } catch (error) {
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw error;
  }
}

function writeRawConfigObject(filePath: string, raw: Record<string, unknown>): void {
  writeConfigText(filePath, `${JSON.stringify(raw, null, 2)}\n`);
}

export function writeSharedConfigText(filePath: string, text: string): void {
  if (!isRecord(parseJsonWithComments(text))) throw new Error("top-level value must be an object");
  writeConfigText(filePath, text);
}

export function writeSemanticSearchConfig(
  overridePath: string | undefined,
  cwd: string,
  allowedServers: string[],
  effectiveSettings?: unknown,
): { path: string; changed: boolean } {
  const filePath = overridePath ? getPiGlobalConfigPath(overridePath) : getProjectPiConfigPath(cwd);
  const raw = readRawConfigObject(filePath);
  if (raw.settings !== undefined && !isRecord(raw.settings)) {
    throw new Error(`Failed to update semantic search settings at ${filePath}: settings must be an object`);
  }
  const settings = raw.settings as Record<string, unknown> | undefined;
  const current = settings?.semanticSearch;
  if (current !== undefined && current !== false && !isRecord(current)) {
    throw new Error(`Failed to update semantic search settings at ${filePath}: settings.semanticSearch must be an object or false`);
  }
  // The effective settings may come from a lower-precedence file; writing them keeps this file's policy complete.
  const source = isRecord(effectiveSettings) ? effectiveSettings : isRecord(current) ? current : {};
  const next = { ...source, allowedServers: [...new Set(allowedServers)].sort((a, b) => a.localeCompare(b)) };
  validateSemanticSearchSettings(next);
  if (isRecord(current) && JSON.stringify(current) === JSON.stringify(next) && settings?.jev === undefined) return { path: filePath, changed: false };
  // Setup is the migration path off settings.jev, so the file it writes stops repeating that notice.
  const nextSettings: Record<string, unknown> = { ...settings, semanticSearch: next };
  delete nextSettings.jev;
  raw.settings = nextSettings;
  writeRawConfigObject(filePath, raw);
  return { path: filePath, changed: true };
}

function getServersObject(raw: Record<string, unknown>, filePath: string): Record<string, ServerEntry> {
  for (const key of ["mcpServers", "mcp-servers"]) {
    if (Object.hasOwn(raw, key) && !isRecord(raw[key])) {
      throw new Error(`Failed to update MCP config at ${filePath}: ${key} must be an object`);
    }
  }
  return (raw.mcpServers ?? raw["mcp-servers"] ?? {}) as Record<string, ServerEntry>;
}

function getConfigImports(raw: Record<string, unknown>, filePath: string): ImportKind[] {
  if (raw.imports === undefined) return [];
  if (!Array.isArray(raw.imports) || raw.imports.some((value) => typeof value !== "string")) {
    throw new Error(`Failed to update MCP config at ${filePath}: imports must be an array of strings`);
  }
  return raw.imports as ImportKind[];
}

function setServersObject(raw: Record<string, unknown>, servers: Record<string, ServerEntry>): void {
  delete raw["mcp-servers"];
  raw.mcpServers = servers;
}

export interface ServerDisabledOverrideResult {
  path: string;
  changed: boolean;
}

/** Why a disabled override in the project Pi layer would never be read, or undefined when it would be. */
export function getProjectServerDisabledOverrideRefusal(overridePath: string | undefined, cwd: string): string | undefined {
  const exclusivePath = getPiGlobalConfigPath(overridePath);
  if (!isExclusiveConfigMode() || getProjectPiConfigPath(cwd) === exclusivePath) return undefined;
  return `Project overrides are unavailable in exclusive config mode, which reads only ${exclusivePath}; edit that file instead`;
}

/**
 * Persist only the disabled field in the project Pi layer. Enabling writes an
 * explicit false only when a lower-precedence source is itself disabled; this
 * writer never copies a server definition or its credentials into the file.
 */
export function writeProjectServerDisabledOverride(
  overridePath: string | undefined,
  cwd: string,
  serverName: string,
  disabled: boolean,
): ServerDisabledOverrideResult {
  const filePath = getProjectPiConfigPath(cwd);
  const refusal = getProjectServerDisabledOverrideRefusal(overridePath, cwd);
  if (refusal) throw new Error(refusal);
  const raw = readRawConfigObject(filePath);

  const serverKey = raw.mcpServers !== undefined ? "mcpServers" : raw["mcp-servers"] !== undefined ? "mcp-servers" : "mcpServers";
  const rawServers = raw[serverKey];
  if (rawServers !== undefined && (!rawServers || typeof rawServers !== "object" || Array.isArray(rawServers))) {
    throw new Error(`Failed to update project MCP override at ${filePath}: ${serverKey} must be an object`);
  }
  const servers = (rawServers ?? {}) as Record<string, unknown>;
  const previous = servers[serverName];
  if (previous !== undefined && (!previous || typeof previous !== "object" || Array.isArray(previous))) {
    throw new Error(`Failed to update project MCP override at ${filePath}: server "${serverName}" must be an object`);
  }
  const existing = previous as Record<string, unknown> | undefined;

  let next: Record<string, unknown>;
  if (disabled) {
    next = { ...existing, disabled: true };
  } else {
    next = Object.fromEntries(Object.entries(existing ?? {}).filter(([key]) => key !== "disabled"));
    let lowerConfig: McpConfig = { mcpServers: {} };
    for (const source of getConfigSources(overridePath, cwd)) {
      if (source.readPath === filePath) continue;
      const loaded = readSourceConfig(source.id, source.readPath);
      if (loaded) lowerConfig = mergeConfigs(lowerConfig, expandImports(loaded, cwd).config);
    }
    if (raw.imports !== undefined) {
      if (!Array.isArray(raw.imports) || raw.imports.some((kind) => typeof kind !== "string" || !Object.hasOwn(IMPORT_PATHS, kind))) {
        throw new Error(`Failed to update project MCP override at ${filePath}: imports contains an unsupported config kind`);
      }
      lowerConfig = mergeConfigs(lowerConfig, expandImports({ mcpServers: {}, imports: raw.imports as ImportKind[] }, cwd).config);
    }
    if (isServerDisabled(lowerConfig.mcpServers[serverName])) next.disabled = false;
  }

  if ((!existing && Object.keys(next).length === 0) || JSON.stringify(existing) === JSON.stringify(next)) {
    return { path: filePath, changed: false };
  }
  if (Object.keys(next).length === 0) delete servers[serverName];
  else servers[serverName] = next;

  raw[serverKey] = servers;
  writeRawConfigObject(filePath, raw);
  return { path: filePath, changed: true };
}

function isRepoPromptServer(name: string, entry: ServerEntry): boolean {
  const normalizedName = name.toLowerCase();
  if (normalizedName.includes("repoprompt") || normalizedName === "rp") {
    return true;
  }

  const command = entry.command?.toLowerCase() ?? "";
  if (command.includes("repoprompt") || command.includes("rp-mcp") || command.endsWith("repoprompt_cli")) {
    return true;
  }

  return (entry.args ?? []).some((arg) => typeof arg === "string" && arg.toLowerCase().includes("repoprompt"));
}

function findProjectRoot(cwd = process.cwd()): string | null {
  let current = resolve(cwd);
  while (true) {
    if (
      existsSync(join(current, ".git"))
      || existsSync(join(current, "package.json"))
      || existsSync(join(current, PROJECT_CONFIG_NAME))
      || existsSync(join(current, ".pi"))
    ) {
      return current;
    }

    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function buildRepoPromptEntry(executablePath: string): ServerEntry {
  return {
    command: executablePath,
    args: [],
    lifecycle: "lazy",
  };
}

function detectRepoPrompt(summary: Omit<McpDiscoverySummary, "fingerprint" | "repoPrompt" | "knownServerPresets">, cwd = process.cwd()): RepoPromptDiscovery {
  for (const source of summary.sources) {
    if (source.kind !== "shared" || source.serverCount === 0) continue;
    const config = readSourceConfig(source.id, source.path);
    if (!config) continue;
    for (const [name, entry] of Object.entries(config.mcpServers)) {
      if (isRepoPromptServer(name, entry)) {
        return { configured: true, configuredPath: source.path };
      }
    }
  }

  const executablePath = REPOPROMPT_BINARY_CANDIDATES.find((candidate) => existsSync(candidate));
  if (!executablePath) {
    return { configured: false };
  }

  const projectRoot = findProjectRoot(cwd);
  const targetPath = projectRoot ? join(projectRoot, PROJECT_CONFIG_NAME) : GENERIC_GLOBAL_CONFIG_PATH;
  return {
    configured: false,
    executablePath,
    targetPath,
    serverName: "repoprompt",
    entry: buildRepoPromptEntry(executablePath),
  };
}

export function previewCompatibilityImports(importKinds: ImportKind[], overridePath?: string): ConfigWritePreview {
  const targetPath = getPiGlobalConfigPath(overridePath);
  const raw = readRawConfigObject(targetPath);
  const currentImports = getConfigImports(raw, targetPath);
  const merged = [...new Set([...currentImports, ...importKinds])];
  const nextRaw = { ...raw, imports: merged };
  setServersObject(nextRaw, getServersObject(nextRaw, targetPath));
  return buildConfigWritePreview(targetPath, nextRaw);
}

export function ensureCompatibilityImports(importKinds: ImportKind[], overridePath?: string): { path: string; added: ImportKind[] } {
  const targetPath = getPiGlobalConfigPath(overridePath);
  const raw = readRawConfigObject(targetPath);
  const currentImports = getConfigImports(raw, targetPath);
  const merged = [...new Set([...currentImports, ...importKinds])];
  const added = merged.filter((kind) => !currentImports.includes(kind));
  if (added.length === 0) {
    return { path: targetPath, added: [] };
  }

  raw.imports = merged;
  const servers = getServersObject(raw, targetPath);
  setServersObject(raw, servers);
  writeRawConfigObject(targetPath, raw);
  return { path: targetPath, added };
}

export function buildStarterProjectConfig(): McpConfig {
  return {
    mcpServers: {},
  };
}

function assertScaffoldTargetAbsent(filePath: string): void {
  if (lstatSync(filePath, { throwIfNoEntry: false })) throw new Error(`Cannot scaffold MCP config at ${filePath}: file already exists`);
}

export function previewStarterSharedConfig(target: SharedConfigTarget, cwd = process.cwd()): ConfigWritePreview {
  const targetPath = getSharedConfigPath(target, cwd);
  assertScaffoldTargetAbsent(targetPath);
  const nextRaw = { mcpServers: buildStarterProjectConfig().mcpServers };
  return buildConfigWritePreview(targetPath, nextRaw);
}

export function writeStarterSharedConfig(target: SharedConfigTarget, cwd = process.cwd()): string {
  const targetPath = getSharedConfigPath(target, cwd);
  assertScaffoldTargetAbsent(targetPath);
  const raw = { mcpServers: buildStarterProjectConfig().mcpServers };
  writeRawConfigObject(targetPath, raw);
  return targetPath;
}

export function previewStarterProjectConfig(cwd = process.cwd()): ConfigWritePreview {
  return previewStarterSharedConfig("project", cwd);
}

export function writeStarterProjectConfig(cwd = process.cwd()): string {
  return writeStarterSharedConfig("project", cwd);
}

export function previewSharedServerEntry(filePath: string, serverName: string, entry: ServerEntry): ConfigWritePreview {
  const raw = readRawConfigObject(filePath);
  const nextRaw = { ...raw };
  const servers = getServersObject(nextRaw, filePath);
  servers[serverName] = entry;
  setServersObject(nextRaw, servers);
  return buildConfigWritePreview(filePath, nextRaw);
}

export function writeSharedServerEntry(filePath: string, serverName: string, entry: ServerEntry): string {
  const raw = readRawConfigObject(filePath);
  const servers = getServersObject(raw, filePath);
  servers[serverName] = entry;
  setServersObject(raw, servers);
  writeRawConfigObject(filePath, raw);
  return filePath;
}

function getScriptToolsObject(raw: Record<string, unknown>, filePath: string): Record<string, ScriptToolDefinition> {
  if (Object.hasOwn(raw, "scriptTools") && !isRecord(raw.scriptTools)) {
    throw new Error(`Failed to update MCP config at ${filePath}: scriptTools must be an object`);
  }
  return (raw.scriptTools ?? {}) as Record<string, ScriptToolDefinition>;
}

/** The file's text before and after the entry is written, for a diff the caller bounds. */
export function previewScriptToolEntryTexts(filePath: string, name: string, entry: ScriptToolDefinition): Pick<ConfigWritePreview, "existed" | "beforeText" | "afterText"> {
  return configWriteTexts(filePath, withScriptToolEntry(filePath, name, entry));
}

/** The file's `scriptTools` entry for `name` as written, or undefined when it has none. */
export function readScriptToolEntry(filePath: string, name: string): unknown {
  const scriptTools = getScriptToolsObject(readRawConfigObject(filePath), filePath);
  return Object.hasOwn(scriptTools, name) ? scriptTools[name] : undefined;
}

function withScriptToolEntry(filePath: string, name: string, entry: ScriptToolDefinition): Record<string, unknown> {
  const raw = readRawConfigObject(filePath);
  return { ...raw, scriptTools: { ...getScriptToolsObject(raw, filePath), [name]: entry } };
}

export function writeScriptToolEntry(filePath: string, name: string, entry: ScriptToolDefinition): string {
  const raw = readRawConfigObject(filePath);
  raw.scriptTools = { ...getScriptToolsObject(raw, filePath), [name]: entry };
  writeRawConfigObject(filePath, raw);
  return filePath;
}

export function getServerProvenance(overridePath?: string, cwd = process.cwd()): Map<string, ServerProvenance> {
  const provenance = new Map<string, ServerProvenance>();
  const userPath = getPiGlobalConfigPath(overridePath);
  const importProvenance = (importKind: ImportKind, value: unknown): Map<string, ServerProvenance> => {
    const ignored = importKind === "opencode" ? getOpenCodeIgnoredSettings(value) : new Map<string, string[]>();
    return new Map(Object.keys(extractServers(value, importKind)).map((name): [string, ServerProvenance] => {
      const ignoredSettings = ignored.get(name);
      // Keep writes inside adapter-owned storage even though the source is external.
      return [name, { path: userPath, kind: "import", importKind, ...(ignoredSettings ? { ignoredSettings, ignoredSettingsSource: "opencode" } : {}) }];
    }));
  };

  if (getConfiguredHostConfigDiscovery(overridePath, cwd) === "on") {
    for (const importKind of Object.keys(IMPORT_PATHS) as ImportKind[]) {
      const imported = loadImportedConfig(importKind, cwd, `Failed to inspect imported MCP config from ${importKind}:`);
      if (!imported) continue;
      // Later import kinds win in the same deterministic order as loadDiscoveredHostConfigs.
      for (const [name, prov] of importProvenance(importKind, imported.value)) provenance.set(name, prov);
    }
  }

  for (const source of getConfigSources(overridePath, cwd)) {
    const loaded = readSourceConfig(source.id, source.readPath);
    if (!loaded) continue;
    if (loaded.imports?.length) {
      // Same precedence as expandImports + mergeConfigs: the first import in a file wins, and a later file replaces earlier ones.
      const imported = new Set<string>();
      for (const importKind of loaded.imports) {
        const importedConfig = loadImportedConfig(importKind, cwd, `Failed to inspect imported MCP config from ${importKind}:`);
        if (!importedConfig) continue;

        for (const [name, prov] of importProvenance(importKind, importedConfig.value)) {
          if (imported.has(name)) continue;
          imported.add(name);
          provenance.set(name, prov);
        }
      }
    }

    for (const name of Object.keys(loaded.mcpServers)) {
      // A Pi entry brings its own list; other sources keep the one from the Pi entry below them.
      // A source that defines the server replaces an OpenCode import, so its OpenCode list no longer applies.
      // (`loaded.mcpServers` holds only the file's own servers, so a plain import keeps its list.)
      const below = provenance.get(name);
      const ignoredSettings = loaded.ignoredSettings
        ? loaded.ignoredSettings.get(name)
        : below?.ignoredSettingsSource === "opencode" ? undefined : below?.ignoredSettings;
      provenance.set(name, {
        path: source.writePath,
        kind: source.kind,
        ...(source.importKind !== undefined ? { importKind: source.importKind } : {}),
        ...(ignoredSettings !== undefined ? { ignoredSettings } : {}),
      });
    }
  }

  return provenance;
}

export function writeDirectToolsConfig(
  changes: Map<string, true | string[] | false>,
  provenance: Map<string, ServerProvenance>,
  fullConfig: McpConfig,
  onFileWritten?: () => void,
): void {
  const byPath = new Map<string, { name: string; value: true | string[] | false; prov: ServerProvenance }[]>();

  for (const [serverName, value] of changes) {
    const prov = provenance.get(serverName);
    if (!prov) continue;

    const targetPath = prov.path;

    if (!byPath.has(targetPath)) byPath.set(targetPath, []);
    byPath.get(targetPath)!.push({ name: serverName, value, prov });
  }

  // Validate every target before writing any, then re-read each one: two paths can alias one file.
  for (const filePath of byPath.keys()) getServersObject(readRawConfigObject(filePath), filePath);

  for (const [filePath, entries] of byPath) {
    const raw = readRawConfigObject(filePath);
    const servers = getServersObject(raw, filePath);
    for (const { name, value, prov } of entries) {
      if (prov.kind === "import") {
        const fullDef = fullConfig.mcpServers[name];
        if (fullDef) {
          servers[name] = { ...fullDef, directTools: value };
        }
      } else if (servers[name]) {
        servers[name] = { ...servers[name], directTools: value };
      }
    }

    setServersObject(raw, servers);
    writeRawConfigObject(filePath, raw);
    onFileWritten?.();
  }
}

export function resolveConfiguredOAuthDir(raw: unknown, cwd = process.cwd()): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new Error("settings.oauthDir must be a string");
  }

  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return resolve(cwd, trimmed);
}
