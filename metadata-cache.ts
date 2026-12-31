// metadata-cache.ts - Persistent MCP metadata cache
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, rmdirSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { getAgentPath } from "./agent-dir.ts";
import { createHash } from "node:crypto";
import { isBuiltInAgentPlugin } from "./agent-plugin-provenance.ts";
import { getToolUiResourceUri } from "./ui-app-bridge-helpers.ts";
import type {
  CachedExecutorAppTool,
  CachedPrompt,
  CachedResource,
  CachedSkill,
  CachedTool,
  McpConfig,
  McpTool,
  McpResource,
  McpPrompt,
  McpPromptArgument,
  MetadataCache,
  ServerCacheEntry,
  ServerEntry,
  ToolMetadata,
  PromptMetadata,
} from "./types.ts";
import { createToolSelectorCandidateIndex, EXECUTOR_APP_TOOL_CAP, formatPromptCommandName, formatToolName, getToolNameCandidates, isServerDisabled, isToolAllowed, resolveToolPrefix, resolveUniqueNameOwnership, type ToolPrefix, type ToolSelectorCandidateIndex } from "./types.ts";
import { resourceNameToToolName } from "./resource-tools.ts";
import {
  extractToolAnnotations,
  extractToolUiStreamMode,
  interpolateEnvRecord,
  interpolateEnvVars,
  resolveBearerToken,
  resolveConfigPath,
  resolveServerUrl,
  stableStringify,
} from "./utils.ts";
import { extractUiToolVisibility, isUiToolVisibleToModel } from "./ui-tool-visibility.ts";

const CACHE_VERSION = 1;
// Directories a server keeps listings for, once its listing was seen to depend on the directory.
const MAX_DIRECTORY_LISTINGS = 8;
// Bounds on what a server's skills listing may put in the cache file.
const MAX_CACHED_SKILLS = 1000;
const MAX_SKILL_NAME = 64;
const MAX_SKILL_DESCRIPTION = 256;
const MAX_SKILL_URI = 2048;
// How long a save waits for another Pi process's save of the cache file before writing without the lock.
// It bounds how long the event loop can block; one save holds the lock for a few milliseconds, tens for a cache of
// several MB. The wait is counted in polls, since timers and clocks may be faked; each poll can oversleep a little.
const CACHE_LOCK_WAIT_MS = 150;
const CACHE_LOCK_POLL_MS = 5;
// A lock this old outlived any save, so the process holding it died.
const CACHE_LOCK_STALE_MS = 2_000;

export type { CachedPrompt, CachedResource, CachedTool, MetadataCache, ServerCacheEntry } from "./types.ts";

export function getMetadataCachePath(): string {
  return getAgentPath("mcp-cache.json");
}

/**
 * The session directory if it reaches the server, through MCP roots or as a stdio server's spawn cwd.
 * @internal
 */
export function listingDirectory(definition: ServerEntry, sessionDirectory: string): string | undefined {
  if (definition.roots !== false) return sessionDirectory;
  const cwd = resolveConfigPath(definition.cwd);
  // A relative cwd is resolved against the session directory when the server starts.
  return definition.command && (!cwd || !isAbsolute(cwd)) ? sessionDirectory : undefined;
}

/**
 * The cache as the Pi session in `sessionDirectory` sees it. Without a directory every entry reads as
 * stored, so a server with per-directory listings shows the most recent one.
 */
export function loadMetadataCache(sessionDirectory?: string): MetadataCache | null {
  const cachePath = getMetadataCachePath();
  if (!existsSync(cachePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(cachePath, "utf-8"));
    if (!raw || typeof raw !== "object") return null;
    if (raw.version !== CACHE_VERSION) return null;
    if (!raw.servers || typeof raw.servers !== "object") return null;
    return { ...raw, servers: forSessionDirectory(raw.servers, sessionDirectory) } as MetadataCache;
  } catch {
    return null;
  }
}

/**
 * The cache as the session directory sees it. A server with per-directory listings shows this directory's
 * listing, or is missing until a connect lists it here; every other entry is shared by all directories.
 */
