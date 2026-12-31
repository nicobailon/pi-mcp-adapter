import type { Skill } from "@modelcontextprotocol/client/ext/skills";
import type { McpExtensionState } from "./state.ts";
import type { ToolMetadata } from "./types.ts";
export declare const MCP_APPROVAL_CUSTOM_TYPE = "mcp-approval-v1";
export type SessionApprovalEntry = {
    version: 1;
    kind: "tool";
    decision: "allow_for_session";
    serverName: string;
    originalToolName: string;
    definitionHash: string;
    argsHash: string;
} | {
    version: 1;
    kind: "iframe";
    decision: "allow" | "deny";
    serverName: string;
} | {
    version: 1;
    kind: "skill";
    decision: "allow_for_session" | "revoke";
    serverName: string;
    configHash: string;
    skillUri: string;
    manifestHash: string;
}
/** A skill of this server was loaded on this branch. */
 | {
    version: 1;
    kind: "skill_loaded";
    serverName: string;
}
/** The user allowed reads of serverName's resources while a skill of skillServerName is loaded, for both configs. */
 | ({
    version: 1;
    kind: "skill_read";
} & SkillRead);
interface SkillRead {
    skillServerName: string;
    serverName: string;
    configHash: string;
}
export type SessionApprovalWriter = (record: SessionApprovalEntry) => void;
export declare function computeToolArgumentsHash(args: unknown): string;
export declare function computeToolDefinitionHash(toolMeta: Pick<ToolMetadata, "originalName" | "inputSchema" | "resourceUri" | "uiResourceUri">): string;
export declare function makeToolApprovalKey(serverName: string, originalToolName: string, definitionHash: string, argsHash: string): string;
export declare function getToolApprovalIdentity(serverName: string, toolMeta: Pick<ToolMetadata, "originalName" | "inputSchema" | "resourceUri" | "uiResourceUri">, args: unknown): {
    definitionHash: string;
    argsHash: string;
    cacheKey: string;
};
export declare function createSessionApprovalWriter(appendEntry: (customType: string, data?: unknown) => void, canAppend?: (() => boolean) | undefined): SessionApprovalWriter;
export declare function rememberToolApproval(state: McpExtensionState, serverName: string, toolMeta: Pick<ToolMetadata, "originalName" | "inputSchema" | "resourceUri" | "uiResourceUri">, args: unknown): void;
export declare function rememberSkillServer(state: McpExtensionState, serverName: string): void;
/** The pairs the user has not yet allowed: a server with a loaded skill, and serverName whose resources are to be read. */
export declare function skillReadsToAllow(state: McpExtensionState, serverName: string): SkillRead[];
/** Remembers a pair as it was when the user was asked, so a server replaced since then isn't covered. */
export declare function rememberSkillRead(state: McpExtensionState, read: SkillRead): void;
/** Bind broad consent to this configured server, not a replacement with the same name. */
export declare function getServerApprovalIdentity(state: McpExtensionState, serverName: string): {
    definition: import("./types.ts").ServerEntry;
    hash: string;
} | undefined;
export declare function restoreSessionApprovalState(state: McpExtensionState, branchEntries: readonly unknown[]): void;
/** The server may spell the URI of a skill or file in several ways, and the SDK accepts each, so they compare by the normalized one. */
export declare function skillUriOf(entry: {
    uri: string;
}): string;
/**
 * "allowed" when the user allowed this version of the skill, from this server config, for the session; "changed" when they
 * allowed another version or the allowance was revoked since.
 */
export declare function skillApproval(state: McpExtensionState, serverName: string, entry: Skill): "allowed" | "changed" | undefined;
export declare function rememberSkillApproval(state: McpExtensionState, serverName: string, entry: Skill): void;
/** A fresh entry, from a listing or a get, that lists other files than the allowed version revokes it for good. */
export declare function revokeChangedSkillApprovals(state: McpExtensionState, serverName: string, entries: ReadonlyArray<Pick<Skill, "uri" | "resources">>): void;
export {};
