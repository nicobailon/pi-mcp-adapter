import { createHash } from "node:crypto"
import type { FetchLike } from "@modelcontextprotocol/client"
import { abortable } from "./abort.ts"
import { combineAbortSignals } from "./runtime-owner.ts"
import { interpolateEnvRecord, resolveCommandSecretsRecord } from "./utils.ts"

/**
 * Resolve only at a connection/authentication boundary, never during config discovery.
 * TypeError is fatal to the native SDK's fresh and cached discovery paths; ordinary
 * errors can be swallowed and allow authentication to continue without credentials.
 */
type OAuthHeaderOptions = {
  commands?: boolean
  literal?: boolean
  /** The Pi session directory header commands run in. */
  cwd?: string
}

export function resolveOAuthHeaders(values: Record<string, string> | undefined, options: OAuthHeaderOptions = {}): Headers {
  const { commands = true, literal = false, cwd } = options
  if (literal) return new Headers(values)
  const selected = Object.fromEntries(Object.entries(values ?? {}).filter(([, value]) =>
    commands || !value.startsWith("!") || value.startsWith("!!")))
  for (const value of Object.values(selected)) {
    if (value.startsWith("!") && !value.startsWith("!!")) continue
    for (const match of value.matchAll(/\$\{(\w+)\}|\$env:(\w+)|\{env:(\w+)\}/g)) {
      const name = (match[1] ?? match[2] ?? match[3])!
      if (!process.env[name]) throw new TypeError("Missing environment credential in OAuth HTTP headers")
    }
  }
  try {
    const resolved = commands
      ? resolveCommandSecretsRecord(selected, () => "OAuth HTTP header", cwd)
      : interpolateEnvRecord(selected)
    if (Object.values(resolved ?? {}).some(value => !value.trim())) {
      throw new Error("empty header")
    }
    return new Headers(resolved)
  } catch {
    // Header constructors and command errors can otherwise include secret values.
    throw new TypeError("Failed to resolve OAuth HTTP headers")
  }
}

const DEFAULT_OAUTH_REQUEST_TIMEOUT_MS = 30_000
function resolveOAuthRequestTimeoutMs(): number {
  const parsed = Number(process.env.PI_MCP_OAUTH_REQUEST_TIMEOUT_MS)
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647
    ? parsed : DEFAULT_OAUTH_REQUEST_TIMEOUT_MS
}

export type OAuthFetch = FetchLike & { throwIfHeaderResolutionFailed(): void }

type SharedRefresh = {
  callers: number
  controller: AbortController
  response: Promise<{ body: ArrayBuffer; init: ResponseInit }>
}

// A server that rotates refresh tokens accepts one use of each, so concurrent
// refreshes of the same credential in this process send one token request.
const sharedRefreshes = new Map<string, SharedRefresh>()

function refreshKey(url: URL, init: RequestInit | undefined, headers: Headers): string | undefined {
  // Every MCP request passes here with a JSON string, so only the SDK's form bodies are looked into.
  const body = init?.body
  if (init?.method?.toUpperCase() !== "POST" || !(body instanceof URLSearchParams)) return undefined
  if (body.get("grant_type") !== "refresh_token" || !body.has("refresh_token")) return undefined
  // The body holds the refresh token and client, the header a client secret:
  // keep only a digest of them.
  return createHash("sha256")
    .update(JSON.stringify([url.href, headers.get("authorization"), body.toString()]))
    .digest("hex")
}

async function shareRefresh(
  key: string,
  callerSignal: AbortSignal | undefined,
  send: (signal: AbortSignal) => Promise<Response>,
): Promise<Response> {
  let shared = sharedRefreshes.get(key)
  if (!shared) {
    const controller = new AbortController()
    const response = send(controller.signal).then(async response => ({
      body: await response.arrayBuffer(),
      init: { status: response.status, statusText: response.statusText, headers: response.headers },
    }))
    const entry: SharedRefresh = { callers: 0, controller, response }
    shared = entry
    sharedRefreshes.set(key, entry)
    // A settled refresh, failed or not, is never reused.
    response.finally(() => {
      if (sharedRefreshes.get(key) === entry) sharedRefreshes.delete(key)
    }).catch(() => {})
  }
  const entry = shared
  entry.callers++
  try {
    const { body, init } = await abortable(entry.response, callerSignal)
    return new Response(body.byteLength > 0 ? body : null, init)
  } finally {
    if (--entry.callers === 0) {
      if (sharedRefreshes.get(key) === entry) sharedRefreshes.delete(key)
      entry.controller.abort()
    }
  }
}

/**
 * Configured service headers belong only to the configured MCP origin, not to
 * discovered issuers. SDK request headers win (notably Authorization and MIME
 * types). Credential-bearing redirects fail closed, including same-origin ones.
 */
export function createOAuthFetch(
  serverUrl: string,
  getHeaders: () => Headers = () => new Headers(),
  signal?: AbortSignal,
  options: { timeout?: boolean; delegate?: FetchLike } = {},
): OAuthFetch {
  const origin = new URL(serverUrl).origin
  let headerResolutionError: TypeError | undefined
  const throwIfHeaderResolutionFailed = () => {
    if (headerResolutionError) throw headerResolutionError
  }
  const fetchFn: FetchLike = async (input, init) => {
    const request = input instanceof Request ? input : undefined
    const url = new URL(request ? request.url : String(input))
    const combined = combineAbortSignals(signal, init?.signal ?? request?.signal,
      options.timeout === false ? undefined : AbortSignal.timeout(resolveOAuthRequestTimeoutMs()))
    combined?.throwIfAborted()
    throwIfHeaderResolutionFailed()
    let serviceHeaders: Headers
    try {
      serviceHeaders = url.origin === origin ? getHeaders() : new Headers()
    } catch {
      headerResolutionError = new TypeError("Failed to resolve OAuth HTTP headers")
      throw headerResolutionError
    }
    const headers = new Headers(serviceHeaders)
    new Headers(init?.headers ?? request?.headers).forEach((value, key) => headers.set(key, value))
    const protectedRequest = [...serviceHeaders].length > 0
    const shareKey = refreshKey(url, init, headers)
    const send = (sendSignal: AbortSignal | undefined) => (options.delegate ?? globalThis.fetch)(input, {
      ...init,
      headers,
      ...(sendSignal ? { signal: sendSignal } : {}),
      ...(protectedRequest ? { redirect: "error" as const } : {}),
    })
    try {
      return shareKey === undefined
        ? await send(combined)
        : await shareRefresh(shareKey, combined, send)
    } catch (error) {
      combined?.throwIfAborted()
      // Fetch failures also include DNS, TLS, and connection errors. Do not
      // misdiagnose them as redirects or expose a potentially secret-bearing cause.
      if (protectedRequest) throw new TypeError("OAuth HTTP request failed")
      throw error
    }
  }
  return Object.assign(fetchFn, { throwIfHeaderResolutionFailed })
}

/** Cache success or failure only in the owning auth leg/connection, never in storage. */
export function oauthHeaderResolver(values: Record<string, string> | undefined, options: Pick<OAuthHeaderOptions, "literal" | "cwd"> = {}): () => Headers {
  const snapshot = values ? { ...values } : undefined
  let result: { headers: Headers } | { error: unknown } | undefined
  return () => {
    if (!result) {
      try {
        result = { headers: resolveOAuthHeaders(snapshot, options) }
      } catch (error) {
        result = { error }
      }
    }
    if ("error" in result) throw result.error
    return result.headers
  }
}