function forSessionDirectory(servers: MetadataCache["servers"], sessionDirectory: string | undefined): MetadataCache["servers"] {
  if (sessionDirectory === undefined) return servers;
  const view: MetadataCache["servers"] = {};
  for (const [name, entry] of Object.entries(servers)) {
    const listing = entry?.byDirectory?.[sessionDirectory];
    if (!entry?.byDirectory) view[name] = entry;
    else if (listing) view[name] = { ...listing, listedIn: sessionDirectory };
  }
  return view;
}

function withoutDirectory(entry: ServerCacheEntry): Omit<ServerCacheEntry, "listedIn" | "byDirectory"> {
  const { listedIn: _directory, byDirectory: _listings, ...listing } = entry;
  return listing;
}

function listingKey(entry: ServerCacheEntry): string {
  return stableStringify({ tools: entry.tools, resources: entry.resources, prompts: entry.prompts, instructions: entry.instructions, skills: entry.skills });
}

/**
 * Places a new listing over the entry on disk. A server keeps one shared entry until a listing made in one
 * directory differs from the one made in another under the same config; from then on it keeps a listing per directory.
 * A failed discovery joins a server's per-directory listings as that directory's own, so the others survive it.
 */
function placeListing(disk: ServerCacheEntry | undefined, entry: ServerCacheEntry): ServerCacheEntry {
  const { byDirectory: _listings, ...listing } = entry;
  const directory = listing.listedIn;
  if (!directory || !disk || disk.configHash !== listing.configHash) return listing;
  const known = disk.byDirectory
    ?? (disk.listedIn && disk.listedIn !== directory && !disk.discoveryFailed && !listing.discoveryFailed
      && listingKey(disk) !== listingKey(listing)
      ? { [disk.listedIn]: withoutDirectory(disk) }
      : undefined);
  if (!known) return listing;
  const byDirectory = Object.fromEntries([
    [directory, withoutDirectory(listing)] as const,
    ...Object.entries(known).filter(([listedIn]) => listedIn !== directory),
  ].slice(0, MAX_DIRECTORY_LISTINGS));
  return { ...listing, byDirectory };
}

/**
 * The cache plus what this session already listed. Private or zero-TTL listings are never
 * persisted as valid, but this session's own listing still counts for this session.
 */
export function withSessionMetadata(
  cache: MetadataCache | null,
  config: McpConfig,
  sessionMetadata: ReadonlyMap<string, ServerCacheEntry> | undefined,
): MetadataCache | null {
  if (!sessionMetadata?.size) return cache;
  const servers = { ...cache?.servers };
  for (const [serverName, entry] of sessionMetadata) {
    const definition = config.mcpServers[serverName];
    if (!definition || isServerDisabled(definition)) continue;
    if (entry.configHash !== computeServerHash(definition)) continue;
    const { ttlMs: _sessionTtl, cacheScope: _sessionScope, ...sessionEntry } = entry;
    servers[serverName] = { ...sessionEntry, cachedAt: Date.now() };
  }
  return { version: CACHE_VERSION, servers };
}

/** Writes listings as the Pi session in `options.sessionDirectory` sees the cache (see `loadMetadataCache`). */
export function saveMetadataCache(
  cache: MetadataCache,
  options: { startupSnapshot?: MetadataCache["servers"]; sessionDirectory?: string } = {},
): void {
  updateMetadataCacheFile(options.sessionDirectory, servers => {
    const next = { ...servers };
    for (const [name, listed] of Object.entries(cache.servers)) {
      const entry = withoutSessionOnlyCatalog(listed);
      // Startup batch: a catalog is written unless disk has a newer catalog for the same config, and keeps output shapes
      // saved meanwhile. A failure marker is written only if disk is unchanged since the startup snapshot, so it never
      // destroys what another session wrote during the pass.
      const disk = servers[name];
      if (!options.startupSnapshot) {
        next[name] = entry;
      } else if (entry.discoveryFailed) {
        if (JSON.stringify(disk) === JSON.stringify(options.startupSnapshot[name])) next[name] = entry;
      } else if (disk && !disk.discoveryFailed && disk.configHash === entry.configHash) {
        if ((disk.cachedAt ?? 0) > entry.cachedAt) continue;
        const outputShapes = { ...entry.outputShapes, ...keepOutputShapes(disk, entry.configHash, entry.tools) };
        const merged = Object.keys(outputShapes).length > 0 ? { ...entry, outputShapes } : entry;
        // An Executor app catalog another pass saved since the snapshot stays, unless this listing is session-only.
        next[name] = merged.executorApps === undefined && disk.executorApps !== undefined
          ? withoutSessionOnlyCatalog({ ...merged, executorApps: disk.executorApps })
          : merged;
      } else {
        next[name] = entry;
      }
    }
    return next;
  });
}

