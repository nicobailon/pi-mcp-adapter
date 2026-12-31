import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ConsentManager } from "./consent-manager.ts";
import type { McpLifecycleManager } from "./lifecycle.ts";
import type { McpServerManager } from "./server-manager.ts";
import type { AuthStorageOptions } from "./mcp-auth.ts";
import type { ContentBlock, ServerDefinition, ToolMetadata, PromptMetadata, ServerCacheEntry, McpConfig, UiSessionMessages, UiStreamSummary, McpStatusEventBus, UiServerHandle, ProjectServerBlock, ScriptToolDefinition } from "./types.ts";
import type { BackgroundTaskRegistry } from "./task-jobs.ts";
import type { UiResourceHandler } from "./ui-resource-handler.ts";
import type { McpRuntimeOwner } from "./runtime-owner.ts";
import type { McpOAuthRuntime } from "./mcp-auth-flow.ts";
import type { SessionApprovalWriter } from "./session-approvals.ts";
import type { ObservedOutput } from "./output-shape.ts";
import type { Skill } from "@modelcontextprotocol/client/ext/skills";
export interface CompletedUiSession {
    serverName: string;
    toolName: string;
    completedAt: Date;
    reason: string;
    messages: UiSessionMessages;
    stream?: UiStreamSummary;
}
export type SendMessageFn = (message: {
    customType: string;
    content: ContentBlock[];
    display: boolean;
    details?: unknown;
}, options?: {
    triggerTurn?: boolean;
    deliverAs?: "steer" | "followUp" | "nextTurn";
}, 
/** Keeps a delayed send with its task owner; `onSent` runs synchronously after Pi accepts it. */
delivery?: {
    isCurrent: () => boolean;
    onSent: () => void;
}) => void | Promise<void>;
export interface McpExtensionState {
    owner: McpRuntimeOwner;
    manager: McpServerManager;
    /** The Pi session directory. Several sessions can share a process, so the metadata cache is read and written for this one. */
    cwd: string;
    lifecycle: McpLifecycleManager;
    toolMetadata: Map<string, ToolMetadata[]>;
    sessionMetadata?: Map<string, ServerCacheEntry>;
    /** Number of tools currently registered directly with Pi, by server. */
    directToolCounts: Map<string, number>;
    /** Resource counts retained separately because tool metadata includes resource tools. */
    resourceCounts: Map<string, number>;
    promptMetadata: Map<string, PromptMetadata[]>;
    /** Servers whose prompt inventory came from successful live discovery. */
    promptMetadataLive: Set<string>;
    serverInstructions: Map<string, string>;
    config: McpConfig;
    programmaticConfig?: boolean;
    /** Session-scoped notices for legacy mcp.json files the adapter ignores. */
    migrationNotices?: string[];
    /** Script tools and servers a config file defines but that were not loaded, with the reason. Shown to the operator, never in `mcp({})`. */
    scriptToolIssues?: string[];
    /** The script-tool issues of the config files this state loaded; unset for a supplied config. */
    scriptToolLoadIssues?: string[];
    /** `/mcp-adapter` lines about each Executor server's app catalog: the apps it could not list, or why the catalog is unavailable. */
    executorCatalogNotes?: Map<string, string[]>;
    /**
     * Whether the result of the tool call `toolCallId` goes to a script rather than to the model, so
     * it skips the output guard. Unset, or false for an unknown call, keeps the guard.
     */
    deliversToScript?: (toolCallId: string | undefined) => boolean;
    /**
     * Whether the model itself made the tool call `toolCallId`, not a script, another tool or extension code.
     * Unset, or false for a call without an id, means code made it.
     */
    calledByModel?: (toolCallId: string | undefined) => boolean;
    /** Whether the `mcp` proxy tool is registered and active, so the model can call mcp({ cancelTask }). Unset means no. */
    proxyToolAvailable?: () => boolean;
    /** The script tools `mcp({ search })`, `mcp({ describe })` and `mcp({ tool })` reach: config name, Pi name, entry. */
    listScriptTools?: () => ReadonlyArray<{
        name: string;
        toolName: string;
        definition: ScriptToolDefinition;
    }>;
    /** Install validations must not publish durable cache entries before config persistence. */
    provisionalInstalls?: Set<string>;
    oauthRuntime: McpOAuthRuntime;
    authStorageOptions: AuthStorageOptions;
    failureTracker: Map<string, number>;
    failureMessages: Map<string, string>;
    /** Session-only approvals keyed by server, tool definition, and arguments. */
    approvedToolCalls: Map<string, true>;
    /** Entries of the MCP skills loaded in this session, keyed by server and SKILL.md URI, oldest first, with the server's
     * config hash at load. Never persisted. */
    activeSkills?: Map<string, {
        serverName: string;
        entry: Skill;
        configHash: string;
    }>;
    /** Skill versions the user allowed for this session, keyed by server and SKILL.md URI. Replaced on every restore from the branch. */
    approvedSkills?: Map<string, {
        configHash: string;
        manifestHash: string;
        revoked?: true;
    }>;
    /** The skills listings whose entries already revoked changed approvals. */
    checkedSkillListings?: WeakSet<object>;
    /** Servers a skill was loaded from on this session's branch, and the reads of another server's resources the user
     * allowed while one is loaded. Both are rebuilt from the branch, which persists them. */
    skillServers?: Set<string>;
    approvedSkillReads?: Set<string>;
    /** The skills each server listed, from this session's connects or the cache, for mcp({ server }), mcp({}) and /mcp-skill completions. */
    skillListings?: Map<string, NonNullable<ServerCacheEntry["skills"]>>;
    /** Session-only output shapes learned from successful calls to tools without an outputSchema, by tool name.
     * Keyed by the server's config entry so a replaced or reconfigured server starts over. Never persisted. */
    observedOutputs?: WeakMap<ServerDefinition, Map<string, ObservedOutput>>;
    /** Configured project servers disabled by trust or approval policy for this session. */
    blockedProjectServers?: Map<string, ProjectServerBlock>;
    /** Project script tools left out by trust or approval policy for this session. */
    blockedScriptTools?: Map<string, ProjectServerBlock>;
    /** Runtime-only server grants. Never persisted or restored from session entries. */
    approvedServers?: Map<string, {
        definition: ServerDefinition;
        hash: string;
    }>;
    /** Optional active-session sink for approval decisions. */
    persistSessionApproval?: SessionApprovalWriter;
    /** Session manager used to reject stale session-tree contexts. */
    sessionManager?: ExtensionContext["sessionManager"];
    /** Shared event bus used by permission extensions to broker MCP approvals. */
    approvalEvents?: ExtensionAPI["events"];
    uiResourceHandler: UiResourceHandler;
    consentManager: ConsentManager;
    uiServer: UiServerHandle | null;
    completedUiSessions: CompletedUiSession[];
    openBrowser: (url: string) => Promise<void>;
    ui?: ExtensionContext["ui"];
    sendMessage?: SendMessageFn;
    /** Tool calls running as server-side tasks after their call returned. Set only in the interactive terminal. */
    backgroundTasks?: BackgroundTaskRegistry;
    onToolMetadataUpdated?: (serverName: string, reason: string) => void | Promise<void>;
    statusEvents?: McpStatusEventBus;
}
