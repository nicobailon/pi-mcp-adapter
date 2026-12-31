import type { ServerDefinition } from "./types.ts";
export interface McpProbeResult {
    isMcp: boolean;
    classification: string;
}
export interface McpProbeOptions {
    /** Only the `2026-07-28` pin skips the legacy probes; every other value probes modern first, then legacy. */
    protocolVersion?: ServerDefinition["protocolVersion"];
    signal?: AbortSignal | undefined;
}
/** Unauthenticated, metadata-only diagnostics; never forwards configured credentials. */
export declare function probeMcpEndpoint(url: string | URL, options?: McpProbeOptions): Promise<McpProbeResult>;
