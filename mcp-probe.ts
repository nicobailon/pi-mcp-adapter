import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { abortable, throwIfAborted } from "./abort.ts";
import { combineAbortSignals } from "./runtime-owner.ts";
import type { ServerDefinition } from "./types.ts";

const PROBE_TIMEOUT_MS = 5_000;
const MODERN_PROTOCOL_VERSION = "2026-07-28";
const LEGACY_PROTOCOL_VERSION = "2025-06-18";
const JSON_ACCEPT = "application/json, text/event-stream";
const SSE_ACCEPT = "text/event-stream";
const MODERN_FALLBACK_STATUSES = new Set([400, 401, 404, 405, 406, 415]);
const POST_ENDPOINT_MISMATCH_STATUSES = new Set([404, 405, 406, 415]);
const AMBIGUOUS_STATUSES = new Set([202, 401, 503]);

export interface McpProbeResult {
  isMcp: boolean;
  classification: string;
}

const INITIALIZE_REQUEST = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: LEGACY_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "pi-mcp-probe", version: "2.1.2" },
  },
};

type ProbeStrategy =
  | { kind: "legacy-post"; request: RequestInit; allowJson: true }
  | { kind: "legacy-sse"; request: RequestInit; allowJson: false };

const LEGACY_POST_STRATEGY: ProbeStrategy = {
  kind: "legacy-post",
  request: {
    method: "POST",
    headers: {
      Accept: JSON_ACCEPT,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(INITIALIZE_REQUEST),
  },
  allowJson: true,
};

const LEGACY_SSE_STRATEGY: ProbeStrategy = {
  kind: "legacy-sse",
  request: { headers: { Accept: SSE_ACCEPT } },
  allowJson: false,
};

type JsonRpcEnvelopeInfo =
  | { kind: "result" }
  | { kind: "error" };

type ProbeOutcome =
  | { kind: "mcp"; result: McpProbeResult }
  | { kind: "unsupported-modern" }
  | { kind: "unrecognized" };

interface ProbeResult {
  response: Response;
  outcome: ProbeOutcome;
}

function jsonRpcEnvelopeInfo(value: unknown): JsonRpcEnvelopeInfo | null {
  if (typeof value !== "object" || value === null || (value as { jsonrpc?: unknown }).jsonrpc !== "2.0") {
    return null;
  }
  if ("result" in value) {
    return { kind: "result" };
  }
  if ("error" in value) return { kind: "error" };
  return null;
}

function isBearerChallenge(response: Response): boolean {
  return /(?:^|,)\s*Bearer\b/i.test(response.headers.get("www-authenticate") ?? "");
}

function responseKind(response: Response): string {
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType === "text/html") return "HTML";
  if (contentType) return contentType;
  return "an untyped response";
}

async function getJsonRpcEnvelopeInfo(response: Response): Promise<JsonRpcEnvelopeInfo | null> {
  try {
    return jsonRpcEnvelopeInfo(JSON.parse(await response.text()));
  } catch {
    return null;
  }
}

async function classifyResponse(response: Response, strategy: ProbeStrategy): Promise<ProbeOutcome> {
  const isSse = response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream");
  if (response.ok && isSse) {
    return { kind: "mcp", result: { isMcp: true, classification: "endpoint responded with an MCP event stream" } };
  }

  const envelope = (strategy.allowJson || response.status === 401) ? await getJsonRpcEnvelopeInfo(response) : null;
  if (response.ok && strategy.allowJson && envelope) {
    return {
      kind: "mcp",
      result: {
        isMcp: true,
        classification: "endpoint responded with a JSON-RPC 2.0 envelope",
      },
    };
  }
  if (response.status === 401 && isBearerChallenge(response) && envelope) {
    return {
      kind: "mcp",
      result: {
        isMcp: true,
        classification: "endpoint requires Bearer authentication and responded with a JSON-RPC 2.0 error",
      },
    };
  }

  return { kind: "unrecognized" };
}

async function probe(url: string | URL, strategy: ProbeStrategy, signal?: AbortSignal): Promise<ProbeResult> {
  throwIfAborted(signal);
  const response = await fetch(url, {
    ...strategy.request,
    signal: combineAbortSignals(signal, AbortSignal.timeout(PROBE_TIMEOUT_MS))!,
  });
  return { response, outcome: await classifyResponse(response, strategy) };
}

function notMcp(response: Response): McpProbeResult {
  const responseDescription = `endpoint returned ${responseKind(response)} (${response.status})`;
  return {
    isMcp: false,
    classification: response.status === 503
      ? `${responseDescription} — server is temporarily unavailable; MCP endpoint shape could not be determined`
      : response.status === 202
        ? `${responseDescription} — MCP endpoint shape could not be determined`
      : response.status === 401
        ? `${responseDescription} — authentication may be required; MCP endpoint shape could not be determined`
        : `${responseDescription} — this URL does not appear to speak MCP`,
  };
}