/** A private or zero-TTL listing's Executor app catalog, and a private or expired skills listing, stay in the session that fetched them. */
function withoutSessionOnlyCatalog(entry: ServerCacheEntry): ServerCacheEntry {
  let persisted = entry;
  if (entry.skills && (entry.skills.cacheScope === "private" || !listedSkills(entry.skills))) {
    const { skills: _sessionOnly, ...rest } = entry;
    persisted = rest;
  }
  if (!persisted.executorApps || (persisted.cacheScope !== "private" && persisted.ttlMs !== 0)) return persisted;
  const { executorApps: _sessionOnly, ...rest } = persisted;
  return rest;
}

/** Reads the cache file, applies one update, and writes the result; an update returning undefined skips the write. */
function updateMetadataCacheFile(
  sessionDirectory: string | undefined,
  update: (servers: MetadataCache["servers"]) => MetadataCache["servers"] | undefined,
): void {
  const cachePath = getMetadataCachePath();
  const dir = dirname(cachePath);
  mkdirSync(dir, { recursive: true });

  // Other Pi processes save to the same file; without the lock one would overwrite what another saved meanwhile.
  const lockPath = `${cachePath}.lock`;
  const locked = lockCacheFile(lockPath);
  try {
    applyCacheFileUpdate(cachePath, sessionDirectory, update);
  } finally {
    if (locked) {
      try {
        rmdirSync(lockPath);
      } catch {
        // Another process took it over as stale.
      }
    }
  }
}

/** Creates the lock directory, waiting briefly for another holder. False means the save goes ahead without it. */
function lockCacheFile(lockPath: string): boolean {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < CACHE_LOCK_WAIT_MS / CACHE_LOCK_POLL_MS; attempt += 1) {
    try {
      mkdirSync(lockPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
    }
    let stale: boolean;
    try {
      stale = Date.now() - statSync(lockPath).mtimeMs > CACHE_LOCK_STALE_MS;
    } catch {
      continue; // Released meanwhile.
    }
    if (stale) {
      try {
        rmdirSync(lockPath);
        continue;
      } catch {
        // Someone else removed it first, or it can't be removed and the wait runs out.
      }
    }
    Atomics.wait(pause, 0, 0, CACHE_LOCK_POLL_MS);
  }
  return false;
}

