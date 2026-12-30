# Configuration

Where the adapter reads MCP servers from, which file wins, how project servers are trusted, every `settings` key, and the `scriptTools` key.

## Setup panel

**Interactive configuration:** Run `/mcp-adapter` (or `/mcp`) to open an interactive panel showing all servers with connection status, tools, and direct/proxy toggles. You can reconnect servers, toggle tools between direct and proxy, and enable or disable servers (`ctrl+d`) from the same overlay. For OAuth, press Enter on a server that needs auth or `ctrl+a` on any OAuth server, or `ctrl+p` to [import sign-ins from Pi's built-in MCP](auth.md#import-a-sign-in-from-pis-built-in-mcp) when there are any. The Save action defaults to `ctrl+s` and can be remapped with the `mcp.panel.save` keybinding.

**Open the panel from a key:** To open the panel without clearing a prompt you are typing, bind `mcp.panel.open` in Pi's [`keybindings.json`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/keybindings.md), for example `{ "mcp.panel.open": "alt+m" }`, then run `/reload`. You can bind one key or a list of keys. There is no default key.

**Guided first-run setup:** Run `/mcp-adapter setup` to choose the normal write target for new shared servers — project `.mcp.json` or global `~/.config/mcp/mcp.json` — inspect detected shared MCP files, adopt compatibility imports from other hosts, open discovered config paths, preview exact before/after file diffs for writes, scaffold a minimal selected config, add a curated known server (DeepWiki, Context7, Parallel Search, Tavily Search, Notion, GitHub (signs in with the GitHub CLI token from `gh auth token`), Chrome DevTools, or Figma (desktop) when the Figma app is installed), or quick-add RepoPrompt into a standard/shared MCP file.

**Figma:** Figma's remote server, `https://mcp.figma.com/mcp`, only accepts approved clients, and Pi isn't approved yet. Use the Figma desktop app's local server instead: run `/mcp-adapter setup` and add Figma (desktop). It needs a Dev or Full seat on a paid Figma plan; to turn it on, open a Design file, switch to Dev Mode (Shift+D), and click "Enable desktop MCP server" in the inspect panel.

## File Layout

Use shared MCP files when you want one setup to work across hosts, and adapter-owned files for adapter-specific overrides or settings.

| File | Purpose |
|------|---------|
| `~/.config/mcp/mcp.json` | User-global shared MCP config |
| `~/.agents/mcp.json` | User-global tool-agnostic MCP config |
| `~/.agents/mcp/mcp.json` | User-global tool-agnostic MCP config |
| `.mcp.json` | Project-local shared MCP config |
| `<Pi agent dir>/mcp.json` | Pi's own MCP config; read on Pi 0.99 and later (see below) |
| `<Pi agent dir>/mcp-adapter.json` | Global adapter settings, imports, and overrides (`~/.pi/agent/mcp-adapter.json` by default) |
| `.pi/mcp.json` | Pi's own project MCP config; read on Pi 0.99 and later (see below) |
| `.pi/mcp-adapter.json` | Project adapter settings and overrides |

For local stdio servers, a leading `~/` is expanded to the current user's home
directory in `command`, `args`, and `cwd`. On Windows, the equivalent `~\\`
form is supported too; on POSIX, backslashes remain literal filename
characters. Bare commands such as
`node`, `bunx`, or `git` continue to resolve through `PATH`.
Built-in Agent Plugin arguments remain literal; this path expansion applies to native and shared MCP configuration.

Pi-specific files are the write targets for imported or shared global servers when Pi needs to persist adapter-only settings such as `directTools`.

Preferred user-global shared config: `~/.config/mcp/mcp.json` (for all projects). Pi also reads the tool-agnostic global paths `~/.agents/mcp.json` and `~/.agents/mcp/mcp.json` as compatibility inputs.

On Pi 0.99 and later, the adapter also reads Pi's own `<Pi agent dir>/mcp.json` and `.pi/mcp.json`, so servers added with `pi mcp add` work here. It reads only their `mcpServers` and translates each entry:

| Pi field | Adapter field |
|---|---|
| `command`, `args`, `env`, `cwd`, `url`, `headers`, `description` | same |
| `type: "stdio"`, `"http"`, `"streamable-http"` | dropped |
| `enabled: false` | `disabled: true` |
| `timeout` (seconds) | `requestTimeoutMs` |
| `oauth.clientId`, `clientSecret`, `scope`, `clientName` | same |
| `oauth.callbackPort` | `oauth.redirectUri: "http://127.0.0.1:<port>/callback"` |
| `oauth.callbackUrl` | `oauth.redirectUri`; without a port it gets `callbackPort`, or `{port}` |
| `exposure: "direct"` / `"deferred"` / `"codemode"` / `"hidden"` | `directTools: true` / `directTools: "search"` / proxy only / `disabled: true` |
| `toolExposure` exact names set to `"direct"` | `directTools: [names]` |
| `toolExposure` entries set to `"hidden"` | `excludeTools`, which can hide more than Pi's `hidden` |
| `auth: { "provider": ... }` | same; user-global file only, see [Pi provider tokens](auth.md#pi-provider-tokens) |

Entries with `type: "sse"`, and entries Pi rejects, are skipped. Other settings without an exact equivalent, such as a per-tool `codemode` or `deferred`, are ignored, and the server keeps its server-level setting. Top-level `settings`, `imports`, `claudePlugins`, `scriptTools`, and `mcp-servers` are adapter keys; they are ignored too and belong in `mcp-adapter.json`. Everything skipped or ignored is reported once per file at startup, and a loaded server's ignored settings are also listed under it in `/mcp-adapter`.

A server in `.pi/mcp.json` replaces the same-named server from `<Pi agent dir>/mcp.json` as a whole, as in Pi. The adapter never writes Pi's files; changes such as direct tools go to the `mcp-adapter.json` in the same folder. `.pi/mcp.json` servers need project trust and approval like `.mcp.json` servers. Exclusive mode reads neither file.

On Pi 0.84 to 0.87, the adapter does not read either file. If you used one with this adapter, rename it to `mcp-adapter.json` (merge the files if the target exists).

### Pi's built-in MCP

On Pi 0.99 and later, the adapter replaces Pi's built-in MCP extension in sessions, except when a host supplies its own config through [`createMcpAdapter()`](extension-api.md#sdk-configuration). Both register `/mcp`, and Pi leaves the built-in out when another extension does, so `/mcp` opens the adapter and only the adapter connects the servers in Pi's `mcp.json` files.

While the built-in is turned on, Pi warns at every startup and `/reload` that it was not loaded. So on the first start after you install or update the adapter, the adapter turns it off for you: it adds `"-builtin:mcp"` to `extensions` in Pi's user `settings.json`, the same entry `pi config` writes, and says so once. Pi has already loaded its extensions by then, so that one start still shows its warning; it needs no action. It skips this when the process was given a config path with `--mcp-config` or the `configPath` option, so a one-off run such as `pi -e <adapter> --mcp-config <file> -p ...` leaves your settings alone; the adapter still owns `/mcp` in that process. It never changes project settings and leaves any existing `builtin:mcp` entry alone, so turning the built-in back on under Built-in extensions in `pi config` sticks. If you remove the adapter, turn the built-in back on there to get Pi's MCP support again.

Pi's shell commands `pi mcp add`, `list`, `login`, and `logout` still use Pi's own files. Servers added with `pi mcp add` are read as described above. Sign-ins made with `pi mcp login` stay in Pi's `mcp-auth.json`: the adapter can [import them](auth.md#import-a-sign-in-from-pis-built-in-mcp), but later sign-ins and sign-outs on either side are not shared.

Host-specific configs are detected and shown by `/mcp-adapter setup` and `pi-mcp-adapter init`, but they are compatibility inputs rather than normal setup paths and are not loaded automatically. The normal `/mcp-adapter` panel does not scan host-specific files when `settings.hostConfigDiscovery` is `"off"`. To explicitly opt in to host-config fallback discovery, set `settings.hostConfigDiscovery` to `"on"` or run `pi-mcp-adapter init --discover-host-configs`. The default is `"off"`; `"prompt"` is available for integrations that want detection without activation. Host configs are lower precedence than every normal config source, and `/mcp-adapter setup` continues to offer explicit import adoption. Discovery reports source paths, provenance, and same-name conflicts; it never writes to external host files or silently launches commands from them.

## Precedence

Precedence is (later entries win):

1. `~/.config/mcp/mcp.json`
2. `~/.agents/mcp.json`
3. `~/.agents/mcp/mcp.json`
4. `<Pi agent dir>/mcp.json` (Pi 0.99 and later)
5. `<Pi agent dir>/mcp-adapter.json`
6. opted-in ancestors, farthest first: `.mcp.json`, `.pi/mcp-adapter.json`
7. `.mcp.json`
8. `.pi/mcp.json` (Pi 0.99 and later)
9. `.pi/mcp-adapter.json`

Ancestor discovery is off by default. To opt in, set `settings.ancestorConfigRoots` in a user-global source (`~/.config/mcp/mcp.json`, either `~/.agents` MCP file, or the global `mcp-adapter.json`) or in the explicitly selected `--mcp-config`/`configPath` file, for example `"ancestorConfigRoots": ["~/work/team"]`. Each root must be an explicit absolute path or `~/...` and resolve to an existing directory under `$HOME`. Roots that do not contain the canonical cwd are ignored. If several roots match, only the nearest (deepest) is used. Project files cannot enable discovery or extend the boundary.

Within the selected root, `.mcp.json` and `<configDir>/mcp-adapter.json` load from the root through parent(cwd), farthest first. Nearer directories override farther ones, adapter config overrides shared config within each directory, and cwd files win over ancestors. Search never goes above the configured root or `$HOME`; the boundary limits discovery but is not a file-ownership or symlink-target sandbox. Only configure roots whose project files you trust.

`/mcp-adapter disable <server>` and `/mcp-adapter enable <server>` persist only the `disabled` field in the project-local `.pi/mcp-adapter.json`, the highest-precedence adapter layer, and say which file they wrote. Save in the `/mcp` panel writes the same file, and the panel names it while a `ctrl+d` change is waiting to be saved. Exclusive mode never reads that file, so there the commands and Save refuse and name the config file to edit instead. The source file is never rewritten and credentials are never copied. Run `/reload` after changing the flag so registered tool surfaces are refreshed. Supplied in-memory `createMcpAdapter({ config })` configurations are isolated and do not read or write this project override; the commands are unavailable in that mode.

## Project Config

Prefer `.mcp.json` for project-local shared MCP config and `~/.config/mcp/mcp.json` for user-global shared MCP config. Use `.pi/mcp-adapter.json` for adapter-specific project overrides. Project files override user-global sources.

Entries for the same server merge field by field, but credentials (`headers`, bearer tokens, `oauth`, and the other auth fields) stay with the `url` they were written for: when a higher-precedence file sets a different `url`, the lower file's credentials are not sent, and the adapter says so at startup, naming both files. The notice covers config files and their imports; a url change between two files of the same host (such as global and project `opencode.json`), or for a server from a package or plugin, drops credentials the same way without a notice.

One file may set only `lifecycle` or other settings for a server whose `command`, `url`, or `socket` comes from another file. After merging, an enabled server needs exactly one of the three. One with none, or with more than one, is not started, and the adapter says so once at startup, naming the files that declared it.

## Import Existing Configs

Shared MCP files are loaded automatically. Use `imports` only for host-specific config formats that are not already covered by `.mcp.json` or `~/.config/mcp/mcp.json`.

```json
{
  "imports": ["cursor", "claude-code", "claude-desktop", "opencode"],
  "mcpServers": { }
}
```

Supported compatibility imports: `cursor`, `claude-code`, `claude-desktop`, `opencode`, `vscode`, `windsurf`, `codex`

`pi-mcp-adapter init` detects these host-specific configs and adds missing imports to the Pi agent dir config for you. The `opencode` import reads OpenCode V1 `mcp` entries from both `~/.config/opencode/opencode.json` and the project `opencode.json`, with project fields taking precedence. It is explicit-import only; OpenCode V2, inline content, managed configs, and remote discovery are not supported. A server's variables come from `environment`, and the import also accepts `env` as another name for it; `environment` wins when both are set. OpenCode itself reads only `environment`. Other keys outside OpenCode's schema are ignored, as OpenCode ignores them, and reported once at startup, under the server in `/mcp-adapter`, and in `pi-mcp-adapter doctor`.

## Project server trust

Servers defined or changed by project-scoped MCP files (`.mcp.json`, `.pi/mcp-adapter.json`, and opted-in ancestor project files) do not run merely because a repository was opened. This includes servers brought in through project `imports`, `claudePlugins`, `settings.agentPluginPaths`, repo-local host config files (even when imports or discovery are enabled globally), or Pi packages listed in project `.pi/settings.json`. If Pi reports the project as untrusted, the adapter blocks them. In a trusted interactive session, the adapter shows the source file and command or URL and asks once before the first connection. The prompt starts on "Don't allow", so pressing Enter blocks the server for that session and `/reload` asks again. The approval is stored under the Pi agent directory and is tied to the canonical project path, server name, and complete effective definition; changing the definition requires a new approval. Git worktrees of one repository share approvals for the same folder, so a new worktree only asks when its definition differs. This covers regular, bare, and `--separate-git-dir` repositories; the one exception is the main checkout of a `--separate-git-dir` repository, which git records no link to, so it asks once on its own. Blocked servers are identified in the panel, while MCP status includes the required trust or approval action.

[Script tools](#script-tools) set in project files follow the same rules: they load only when Pi trusts the project and you approve each one, with its own prompt.

In print, JSON, and RPC sessions, an unapproved project server or script tool is skipped. To intentionally allow project servers and script tools in trusted headless sessions, set `"projectServers": "allow"` in the **user-global** `settings` object. The default is `"ask"`; project files cannot change this policy. Explicit config files, programmatic configuration, global/import/plugin servers, and runtime registrations retain their existing behavior. Project servers are always excluded from extension-load initialization and are admitted only after `session_start` supplies Pi's trust context.

A script that opens interactive sessions nobody is watching, for example one Pi per new git worktree, can start Pi with `--mcp-project-servers allow`. That process then starts unapproved project servers and loads unapproved project script tools without asking, in every session mode, but only while Pi reports the project as trusted; nothing is saved to the approval store. Use it only for folders whose project config you control: Pi treats a folder that has a `.mcp.json` and no `.pi` resources as trusted without asking, so the flag runs whatever that file defines. Typing `pi` without the flag keeps the approval prompt.

## Check servers from a shell

`pi-mcp-adapter doctor` loads the config a session in the current directory would (including Pi's own `mcp.json` files when `pi --version` reports 0.99 or later), gives each enabled server 15 seconds to connect and list its tools, and prints one line per server: name, state (`ok`, `failed`, `needs-auth`, `blocked`, or `disabled`), tool count, and the error or a hint. Secret commands (`!command` values) run with their own timeouts. `--json` prints the same report as a JSON array. It exits 1 when an enabled server fails or needs a sign-in; blocked and disabled servers don't count.

Project servers follow the trust and approval rules above as in a non-interactive session. Like Pi, doctor trusts a project without trust-requiring Pi resources (such as `.pi/settings.json` or a project `.agents/skills`). Otherwise it needs Pi's stored trust decision for the project, because it can't run the Pi extensions a session asks first. It loads Pi from where the CLI is installed, or else from the Pi install behind the `pi` on PATH, whether npm or Pi's own installer made it; if neither works, the project is treated as untrusted. Doctor never starts OAuth: a server without a stored sign-in is reported as `needs-auth`; sign in with `/mcp-auth <server>` in Pi. Errors show only what the adapter can state itself, such as the HTTP status, network error code, or endpoint probe result; doctor never prints server output, response bodies, or configured secrets. Run a failing command directly to see its output.

## Lifecycle Modes

- **`lazy`** (default) — Don't stay connected at startup: a server without cached metadata (new, changed config, or past a server-declared TTL) connects once to cache its tools, then disconnects. Connect on first tool call. Disconnect after idle timeout. Cached metadata keeps search/list working without connections.
- **`eager`** — Connect at startup but don't auto-reconnect if the connection drops. No idle timeout by default (set `idleTimeout` explicitly to enable).
- **`keep-alive`** — Connect at startup. Remote HTTP servers refresh their tool catalog during health checks, before user input, and before adapter-triggered turns, reconnecting when the server reports that the session expired. No idle timeout. Use for servers you always need available.
- **`lazy-keep-alive`** — Don't connect at startup unless the server has no cached metadata. Connect on first tool call (like `lazy`). Once spawned, never idle-shut down and use the same catalog refresh and reconnect checks as `keep-alive`. Use for servers that are expensive to start but should stay resident after their first use.

For remote HTTP keep-alive servers, the authoritative `tools/list` refresh is also the fallback when `list_changed` notifications are unavailable or their stream is lost. Each `tools/list` or `ping` request is capped at 5 seconds, up to 10 servers are checked concurrently, and transient failures use bounded backoff. A successful refresh updates metadata without reconnecting; a response proving that the HTTP session expired triggers a full reconnect and reinstalls the notification handlers. Dynamic direct-tool registration follows the refreshed metadata unless `freezeDirectTools` is enabled.

When any enabled server uses `eager` or `keep-alive`, initialization also starts when the extension loads. This supports hosts that embed Pi programmatically and never emit `session_start`; if a session does start later, the session-owned runtime supersedes the load-time runtime.

## How idle shutdown works

This applies to local stdio servers. Closing an HTTP or `rmcp-mux` connection doesn't stop the upstream service ([rmcp-mux](servers.md#shared-mcp-processes-with-rmcp-mux)).

**Timing.** A server can be stopped once `idleTimeout` minutes (default 10) have passed since its last completed activity. A check runs every 30 seconds and stops idle servers one at a time, so a server stops up to about 30 seconds after the timeout, later if a check is still running. The timeout is a minimum, not an exact deadline. In the [benchmark](pi-builtin-comparison.md#measured-with-100-servers), servers with `idleTimeout: 1` stopped 89 to 90 seconds after their last call. A stopped server starts again on its next call, which adds its startup time to that call.

**What counts as in use.** A server is never stopped while:

- a tool call is running, including one waiting for approval
- an MCP UI page for it is open; the page's heartbeat every 10 seconds counts as activity, and the normal timer resumes once the page closes

Accepting a browser (URL) request from the server, and its completion, also count as activity.

**What ignores the timer.** `keep-alive`, `lazy-keep-alive`, `eager` unless the server sets `idleTimeout`, and `idleTimeout: 0`, set globally or on the server. Use `lazy-keep-alive` or `idleTimeout: 0` for servers that hold state you don't want to lose between calls.

**Startup discovery.** When a session starts, a server without valid cached tools (new, changed config, corrupt cache, or past a TTL the server declared) is connected once to read its tools, 10 at a time. Plain `lazy` servers are closed as soon as their tools are captured, before the next server starts, and all entries from the pass are saved in one cache write. `lazy-keep-alive`, `idleTimeout: 0`, and servers that need sign-in are not closed. A `lazy` or `lazy-keep-alive` server whose cached entry is private (sign-in-scoped) is not discovered at startup.

A `lazy` [Executor](prompts-and-ui.md#executor-app-tools) server stays connected after discovery until it has read its app catalog, and one whose cache has no catalog yet is connected at startup to read it.

**Failed discovery.** A `lazy` or `lazy-keep-alive` server that fails discovery or needs sign-in is tried once per config. Later sessions don't start it at startup until a setting that defines the server changes (such as its command, arguments, environment, or URL; `lifecycle`, `idleTimeout`, `requestTimeoutMs`, and `debug` don't count), the cache file is missing or corrupt, or it connects successfully, for example when you use it. Temporary HTTP outages are retried next session. `eager` and `keep-alive` servers connect at every start.

## Settings

```json
{
  "settings": {
    "toolPrefix": "server",
    "allowInstall": false,
    "idleTimeout": 10,
    "requestTimeoutMs": 30000,
    "deferWithMissingMetadata": false,
    "showStatusIcon": true,
    "mcpFooterStatus": "full",
    "toolResultRendering": "compact",
    "collapsedResultLines": 1,
    "notifyOnStartupConnect": true,
    "warnOnLargeDirectTools": true,
    "hostConfigDiscovery": "off",
    "projectServers": "ask",
    "approveTools": ["github_delete_*", "notion_update_*"],
    "oauthDir": ".pi/mcp-oauth",
    "trace": {
      "enabled": true,
      "file": ".pi/mcp-traces/mcp.jsonl",
      "maxBytes": 262144,
      "maxEvents": 10000
    }
  },
  "mcpServers": { }
}
```

| Setting | Description |
|---------|-------------|
| `toolPrefix` | `"server"` (default), `"short"` (strips `-mcp` suffix), `"none"`, or `"mcp"` (prefixes with `mcp__`, using server-mode normalization). Per-server `toolPrefix` overrides this for that server. A prefixed name over 64 characters, the limit most providers set, is cut and ends in an 8-character hash of the full name; selectors may still use the full name. |
| `allowInstall` | Allow URL installation through the `mcp` tool (default: `true`). Set to `false` to block it. |
| `allowScriptToolSave` | Allow the `mcp` tool to save a script as a script tool after you approve it (default: `true`). Set to `false` to block it and remove its line from the `mcp` tool description. |
| `idleTimeout` | Global idle timeout in minutes (default: 10, 0 to disable) |
| `requestTimeoutMs` | Global request timeout in milliseconds for live MCP calls (if omitted or `<= 0`, the MCP SDK default timeout is used). For a tool call, the timeout restarts whenever the tool reports progress; task-augmented calls instead apply it to each task request |
| `deferWithMissingMetadata` | Allow lazy startup to defer when persisted metadata is missing or invalid (default: `false`). See [Direct Tools](tools.md#direct-tools) for the startup tradeoff. |
| `showStatusIcon` | Show the plug icon in MCP status and connection text (default: `true`). Set to `false` for plain `MCP: ...` text. |
| `mcpFooterStatus` | MCP footer verbosity: `"full"` (default), `"compact"` for `MCP connected/enabled`, or `"off"` to clear the persistent footer status. `/mcp-adapter status` remains available. |
| `toolResultRendering` | MCP tool result row style: `"compact"` (default) uses self-rendered rows, or `"boxed"` restores the legacy Pi boxed tool row. |
| `collapsedResultLines` | Number of result text lines to show before expansion: `1`, `2`, or `3`. Defaults to `1` in compact mode and `3` in boxed mode. |
| `notifyOnStartupConnect` | Show successful startup connection notices (default: `true`). Set to `false` to suppress routine `MCP: N servers connected (M tools)` notices. Connection errors and authentication warnings remain visible. |
| `hostConfigDiscovery` | Host-specific config policy: `"off"` (default), `"prompt"` (detect/report only), or `"on"` (explicitly load detected host configs as the lowest-precedence fallback) |
| `projectServers` | Admission policy for project servers and project script tools in trusted headless sessions: `"ask"` (default, skip unapproved ones) or `"allow"`. Only user-global or explicitly selected config may set it; project files are ignored. |
| `ancestorConfigRoots` | Trusted absolute or `~/...` roots for opt-in ancestor config discovery. Only user-global or explicitly selected config may set it; roots outside cwd are ignored and the deepest matching root is used. |
| `agentPluginPaths` | Agent Plugins package directories to load MCP servers from. Relative paths resolve from the active project cwd. |
| `approveTools` | `true` to require approval before every MCP tool call, `"destructive"` to require it for tools the server does not mark read-only or non-destructive, or an array of glob patterns such as `["github_delete_*", "notion_update_*"]`. Per-server `approveTools` overrides this. |
| `oauthDir` | Legacy OAuth `tokens.json` import directory for this MCP config. Relative paths resolve from the active project cwd. `MCP_OAUTH_DIR` still wins when set. Persistent OAuth credentials are stored in the OS credential store, not this directory. |
| `oauthCredentialStore` | Set explicitly to `"encrypted-file"` for externally keyed AES-256-GCM storage (notably Windows OpenSSH network logons). Requires `PI_MCP_ADAPTER_OAUTH_FILE_KEY`; absent uses the OS credential store. |
| `mcpServers.<name>.oauth.authorizationParams` | Extra authorization URL parameters for provider-specific OAuth extensions. Flow-owned parameters such as `client_id`, `redirect_uri`, `scope`, `state`, `code_challenge`, `response_type`, and `resource` cannot be overridden. |
| `directTools` | Global default for all servers (default: false). `true`, `false`, or `"search"`. Per-server overrides this. On Pi 0.99 and later, `"search"` tools are Pi deferred tools; see [search-activated direct tools](tools.md#search-activated-direct-tools). Every other cached tool is also a Pi deferred tool named `mcp__<server>__<tool>`, whatever this is set to; see [codemode and tool_search](tools.md#codemode-and-tool_search). |
| `namespaceProxyTools` | Register per-server `mcp__<server>` wrappers (default: true). Set to `false` to omit them from the model's tool list; `mcp` and direct tools are unaffected. References such as `mcp:<server>` that rely on a wrapper will no longer resolve. Run `/reload` after changing this setting. |
| `strictDirectToolArguments` | Validate direct-tool inputs against their advertised schemas and recover one JSON string layer for object and array properties (default: false). |
| `directToolResultDetails` | Direct-tool result details: `"lean"` (default) or `"bounded"` to retain the guarded raw MCP result. |
| `warnOnLargeDirectTools` | Show the advisory when 75 or more direct tools resolve (default: `true`). Set to `false` to suppress only this advisory. |
| `freezeDirectTools` | Keep direct-tool registration stable after the initial sync so metadata updates and explicit reconnects do not rebuild the system prompt. Proxy/search/cache metadata still refreshes. Default: false. |
| `exposeResources` | Expose MCP resources as tools (default: `true`). Set to `false` to disable globally across all servers. Per-server `exposeResources` overrides this. |
| `semanticSearch` | Semantic tool search through a Pi classifier model: `allowedServers`, `model` (`"provider/id"`), `candidateLimit` and `minProbability`. On by default for every enabled server when `model` is set or Pi has a credential for a default Jev model; `false` turns it off. Run `/mcp-adapter semantic setup` to choose the servers ([Semantic search](scripting.md#semantic-search)). |
| `extraction` | Read typed values from MCP tool results with Cloudflare's Clairic model: `allowedServers` (required, the servers whose results may be sent) and `model` (`"cloudflare-workers-ai/clairic"` or `"cloudflare-ai-gateway/clairic"`). Off unless set; adds the `extract` parameter to `mcp` ([Typed values from tool results](scripting.md#typed-values-from-tool-results)). |
| `disableProxyTool` | Hide the `mcp` proxy tool once configured direct tools are fully available from cache. Ignored while any server uses `directTools: "search"`, whose tools are registered inactive and are activated through the gateway (`mcp({ search })` or a successful `mcp({ tool })` call), or by Pi's `tool_search` on Pi 0.99 and later. |
| `deferGatewayWhenEmpty` | With `true`, do not register the `mcp` gateway tool while no MCP server is enabled; the first enabled server (configured or runtime-registered) restores it. Default: false, so first-run setup keeps the gateway. `/mcp-adapter` setup commands work either way. |
| `autoAuth` | Auto-run OAuth on `connect`/tool calls when a server needs auth, then retry once (default: false). |
| `sampling` | Allow MCP servers to sample through Pi models, honoring `modelPreferences.hints` before current/default fallback (default: true when UI approval is available). |
| `samplingAutoApprove` | Skip sampling confirmation prompts. Required for sampling in non-UI sessions (default: false). |
| `elicitation` | Allow MCP servers to request user input through Pi dialogs (default: true when Pi UI is available). |
| `outputGuard` | Guard oversized MCP output: `true` (default), `false`, or `{ maxBytes, maxLines, detailsMaxBytes }`. See [Output Guard](tools.md#output-guard). |
| `trace` | Opt-in metadata-only protocol tracing. Set `{ enabled: true }` globally or `trace: true` on a server. The per-session JSONL file defaults to `.pi/mcp-traces/`; `file`, `maxBytes` (default 262144), and `maxEvents` (default 10000) can be set. Raw MCP payloads, prompts, tool arguments/results, auth data, and URLs are never persisted. |

Per-server `idleTimeout`, `requestTimeoutMs`, `approveTools`, and `exposeResources` override the global settings. `debug` remains stderr display and is unrelated to protocol tracing.

A config that still sets the settings of the adapter's removed script tool loads as before. The adapter shows a notice that names the file and the keys to remove; Pi's `codemode` replaces that tool ([MCP scripting](scripting.md#scripting-mcp-calls-with-pis-codemode)).

A config that still sets `settings.jev` loads too, and a notice names the file and says how to move to `settings.semanticSearch` ([Moving from a System One key](scripting.md#moving-from-a-system-one-key)).

## Script tools

`scriptTools` is a top-level key, next to `mcpServers` and `settings`, that saves codemode scripts as tools. [Script tools](scripting.md#script-tools) explains how they run and how the model reaches them. They need Pi 0.99.0 or later.

```json
{
  "scriptTools": {
    "stale_issues": {
      "description": "List a repository's open issues with no activity for the given number of days",
      "file": "scripts/stale-issues.js",
      "inputSchema": {
        "type": "object",
        "properties": { "repo": { "type": "string" }, "days": { "type": "number" } },
        "required": ["repo", "days"]
      },
      "declare": false
    }
  }
}
```

Each key is the tool's name, which becomes the Pi tool `mcp__script__<name>`. It starts with a lowercase letter and has only lowercase letters, digits and underscores, up to 48 characters.

| Field | Description |
|-------|-------------|
| `description` | Required. What the tool does, as the model and search see it. |
| `file` | Required. The script file. A relative path is relative to the folder of the config file that sets it; `~/` paths and absolute paths work too. The file is read on every call. |
| `inputSchema` | JSON Schema for the arguments, with `"type": "object"`. The script gets them as `input`. Without it the tool takes no arguments. |
| `declare` | `true` puts the tool in the model's tool list from the start. Default `false`: the tool is a Pi deferred tool, found by search. |

Set `scriptTools` in `mcp-adapter.json` or any of the shared MCP files above; Pi's own `mcp.json` files don't read it. An entry in a higher-precedence file replaces the same-named entry as a whole. An entry with an unknown key or a bad value isn't loaded, and the file's other entries and servers still are. Each problem shows a warning that names the file, once per session, and is listed in `/mcp-adapter`. A tool whose name is already taken, by a direct MCP tool, a server's `mcp__<server>` tool, or another extension's tool, isn't loaded either. Entries in project files need project trust and approval; see [Project server trust](#project-server-trust).

The model can also save a script it wrote as a script tool, with `mcp({ action: "save-script" })`. Pi shows you the change and the script first, and writes the script file and its entry only after you approve. See [Saving a script as a tool](scripting.md#saving-a-script-as-a-tool).