function ambiguousNotMcp(response: Response): McpProbeResult | undefined {
  return AMBIGUOUS_STATUSES.has(response.status) ? notMcp(response) : undefined;
}

export interface McpProbeOptions {
  /** Only the `2026-07-28` pin skips the legacy probes; every other value probes modern first, then legacy. */
  protocolVersion?: ServerDefinition["protocolVersion"];
  signal?: AbortSignal | undefined;
}

// Use the same pinned SDK negotiation as a real connection. The SDK owns the
// request envelope and discovery validation (including supportedVersions and
// resultType); a diagnostic must not implement a second modern wire protocol.
async function probeModern(url: string | URL, signal?: AbortSignal): Promise<ProbeResult> {
  throwIfAborted(signal);
  const ownedSignal = combineAbortSignals(signal, AbortSignal.timeout(PROBE_TIMEOUT_MS));
  let response: Response | undefined;
  let bearerEnvelope = false;
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    fetch: async (input, init) => {
      const result = await fetch(input, {
        ...init,
        signal: combineAbortSignals(ownedSignal, init?.signal ?? undefined)!,
      });
      // Retain status/headers only, without buffering a stream.
      response = new Response(null, { status: result.status, headers: result.headers });
      // Any Bearer-protected URL can send a 401; only a JSON-RPC body shows it is MCP.
      if (result.status === 401 && isBearerChallenge(result)) {
        bearerEnvelope = await getJsonRpcEnvelopeInfo(result.clone()) !== null;
      }
      // A 202 carries no answer to server/discover; the SDK would wait out the whole timeout for one.
      if (result.status === 202) {
        await result.body?.cancel();
        throw new Error("server/discover was accepted without a response");
      }
      return result;
    },
  });
  const client = new Client({ name: "pi-mcp-probe", version: "2.1.2" }, {
    capabilities: {},
    versionNegotiation: { mode: { pin: MODERN_PROTOCOL_VERSION } },
  });
  try {
    await abortable(client.connect(transport, { timeout: PROBE_TIMEOUT_MS }), ownedSignal);
    return { response: response!, outcome: { kind: "mcp", result: {
      isMcp: true,
      classification: `endpoint supports stateless MCP ${MODERN_PROTOCOL_VERSION} server/discover`,
    } } };
  } catch (error) {
    throwIfAborted(signal);
    if (!response) throw error;
    if (bearerEnvelope) {
      return { response, outcome: { kind: "mcp", result: {
        isMcp: true,
        classification: `endpoint requires Bearer authentication during MCP ${MODERN_PROTOCOL_VERSION} server/discover probing`,
      } } };
    }
    // A 200 JSON-RPC or SSE reply the SDK rejects is a server that answers but doesn't speak this version.
    const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    return { response, outcome: { kind: response.status === 200 &&
      (contentType === "application/json" || contentType === "text/event-stream")
      ? "unsupported-modern" : "unrecognized" } };
  } finally {
    await transport.close();
  }
}

/** Unauthenticated, metadata-only diagnostics; never forwards configured credentials. */
export async function probeMcpEndpoint(url: string | URL, options: McpProbeOptions = {}): Promise<McpProbeResult> {
  const { response: modernResponse, outcome: modernOutcome } = await probeModern(url, options.signal);
  if (modernOutcome.kind === "mcp") return modernOutcome.result;
  let ambiguousResult = ambiguousNotMcp(modernResponse);
  if (options.protocolVersion === MODERN_PROTOCOL_VERSION) {
    return ambiguousResult ?? { isMcp: false, classification:
      `endpoint did not provide a valid MCP ${MODERN_PROTOCOL_VERSION} server/discover response (${modernResponse.status}); protocol pin forbids legacy probing` };
  }
  if (modernOutcome.kind !== "unsupported-modern" && !MODERN_FALLBACK_STATUSES.has(modernResponse.status)) {
    return ambiguousResult ?? notMcp(modernResponse);
  }

  const { response: postResponse, outcome: postOutcome } = await probe(url, LEGACY_POST_STRATEGY, options.signal);
  if (postOutcome.kind === "mcp") return postOutcome.result;
  ambiguousResult ??= ambiguousNotMcp(postResponse);
  if (!POST_ENDPOINT_MISMATCH_STATUSES.has(postResponse.status)) return ambiguousNotMcp(postResponse) ?? ambiguousResult ?? notMcp(postResponse);

  const { response: getResponse, outcome: getOutcome } = await probe(url, LEGACY_SSE_STRATEGY, options.signal);
  return getOutcome.kind === "mcp" ? getOutcome.result : ambiguousNotMcp(getResponse) ?? ambiguousResult ?? notMcp(getResponse);
}