function applyCacheFileUpdate(
  cachePath: string,
  sessionDirectory: string | undefined,
  update: (servers: MetadataCache["servers"]) => MetadataCache["servers"] | undefined,
): void {
  let servers: MetadataCache["servers"] = {};
  try {
    if (existsSync(cachePath)) {
      const existing = JSON.parse(readFileSync(cachePath, "utf-8")) as MetadataCache;
      if (existing && existing.version === CACHE_VERSION && existing.servers) {
        servers = { ...existing.servers };
      }
    }
  } catch {
    // Ignore parse errors and proceed with empty cache
  }

  const view = forSessionDirectory(servers, sessionDirectory);
  const updated = update(view);
  if (!updated) return;
  const next: MetadataCache["servers"] = {};
  for (const [name, entry] of Object.entries(updated)) {
    next[name] = entry === view[name] ? servers[name]! : placeListing(servers[name], entry);
  }
  // Listings this directory doesn't see stay as they are.
  for (const [name, entry] of Object.entries(servers)) {
    if (!(name in view) && !(name in next)) next[name] = entry;
  }

  const tmpPath = `${cachePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify({ version: CACHE_VERSION, servers: next }), "utf-8");
  renameSync(tmpPath, cachePath);
}

export function computeServerHash(definition: ServerEntry, environment: NodeJS.ProcessEnv = process.env): string {
  // Hash only fields that affect server identity and tool/resource output.
  // Exclude lifecycle, idleTimeout, requestTimeoutMs, debug — those are runtime behavior settings
  // that don't change which tools a server exposes.
  const isStdio = !!definition.command;
  const literalEnv = isBuiltInAgentPlugin(definition, "env") || (isStdio && definition.literalEnv === true);
  const identity: Record<string, unknown> = {
    command: resolveConfigPath(definition.command, environment),
    args: definition.args,
    socket: resolveConfigPath(definition.socket, environment),
    env: literalEnv ? definition.env : interpolateEnvRecord(definition.env, environment),
    ...(isStdio ? { inheritEnv: definition.inheritEnv !== false, literalEnv } : {}),
    cwd: isBuiltInAgentPlugin(definition, "cwd") ? definition.cwd : resolveConfigPath(definition.cwd, environment),
    url: resolveServerUrl(definition, environment),
    headers: isBuiltInAgentPlugin(definition, "headers") ? definition.headers : interpolateEnvRecord(definition.headers, environment),
    requestHeadersCommand: definition.requestHeadersCommand
      ? {
          command: interpolateEnvVars(definition.requestHeadersCommand.command, environment),
          args: definition.requestHeadersCommand.args?.map((argument) => interpolateEnvVars(argument, environment)),
          env: interpolateEnvRecord(definition.requestHeadersCommand.env, environment),
          timeoutMs: definition.requestHeadersCommand.timeoutMs,
        }
      : undefined,
    auth: definition.auth,
    protocolVersion: definition.protocolVersion,
    bearerToken: resolveBearerToken(definition, environment),
    bearerTokenEnv: definition.bearerTokenEnv,
    exposeResources: definition.exposeResources,
    includeTools: definition.includeTools,
    excludeTools: definition.excludeTools,
    // Servers may list different tools when the host has no UI. Only false is hashed so other caches stay valid.
    ...(definition.openUi === false ? { openUi: false } : {}),
  };
  const normalized = stableStringify(identity);
  return createHash("sha256").update(normalized).digest("hex");
}

/**
 * Identifies the tool definition an output shape was learned against. A shape is only used or saved while
 * the tool's description and input schema still match, since a change there can mean a different result.
 */
export function outputShapeKey(tool: Pick<CachedTool, "description" | "inputSchema">): string {
  return stableStringify({ description: tool.description ?? "", inputSchema: tool.inputSchema ?? null });
}

/**
 * Saves one tool's observed output shape into its server's cache entry, if the entry matches the running config
 * and tool. The entry comes from the same read the write replaces, so newer metadata from other Pi processes is kept.
 */
export function saveObservedOutput(
  serverName: string,
  definition: ServerEntry,
  toolName: string,
  toolKey: string,
  output: NonNullable<ServerCacheEntry["outputShapes"]>[string],
  sessionDirectory?: string,
): void {
  const configHash = computeServerHash(definition);
  updateMetadataCacheFile(sessionDirectory, servers => {
    const entry = servers[serverName];
    const cachedTool = entry?.tools?.find(tool => tool.name === toolName);
    if (!entry || !cachedTool || entry.configHash !== configHash || outputShapeKey(cachedTool) !== toolKey) return undefined;
    return { ...servers, [serverName]: { ...entry, outputShapes: { ...entry.outputShapes, [toolName]: output } } };
  });
}

/** Output shapes to carry into a rewritten cache entry: same config, not private, and only tools whose definition kept its shape key. */
export function keepOutputShapes(
  previous: ServerCacheEntry | undefined,
  configHash: string,
  tools: CachedTool[],
): ServerCacheEntry["outputShapes"] {
  if (!previous?.outputShapes || previous.configHash !== configHash || previous.cacheScope === "private") return undefined;
  const kept = Object.entries(previous.outputShapes).filter(([toolName]) => {
    const before = previous.tools?.find(tool => tool.name === toolName);
    const after = tools.find(tool => tool.name === toolName);
    return before !== undefined && after !== undefined && outputShapeKey(before) === outputShapeKey(after);
  });
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/** Adds an Executor server's app catalog to its cache entry on disk, if that entry is still the same, persistable listing. */
export function saveExecutorCatalog(
  serverName: string,
  configHash: string,
  catalog: NonNullable<ServerCacheEntry["executorApps"]>,
  sessionDirectory?: string,
): void {
  updateMetadataCacheFile(sessionDirectory, servers => {
    const entry = servers[serverName];
    if (!entry || entry.configHash !== configHash || entry.discoveryFailed || entry.cacheScope === "private" || entry.ttlMs === 0) return undefined;
    return { ...servers, [serverName]: { ...entry, executorApps: catalog } };
  });
}

/**
 * Adds one Executor app tool's full signature to the catalog on disk, if that entry is still the
 * same listing and its catalog still has the tool. Only that item changes, so a newer catalog
 * another session saved meanwhile is kept.
 * @internal
 */
export function saveExecutorSignature(serverName: string, configHash: string, path: string, signature: string, sessionDirectory: string): void {
  updateMetadataCacheFile(sessionDirectory, servers => {
    const entry = servers[serverName];
    const catalog = entry?.executorApps;
    if (!entry || entry.configHash !== configHash || !Array.isArray(catalog?.tools)) return undefined;
    const index = catalog.tools.findIndex(tool => isUsableCachedAppTool(tool) && tool.path === path);
    if (index === -1) return undefined;
    const tools = [...catalog.tools];
    tools[index] = { ...tools[index]!, signature };
    return { ...servers, [serverName]: { ...entry, executorApps: { ...catalog, tools } } };
  });
}

export function isServerCacheValid(
  entry: ServerCacheEntry,
  definition: ServerEntry,
  // 0 means no age limit: without a server-declared TTL, an entry stays valid until the next connect refreshes it.
  maxAgeMs: number = 0,
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  let configHash: string;
  try {
    configHash = computeServerHash(definition, environment);
  } catch {
    return false;
  }
  if (!entry || entry.configHash !== configHash) return false;
  if (!entry.cachedAt || typeof entry.cachedAt !== "number") return false;
  // The persistent cache is not partitioned by authorization context.
  if (entry.cacheScope === "private") return false;
  if (entry.discoveryFailed) return false;
  const declaredTtlMs = entry.ttlMs;
  if (typeof declaredTtlMs === "number" && Number.isSafeInteger(declaredTtlMs) && declaredTtlMs >= 0) {
    if (declaredTtlMs === 0) return false;
    const ageMs = Date.now() - entry.cachedAt;
    const effectiveMaxAge = maxAgeMs > 0 ? Math.min(maxAgeMs, declaredTtlMs) : declaredTtlMs;
    return ageMs < effectiveMaxAge;
  }
  if (maxAgeMs > 0 && Date.now() - entry.cachedAt > maxAgeMs) return false;
  return true;
}

export function parseDirectToolSelectors(selectors: string[]): {
  servers: Set<string>;
  tools: Map<string, Set<string>>;
} {
  const servers = new Set<string>();
  const tools = new Map<string, Set<string>>();

  for (let selector of selectors) {
    selector = selector.replace(/\/+$/, "");
    if (selector.includes("/")) {
      const [server, tool] = selector.split("/", 2);
      if (server && tool) {
        const serverTools = tools.get(server) ?? new Set<string>();
        serverTools.add(tool);
        tools.set(server, serverTools);
      } else if (server) {
        servers.add(server);
      }
    } else if (selector) {
      servers.add(selector);
    }
  }

  return { servers, tools };
}

export function getMissingConfiguredDirectToolServers(
  config: McpConfig,
  cache: MetadataCache | null,
  envOverride?: string[],
): string[] {
  const missing: string[] = [];
  const globalDirect = config.settings?.directTools;
  const envSelection = envOverride ? parseDirectToolSelectors(envOverride) : null;

  for (const [serverName, definition] of Object.entries(config.mcpServers)) {
    if (isServerDisabled(definition)) continue;
    const hasDirectTools = envSelection
      ? envSelection.servers.has(serverName) || envSelection.tools.has(serverName)
      : definition.directTools !== undefined
        ? !!definition.directTools
        : !!globalDirect;

    if (!hasDirectTools) continue;

    const serverCache = cache?.servers?.[serverName];
    if (!serverCache || !isServerCacheValid(serverCache, definition)) {
      missing.push(serverName);
    }
  }

  return missing;
}

export function reconstructToolMetadata(
  serverName: string,
  entry: ServerCacheEntry,
  prefix: ToolPrefix,
  definition: Pick<ServerEntry, "exposeResources" | "includeTools" | "excludeTools" | "toolPrefix">,
  configuredServers?: Record<string, ServerEntry>,
  cache?: MetadataCache,
  sharedSelectorCandidateIndex?: ToolSelectorCandidateIndex,
): ToolMetadata[] {
  const metadata: ToolMetadata[] = [];
  const effectivePrefix = resolveToolPrefix(definition, prefix);
  const hasToolFilters =
    (Array.isArray(definition.includeTools) && definition.includeTools.length > 0) ||
    (Array.isArray(definition.excludeTools) && definition.excludeTools.length > 0);
  const selectorCandidateIndex = hasToolFilters
    ? sharedSelectorCandidateIndex ?? (configuredServers && cache
      ? createCachedToolSelectorCandidateIndex(configuredServers, cache, prefix)
      : undefined)
    : undefined;

  for (const tool of entry.tools ?? []) {
    if (!tool?.name) continue;
    if (!isUiToolVisibleToModel(tool.uiVisibility)) {
      continue;
    }
    if (!isToolAllowed(tool.name, serverName, effectivePrefix, definition.includeTools, definition.excludeTools, selectorCandidateIndex)) {
      continue;
    }

    const name = formatToolName(tool.name, serverName, effectivePrefix);
    const annotations = extractToolAnnotations(tool.annotations);
    metadata.push({
      name,
      originalName: tool.name,
      description: tool.description ?? "",
      ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
      ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
      ...(tool.uiResourceUri !== undefined ? { uiResourceUri: tool.uiResourceUri } : {}),
      ...(tool.uiVisibility !== undefined ? { uiVisibility: tool.uiVisibility } : {}),
      ...(tool.uiStreamMode !== undefined ? { uiStreamMode: tool.uiStreamMode } : {}),
      ...(annotations !== undefined ? { annotations } : {}),
    });
  }

  if (definition.exposeResources !== false) {
    for (const resource of entry.resources ?? []) {
      if (!resource?.name || !resource?.uri) continue;
      const baseName = `read_${resourceNameToToolName(resource.name)}`;
      if (!isToolAllowed(baseName, serverName, effectivePrefix, definition.includeTools, definition.excludeTools, selectorCandidateIndex)) {
        continue;
      }

      const name = formatToolName(baseName, serverName, effectivePrefix);
      metadata.push({
        name,
        originalName: baseName,
        description: resource.description ?? `Read resource: ${resource.uri}`,
        resourceUri: resource.uri,
      });
    }
  }

  const unique = resolveUniqueNameOwnership(metadata, (tool) => tool.name).unique;
  const takenNames = new Set(unique.map((tool) => tool.name));
  return [...unique, ...executorAppToolMetadata(serverName, entry, effectivePrefix, definition, selectorCandidateIndex, takenNames)];
}

/**
 * The tool metadata of an Executor server's cached app tools, named by canonical path, after
 * includeTools/excludeTools. Executor's own `tools.executor.*` tools are never app tools, and an
 * app tool never takes an adapter name in `takenNames` or one an earlier app tool took, so the
 * first in Executor's order wins; without `takenNames` (the Pi registry, which hashes shared
 * names) names are not checked. Executor gives no JSON Schema, so the input is any object and the
 * description carries the TypeScript input type. A corrupt cached item is skipped.
 */
export function executorAppToolMetadata(
  serverName: string,
  entry: ServerCacheEntry,
  effectivePrefix: ToolPrefix,
  definition: Pick<ServerEntry, "includeTools" | "excludeTools">,
  selectorCandidateIndex: ToolSelectorCandidateIndex | undefined,
  takenNames: ReadonlySet<string> | undefined,
): ToolMetadata[] {
  const metadata: ToolMetadata[] = [];
  const taken = takenNames ? new Set(takenNames) : undefined;
  for (const tool of (entry.executorApps?.tools ?? []).slice(0, EXECUTOR_APP_TOOL_CAP)) {
    if (!isUsableCachedAppTool(tool) || !isExecutorAppToolAllowed(tool, serverName, effectivePrefix, definition, selectorCandidateIndex)) continue;
    const name = formatToolName(tool.canonicalPath, serverName, effectivePrefix);
    if (taken) {
      if (taken.has(name)) continue;
      taken.add(name);
    }
    metadata.push({
      name,
      originalName: tool.canonicalPath,
      description: `${tool.description ? `${tool.description}\n\n` : ""}Executor app tool ${tool.canonicalPath}. Input: ${tool.inputType}${tool.inputTruncated ? " (cut short by Executor)" : ""}`,
      inputSchema: { type: "object", properties: {} },
      executorPath: tool.path,
    });
  }
  return metadata;
}

/** A cached catalog item with the fields every reader needs; a corrupt cache file can hold anything. */
export function isUsableCachedAppTool(tool: unknown): tool is CachedExecutorAppTool {
  const candidate = tool as Partial<CachedExecutorAppTool> | null | undefined;
  return typeof candidate?.canonicalPath === "string" && candidate.canonicalPath !== "" && typeof candidate.path === "string";
}

/** Executor lists its own admin API as `tools.executor.*`; those are never app tools. */
export function isExecutorOwnTool(tool: Pick<CachedExecutorAppTool, "canonicalPath">): boolean {
  return tool.canonicalPath.startsWith("executor.");
}

/** Whether one of an Executor server's catalog tools is an app tool its includeTools/excludeTools allow. */
export function isExecutorAppToolAllowed(
  tool: Pick<CachedExecutorAppTool, "canonicalPath">,
  serverName: string,
  effectivePrefix: ToolPrefix,
  definition: Pick<ServerEntry, "includeTools" | "excludeTools">,
  selectorCandidateIndex?: ToolSelectorCandidateIndex,
): boolean {
  return !isExecutorOwnTool(tool)
    && isToolAllowed(tool.canonicalPath, serverName, effectivePrefix, definition.includeTools, definition.excludeTools, selectorCandidateIndex);
}

export function createCachedToolSelectorCandidateIndex(
  configuredServers: Record<string, ServerEntry>,
  cache: MetadataCache,
  prefix: ToolPrefix,
): ToolSelectorCandidateIndex {
  const candidates = new Set<string>();
  for (const [serverName, definition] of Object.entries(configuredServers)) {
    const entry = cache.servers[serverName];
    if (!entry || !isServerCacheValid(entry, definition) || isServerDisabled(definition)) continue;
    const effectivePrefix = resolveToolPrefix(definition, prefix);
    for (const tool of entry.tools ?? []) {
      if (!isUiToolVisibleToModel(tool.uiVisibility)) continue;
      for (const candidate of getToolNameCandidates(tool.name, serverName, effectivePrefix, false)) candidates.add(candidate);
    }
    if (definition.exposeResources !== false) {
      for (const resource of entry.resources ?? []) {
        const baseName = `read_${resourceNameToToolName(resource.name)}`;
        for (const candidate of getToolNameCandidates(baseName, serverName, effectivePrefix, false)) candidates.add(candidate);
      }
    }
    for (const tool of (entry.executorApps?.tools ?? []).slice(0, EXECUTOR_APP_TOOL_CAP)) {
      if (!isUsableCachedAppTool(tool) || isExecutorOwnTool(tool)) continue;
      for (const candidate of getToolNameCandidates(tool.canonicalPath, serverName, effectivePrefix, false)) candidates.add(candidate);
    }
  }
  return createToolSelectorCandidateIndex(candidates);
}

export function serializeTools(tools: McpTool[]): CachedTool[] {
  return tools
    .filter(t => t?.name)
    .map(t => {
      const uiResourceUri = tryGetToolUiResourceUri(t);
      const uiVisibility = extractUiToolVisibility(t._meta);
      const uiStreamMode = extractToolUiStreamMode(t._meta);
      const annotations = extractToolAnnotations(t.annotations);
      return {
        name: t.name,
        ...(t.description !== undefined ? { description: t.description } : {}),
        ...(t.inputSchema !== undefined ? { inputSchema: t.inputSchema } : {}),
        ...(t.outputSchema !== undefined ? { outputSchema: t.outputSchema } : {}),
        ...(uiResourceUri !== undefined ? { uiResourceUri } : {}),
        ...(uiVisibility !== undefined ? { uiVisibility } : {}),
        ...(uiStreamMode !== undefined ? { uiStreamMode } : {}),
        ...(annotations !== undefined ? { annotations } : {}),
      };
    });
}

export function serializeResources(resources: McpResource[]): CachedResource[] {
  return resources
    .filter(r => r?.name && r?.uri)
    .map(r => ({
      uri: r.uri,
      name: r.name,
      ...(r.description !== undefined ? { description: r.description } : {}),
    }));
}

/**
 * A skills listing as the cache keeps it: URI, name and description, each bounded, and at most `MAX_CACHED_SKILLS` rows.
 * @internal
 */
export function serializeSkills(
  skills: ReadonlyArray<{ uri: string; frontmatter: { name: string; description: string } }>,
  hints: { expiresAt?: number; cacheScope?: "public" | "private" } = {},
): NonNullable<ServerCacheEntry["skills"]> {
  const listed = skills.filter(skill => skill.uri.length <= MAX_SKILL_URI).slice(0, MAX_CACHED_SKILLS).map(({ uri, frontmatter }) => ({
    uri, name: frontmatter.name.slice(0, MAX_SKILL_NAME), description: frontmatter.description.slice(0, MAX_SKILL_DESCRIPTION),
  }));
  return { listed, ...(listed.length < skills.length ? { total: skills.length } : {}), ...hints };
}

/**
 * The skills of a listing that hasn't expired, with how many the server listed; undefined when there is none.
 * A corrupt cache file can hold anything, so rows without a string URI, name and description are left out.
 * @internal
 */
export function listedSkills(
  listing: ServerCacheEntry["skills"],
  now = Date.now(),
): { skills: CachedSkill[]; total: number } | undefined {
  if (!Array.isArray(listing?.listed)) return undefined;
  if (typeof listing.expiresAt === "number" && listing.expiresAt <= now) return undefined;
  const skills = listing.listed.filter((skill: Partial<CachedSkill> | null) =>
    typeof skill?.uri === "string" && typeof skill.name === "string" && typeof skill.description === "string");
  return { skills, total: Math.max(typeof listing.total === "number" ? listing.total : 0, skills.length) };
}

export function serializePrompts(prompts: McpPrompt[]): CachedPrompt[] {
  return (prompts ?? [])
    .filter(prompt => prompt?.name)
    .map(prompt => ({
      name: prompt.name,
      ...(prompt.title !== undefined ? { title: prompt.title } : {}),
      ...(prompt.description !== undefined ? { description: prompt.description } : {}),
      ...(Array.isArray(prompt.arguments)
        ? {
            arguments: prompt.arguments.filter(argument => argument?.name).map(argument => ({
              name: argument.name,
              ...(argument.description !== undefined ? { description: argument.description } : {}),
              ...(argument.required !== undefined ? { required: argument.required } : {}),
            })),
          }
        : {}),
    }));
}

export function reconstructPromptMetadata(
  serverName: string,
  prompts: ReadonlyArray<McpPrompt | CachedPrompt>,
  prefix: ToolPrefix,
  definition?: Pick<ServerEntry, "toolPrefix">,
): PromptMetadata[] {
  const effectivePrefix = resolveToolPrefix(definition, prefix);
  return (prompts ?? []).filter(prompt => prompt?.name).map(prompt => {
    const args: McpPromptArgument[] = Array.isArray(prompt.arguments)
      ? prompt.arguments.filter(argument => argument?.name).map(argument => ({
          name: argument.name,
          ...(argument.description !== undefined ? { description: argument.description } : {}),
          ...(argument.required !== undefined ? { required: argument.required } : {}),
        }))
      : [];
    return {
      serverName,
      originalName: prompt.name,
      commandName: formatPromptCommandName(prompt.name, serverName, effectivePrefix),
      ...(prompt.title !== undefined ? { title: prompt.title } : {}),
      description: prompt.description ?? "",
      arguments: args,
    };
  });
}

function tryGetToolUiResourceUri(tool: McpTool): string | undefined {
  try {
    return getToolUiResourceUri({ _meta: tool._meta });
  } catch {
    return undefined;
  }
}
