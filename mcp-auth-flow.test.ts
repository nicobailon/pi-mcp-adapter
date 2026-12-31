/**
 * Tests for mcp-auth-flow.ts - OAuth flow using MCP SDK
 */

import { describe, it, before, after } from "node:test"
import assert from "node:assert"
import childProcess from "node:child_process"
import { syncBuiltinESMExports } from "node:module"
import { Server } from "node:http"
import { existsSync, rmSync, mkdirSync } from "fs"
import { join } from "path"
import { tmpdir } from "os"
import { randomBytes } from "crypto"

// Set up isolated temp directory for tests
const TEST_DIR = join(tmpdir(), `mcp-oauth-test-${randomBytes(4).toString('hex')}`)
process.env.MCP_OAUTH_DIR = TEST_DIR

import {
  authenticate,
  completeAuth,
  startAuth,
  getAuthStatus,
  getValidToken,
  removeAuth,
  extractOAuthConfig,
  initializeOAuth,
  shutdownOAuth,
  waitForAuthorizationResponse,
} from "./mcp-auth-flow.ts"
import { isCallbackServerRunning } from "./mcp-callback-server.ts"
import { McpOAuthProvider } from "./mcp-oauth-provider.ts"
import { getOAuthCallbackPath } from "./mcp-oauth-provider.ts"
import { updateTokens, updateClientInfo, getAuthForUrl, clearAllCredentials } from "./mcp-auth.ts"
import { supportsOAuth } from "./utils.ts"
import type { ServerEntry } from "./types.ts"

describe("mcp-auth-flow", () => {
  before(() => {
    // Ensure clean state
    try {
      if (existsSync(TEST_DIR)) {
        rmSync(TEST_DIR, { recursive: true, force: true })
      }
      mkdirSync(TEST_DIR, { recursive: true })
    } catch {
      // Ignore cleanup errors
    }
  })

  after(async () => {
    // Shutdown OAuth and clean up
    await shutdownOAuth()
    try {
      if (existsSync(TEST_DIR)) {
        rmSync(TEST_DIR, { recursive: true, force: true })
      }
    } catch {
      // Ignore cleanup errors
    }
  })

  describe("supportsOAuth", () => {
    it("should return true for OAuth HTTP server", () => {
      const definition: ServerEntry = {
        url: "https://api.example.com/mcp",
      }
      assert.strictEqual(supportsOAuth(definition), true)
    })

    it("should return false for bearer auth", () => {
      const definition: ServerEntry = {
        url: "https://api.example.com/mcp",
        auth: "bearer",
      }
      assert.strictEqual(supportsOAuth(definition), false)
    })

    it("should return false for implicit OAuth when custom headers are configured", () => {
      const definition: ServerEntry = {
        url: "https://api.example.com/mcp",
        headers: { "X-Goog-Api-Key": "api-key" },
      }
      assert.strictEqual(supportsOAuth(definition), false)
    })

    it("should return true for explicit OAuth even when custom headers are configured", () => {
      const definition: ServerEntry = {
        url: "https://api.example.com/mcp",
        auth: "oauth",
        headers: { "X-Tenant": "tenant-id" },
      }
      assert.strictEqual(supportsOAuth(definition), true)
    })

    it("should return false for stdio server", () => {
      const definition: ServerEntry = {
        command: "npx",
        args: ["-y", "@example/mcp-server"],
      }
      assert.strictEqual(supportsOAuth(definition), false)
    })

    it("should return false when no URL", () => {
      const definition: ServerEntry = {}
      assert.strictEqual(supportsOAuth(definition), false)
    })
  })

  describe("getAuthStatus", () => {
    it("should return 'not_authenticated' when no tokens", async () => {
      const status = await getAuthStatus("status-test-none")
      assert.strictEqual(status, "not_authenticated")
    })

    it("should return 'authenticated' when tokens exist and not expired", async () => {
      await updateTokens("status-test-ok", {
        accessToken: "token",
        expiresAt: Date.now() / 1000 + 3600, // 1 hour from now
      })

      const status = await getAuthStatus("status-test-ok")
      assert.strictEqual(status, "authenticated")
    })

    it("should return 'expired' when tokens are expired", async () => {
      await updateTokens("status-test-expired", {
        accessToken: "token",
        expiresAt: Date.now() / 1000 - 3600, // 1 hour ago
      })

      const status = await getAuthStatus("status-test-expired")
      assert.strictEqual(status, "expired")
    })
  })

  describe("removeAuth", () => {
    it("should remove all credentials", async () => {
      await updateTokens("remove-test", { accessToken: "token" })

      await removeAuth("remove-test")

      const status = await getAuthStatus("remove-test")
      assert.strictEqual(status, "not_authenticated")
    })
  })

  describe("getValidToken", () => {
    it("returns null for an expired access token without a refresh token", async () => {
      const serverName = "expired-no-refresh-test"
      const serverUrl = "https://expired-no-refresh.example.com/mcp"
      await updateTokens(serverName, {
        accessToken: "expired-access",
        expiresAt: Date.now() / 1000 - 3600,
      }, serverUrl)

      assert.strictEqual(await getValidToken(serverName, serverUrl), null)
      clearAllCredentials(serverName)
    })

    it("should not attempt refresh or wipe credentials when stored client info is a config-pre-registered stub", async () => {
      const serverName = "stub-refresh-test"
      const serverUrl = "https://stub-refresh.example.com/mcp"

      // Expired tokens with a refresh token: normally getValidToken would
      // attempt an SDK refresh.
      await updateTokens(serverName, {
        accessToken: "expired-token",
        refreshToken: "refresh-token",
        expiresAt: Date.now() / 1000 - 3600,
      }, serverUrl)

      // Secretless SEP-2352 issuer stub written for a config-pre-registered
      // client. getValidToken builds its provider with an empty config, so
      // this stub must not be served as client information; otherwise a
      // refresh goes out without a client secret, the AS returns
      // invalid_client, and the SDK invalidates stored credentials.
      await updateClientInfo(serverName, {
        clientId: "config-client",
        issuer: "https://auth.example.com",
        configPreRegistered: true,
      }, serverUrl)

      const result = await getValidToken(serverName, serverUrl)

      // Bails via the "no client info" guard before any network refresh.
      assert.strictEqual(result, null)

      // Stored credentials must remain intact - nothing was invalidated.
      const entry = await getAuthForUrl(serverName, serverUrl)
      assert.strictEqual(entry?.tokens?.accessToken, "expired-token")
      assert.strictEqual(entry?.tokens?.refreshToken, "refresh-token")
      assert.strictEqual(entry?.clientInfo?.clientId, "config-client")

      clearAllCredentials(serverName)
    })
  })

  describe("initializeOAuth / shutdownOAuth", () => {
    it("should not start callback server on initialize", async () => {
      await shutdownOAuth()
      await initializeOAuth()
      assert.strictEqual(isCallbackServerRunning(), false)
    })

    it("should stop callback server on shutdown", async () => {
      await initializeOAuth()
      await shutdownOAuth()
      assert.strictEqual(isCallbackServerRunning(), false)
    })
  })

  describe("waitForAuthorizationResponse", () => {
    it("should accept a pasted callback URL and validate its state", async () => {
      let promptSignal: AbortSignal | undefined
      const result = await waitForAuthorizationResponse(
        new Promise(() => {}),
        "https://auth.example.com/authorize",
        "expected-state",
        async (_authorizationUrl, signal) => {
          promptSignal = signal
          return "http://localhost:3118/callback?code=manual-code&state=expected-state"
        },
      )

      assert.deepStrictEqual(result, {
        input: { code: "manual-code" },
        source: "manual",
      })
      assert.strictEqual(promptSignal?.aborted, true)
    })

    it("should dismiss manual input when the localhost callback wins", async () => {
      let promptSignal: AbortSignal | undefined
      const result = await waitForAuthorizationResponse(
        Promise.resolve({ code: "callback-code" }),
        "https://auth.example.com/authorize",
        "expected-state",
        async (_authorizationUrl, signal) => {
          promptSignal = signal
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
          return undefined
        },
      )

      assert.deepStrictEqual(result, {
        input: { code: "callback-code" },
        source: "callback",
      })
      assert.strictEqual(promptSignal?.aborted, true)
    })

    it("should reject a pasted callback URL with the wrong state", async () => {
      await assert.rejects(
        waitForAuthorizationResponse(
          new Promise(() => {}),
          "https://auth.example.com/authorize",
          "expected-state",
          async () => "http://localhost:3118/callback?code=manual-code&state=wrong-state",
        ),
        /OAuth state mismatch/,
      )
    })

    it("should reject a pasted callback URL without state", async () => {
      await assert.rejects(
        waitForAuthorizationResponse(
          new Promise(() => {}),
          "https://auth.example.com/authorize",
          "expected-state",
          async () => "http://localhost:3118/callback?code=manual-code",
        ),
        /OAuth state missing/,
      )
    })

    it("should reject a raw authorization code from manual input", async () => {
      await assert.rejects(
        waitForAuthorizationResponse(
          new Promise(() => {}),
          "https://auth.example.com/authorize",
          "expected-state",
          async () => "manual-code",
        ),
        /Paste the full OAuth callback URL/,
      )
    })

    it("should abort manual input when the OAuth operation is cancelled", async () => {
      const controller = new AbortController()
      const reason = new Error("request cancelled")
      let promptSignal: AbortSignal | undefined
      const response = waitForAuthorizationResponse(
        new Promise(() => {}),
        "https://auth.example.com/authorize",
        "expected-state",
        async (_authorizationUrl, signal) => {
          promptSignal = signal
          return new Promise(() => {})
        },
        controller.signal,
      )

      controller.abort(reason)
      await assert.rejects(response, (error) => error === reason)
      assert.strictEqual(promptSignal?.aborted, true)
    })

    it("should treat dismissing manual input as cancellation", async () => {
      await assert.rejects(
        waitForAuthorizationResponse(
          new Promise(() => {}),
          "https://auth.example.com/authorize",
          "expected-state",
          async () => undefined,
        ),
        /OAuth authentication cancelled/,
      )
    })
  })

  describe("OAuth clientSecret", () => {
    const cases = [
      ["keeps a leading bang from the environment literal", "${DEMO_SECRET}", "!echo should-not-run", "!echo should-not-run"],
      ["preserves both bangs from the environment", "${DEMO_SECRET}", "!!example", "!!example"],
      ["does not interpolate the secret twice", "${DEMO_SECRET}", "!${DEMO_SECRET}", "!${DEMO_SECRET}"],
      ["unescapes an explicit double bang", "!!literal", "", "!literal"],
      ["interpolates escaped values", "!!${DEMO_SECRET}", "example", "!example"],
      ["keeps plain secrets", "plain", "", "plain"],
      ["interpolates ordinary values", "${DEMO_SECRET}", "example", "example"],
      ["keeps empty secrets", "", "", ""],
      ["keeps empty environment values", "${DEMO_SECRET}", "", ""],
      ["runs only an explicit command, lazily", "!demo-helper ${DEMO_SECRET}", "example", "demo-output", "demo-helper ${DEMO_SECRET}"],
    ] as const
    for (const [name, clientSecret, value, expected, command] of cases) {
      it(name, async (t) => {
        const commands: string[] = []
        const spawn = t.mock.method(childProcess, "spawnSync", (file: string, args: unknown) => {
          if (file === "where") return { status: 1, stdout: "" } // Windows shell lookup
          commands.push(Array.isArray(args) ? args[1] : file)
          return { status: 0, stdout: "  demo-output\n" }
        })
        syncBuiltinESMExports()
        const previous = process.env.DEMO_SECRET
        try {
          process.env.DEMO_SECRET = value
          const url = "https://example.test/mcp"
          const config = extractOAuthConfig({ url, oauth: { clientId: "demo-client", clientSecret } })
          const provider = new McpOAuthProvider("demo-server", url, config, { onRedirect: async () => {} })
          assert.strictEqual(provider.clientMetadata.token_endpoint_auth_method, expected ? "client_secret_post" : "none")
          assert.deepStrictEqual(commands, [])
          const info = await provider.clientInformation()
          assert.deepStrictEqual(commands, command ? [command] : [])
          assert.strictEqual(info?.client_secret, expected)
        } finally {
          spawn.mock.restore()
          syncBuiltinESMExports()
          if (previous === undefined) delete process.env.DEMO_SECRET
          else process.env.DEMO_SECRET = previous
        }
      })
    }
  })

  describe("authenticate / completeAuth", () => {
    it("should throw if no server URL provided", async () => {
      await assert.rejects(
        async () => await authenticate("no-url-test", ""),
        /Invalid URL/
      )
    })

    for (const [redirectUri, callbackHost] of [
      ["http://localhost:80/callback", "localhost"],
      ["http://127.0.0.1:80/callback", "127.0.0.1"],
      ["http://[::1]:80/callback", "::1"],
      ["http://localhost:80/oauth/return?client=pi", "localhost"],
    ] as const) {
      it(`should bind port 80 and preserve ${redirectUri} throughout OAuth`, async (t) => {
        const serverName = "explicit-port-80"
        const url = "https://api.example.com/mcp"
        await initializeOAuth()
        t.after(async () => {
          await shutdownOAuth()
          clearAllCredentials(serverName)
        })
        const listen = t.mock.method(Server.prototype, "listen", (port: number, hostname: string, ready: () => void) => {
          assert.strictEqual(port, 80)
          assert.strictEqual(hostname, callbackHost)
          ready()
        })
        t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
          const request = new Request(...args)
          const path = new URL(request.url).pathname
          if (path === "/register") {
            const { redirect_uris } = await request.json()
            assert.deepStrictEqual(redirect_uris, [redirectUri])
            return Response.json({ client_id: "test-client", redirect_uris })
          }
          if (path === "/token") {
            assert.strictEqual(new URLSearchParams(await request.text()).get("redirect_uri"), redirectUri)
            return Response.json({ access_token: "test-token", token_type: "Bearer" })
          }
          return new Response(null, { status: 404 })
        })

        const { authorizationUrl } = await startAuth(serverName, url, { url, oauth: { redirectUri } })
        assert.strictEqual(listen.mock.callCount(), 1)
        assert.strictEqual(getOAuthCallbackPath(), new URL(redirectUri).pathname)
        assert.strictEqual(new URL(authorizationUrl).searchParams.get("redirect_uri"), redirectUri)
        assert.strictEqual(await completeAuth(serverName, "test-code"), "authenticated")
      })
    }

    it("should propagate listener permission errors for explicit port 80", async (t) => {
      const denied = Object.assign(new Error("permission denied"), { code: "EACCES" })
      t.mock.method(Server.prototype, "listen", () => { throw denied })
      await assert.rejects(
        startAuth("denied-port", "https://api.example.com/mcp", { oauth: { redirectUri: "http://localhost:80/callback" } }),
        error => error === denied,
      )
    })

    const redirectUriCases: Array<[string, string, unknown, RegExp]> = [
      ["should reject malformed OAuth redirectUri values", "bad-redirect", "not a url", /Invalid OAuth redirectUri/],
      ["should reject insecure non-local OAuth redirectUri values", "remote-redirect", "http://example.com:3118/callback", /https:\/\/ URI or an http:\/\/ localhost or loopback URI/],
      ["should reject non-local OAuth redirectUri values with invalid ports", "bad-remote-port", "https://example.com:0/callback", /positive numeric port/],
      ["should reject OAuth redirectUri values without an explicit port", "no-port-redirect", "http://localhost/callback", /explicit numeric port/],
      ["should reject an empty loopback port", "empty-port", "http://localhost:/callback", /explicit numeric port/],
      ["should reject a zero loopback port", "zero-port", "http://localhost:0/callback", /positive numeric port/],
      ["should reject an out-of-range loopback port", "large-port", "http://localhost:99999/callback", /Invalid OAuth redirectUri/],
      ["should reject a non-numeric loopback port", "invalid-port", "http://localhost:80x/callback", /Invalid OAuth redirectUri/],
      ["should not read a port from the path", "path-port", "http://127.0.0.1/callback:80", /explicit numeric port/],
      ["should not read a port after a backslash", "backslash-port", "http://localhost\\callback:80", /explicit numeric port/],
      ["should not read a port from the query", "query-port", "http://[::1]?next=:80", /explicit numeric port/],
      ["should not read a port from the fragment", "fragment-port", "http://localhost#:80", /must not include a fragment/],
      ["should not read a port from userinfo", "userinfo-port", "http://user:80@localhost/callback", /must not include username or password/],
      ["should reject a dynamic port placeholder outside the loopback URI port", "bad-dynamic-redirect", "http://127.0.0.1/callback/{port}", /\{port\} placeholder must be the loopback URI port/],
      ["should reject blank OAuth redirectUri values", "blank-redirect", "  ", /redirectUri must not be empty/],
      ["should reject non-string OAuth redirectUri values", "typed-redirect", 3118, /redirectUri must be a string/],
      ["should reject OAuth redirectUri values with fragments", "fragment-redirect", "http://localhost:3118/callback#fragment", /redirectUri must not include a fragment/],
      ["should reject OAuth redirectUri values with username or password", "credential-redirect", "http://user:pass@localhost:3118/callback", /redirectUri must not include username or password/],
    ]
    for (const [name, serverName, redirectUri, expectedError] of redirectUriCases) {
      it(name, async (t) => {
        t.mock.method(Server.prototype, "listen", () => assert.fail("Invalid redirect must not start a listener"))
        await assert.rejects(
          () => startAuth(serverName, "https://api.example.com/mcp", {
            url: "https://api.example.com/mcp",
            auth: "oauth",
            oauth: { redirectUri: redirectUri as string },
          }),
          expectedError
        )
      })
    }

    it("should reject non-string OAuth clientName and clientUri values", () => {
      assert.throws(
        () => extractOAuthConfig({
          url: "https://api.example.com/mcp",
          auth: "oauth",
          oauth: { clientName: 123 as unknown as string },
        }),
        /clientName must be a string/
      )
      assert.throws(
        () => extractOAuthConfig({
          url: "https://api.example.com/mcp",
          auth: "oauth",
          oauth: { clientUri: 123 as unknown as string },
        }),
        /clientUri must be a string/
      )
    })

    it("should accept an absolute http(s) OAuth logoUri", () => {
      const config = extractOAuthConfig({
        url: "https://api.example.com/mcp",
        auth: "oauth",
        oauth: { logoUri: "https://example.com/logo.png" },
      })
      assert.strictEqual(config.logoUri, "https://example.com/logo.png")
    })

    it("should reject an OAuth logoUri that is not an absolute http(s) URL", () => {
      // Consent screens fetch the logo server-side, so a local path renders
      // nothing at all — failing here is the only place it can be explained.
      for (const logoUri of ["./logo.png", "/Users/me/logo.png", "file:///tmp/logo.png"]) {
        assert.throws(
          () => extractOAuthConfig({
            url: "https://api.example.com/mcp",
            auth: "oauth",
            oauth: { logoUri },
          }),
          /logoUri must be an absolute http\(s\) URL/
        )
      }
      assert.throws(
        () => extractOAuthConfig({
          url: "https://api.example.com/mcp",
          auth: "oauth",
          oauth: { logoUri: 123 as unknown as string },
        }),
        /logoUri must be a string/
      )
    })

    it("should reject malformed OAuth authorizationParams", () => {
      assert.throws(
        () => extractOAuthConfig({
          url: "https://api.example.com/mcp",
          auth: "oauth",
          oauth: { authorizationParams: [] as unknown as Record<string, string> },
        }),
        /authorizationParams must be an object/
      )
      assert.throws(
        () => extractOAuthConfig({
          url: "https://api.example.com/mcp",
          auth: "oauth",
          oauth: { authorizationParams: { prompt: 123 as unknown as string } },
        }),
        /authorizationParams\.prompt must be a string/
      )
    })

    it("should accept, interpolate, and trim an HTTPS OAuth clientMetadataUrl", () => {
      process.env.PI_MCP_TEST_CIMD_HOST = "client.example.com"
      try {
        const config = extractOAuthConfig({
          url: "https://api.example.com/mcp",
          auth: "oauth",
          oauth: { clientMetadataUrl: "  https://${PI_MCP_TEST_CIMD_HOST}/oauth/client.json  " },
        })
        assert.strictEqual(config.clientMetadataUrl, "https://client.example.com/oauth/client.json")
      } finally {
        delete process.env.PI_MCP_TEST_CIMD_HOST
      }
    })

    it("should reject clientMetadataUrl with clientSecret unless clientId is explicit", () => {
      for (const grantType of ["authorization_code", "client_credentials"] as const) {
        assert.throws(
          () => extractOAuthConfig({
            url: "https://api.example.com/mcp",
            auth: "oauth",
            oauth: {
              grantType,
              clientMetadataUrl: "https://client.example.com/oauth/client.json",
              clientSecret: "secret",
            },
          }),
          /clientSecret requires an explicit clientId when clientMetadataUrl is configured/,
        )
      }

      assert.doesNotThrow(() => extractOAuthConfig({
        url: "https://api.example.com/mcp",
        auth: "oauth",
        oauth: {
          clientId: "registered-client",
          clientMetadataUrl: "https://client.example.com/oauth/client.json",
          clientSecret: "secret",
        },
      }))
    })

    it("should reject malformed OAuth clientMetadataUrl values", () => {
      for (const clientMetadataUrl of ["", "  ", "http://client.example.com/client.json", "https://client.example.com/", "not a url"]) {
        assert.throws(
          () => extractOAuthConfig({
            url: "https://api.example.com/mcp",
            auth: "oauth",
            oauth: { clientMetadataUrl },
          }),
          /clientMetadataUrl must (not be empty|be a valid HTTPS URL with a non-root pathname)/,
        )
      }
      assert.throws(
        () => extractOAuthConfig({
          url: "https://api.example.com/mcp",
          auth: "oauth",
          oauth: { clientMetadataUrl: 123 as unknown as string },
        }),
        /clientMetadataUrl must be a string/,
      )
    })

    it("should accept and trim an absolute https OAuth authServerMetadataUrl", () => {
      const config = extractOAuthConfig({
        url: "https://api.example.com/mcp",
        auth: "oauth",
        oauth: { authServerMetadataUrl: "  https://auth.example.com/.well-known/openid-configuration  " },
      })
      assert.strictEqual(config.authServerMetadataUrl, "https://auth.example.com/.well-known/openid-configuration")
    })

    it("should reject malformed OAuth authServerMetadataUrl values", () => {
      for (const authServerMetadataUrl of ["", "  ", "http://auth.example.com/metadata", "not a url"]) {
        assert.throws(
          () => extractOAuthConfig({
            url: "https://api.example.com/mcp",
            auth: "oauth",
            oauth: { authServerMetadataUrl },
          }),
          /authServerMetadataUrl must (not be empty|be an absolute https:\/\/ URL)/,
        )
      }
      assert.throws(
        () => extractOAuthConfig({
          url: "https://api.example.com/mcp",
          auth: "oauth",
          oauth: { authServerMetadataUrl: 123 as unknown as string },
        }),
        /authServerMetadataUrl must be a string/,
      )
    })

    it("should trim OAuth redirectUri and client metadata values", () => {
      const config = extractOAuthConfig({
        url: "https://api.example.com/mcp",
        auth: "oauth",
        oauth: {
          redirectUri: "  http://localhost:3118/callback  ",
          clientName: "  Custom MCP  ",
          clientUri: "  https://example.com/custom  ",
        },
      })

      assert.strictEqual(config.redirectUri, "http://localhost:3118/callback")
      assert.strictEqual(config.clientName, "Custom MCP")
      assert.strictEqual(config.clientUri, "https://example.com/custom")
    })

    it("should preserve tokens on a stale redirect URI when a refresh token exists", async () => {
      const serverName = "redirect-mismatch-refresh-test"
      const serverUrl = "https://redirect-mismatch-refresh.example.com/mcp"
      // A client registered against an older ephemeral loopback port.
      await updateClientInfo(serverName, {
        clientId: "registered-client",
        redirectUris: ["http://localhost:1/callback"],
      }, serverUrl)
      await updateTokens(serverName, {
        accessToken: "expired-access",
        refreshToken: "stored-refresh",
        expiresAt: Date.now() / 1000 - 3600,
      }, serverUrl)

      // startAuth binds a fresh ephemeral port, so the stored redirect URI does
      // not match. The flow then proceeds to discovery, which fails for this
      // fake server — but the mismatch decision has already been made.
      await assert.rejects(() => startAuth(serverName, serverUrl, {
        url: serverUrl,
        auth: "oauth",
      }))

      const entry = await getAuthForUrl(serverName, serverUrl)
      assert.strictEqual(entry?.tokens?.refreshToken, "stored-refresh")
      assert.strictEqual(entry?.tokens?.accessToken, "expired-access")
      assert.strictEqual(entry?.clientInfo?.clientId, "registered-client")

      clearAllCredentials(serverName)
    })

    it("should re-register the client on a stale redirect URI when no refresh token exists", async () => {
      const serverName = "redirect-mismatch-interactive-test"
      const serverUrl = "https://redirect-mismatch-interactive.example.com/mcp"
      await updateClientInfo(serverName, {
        clientId: "registered-client",
        redirectUris: ["http://localhost:1/callback"],
      }, serverUrl)
      await updateTokens(serverName, {
        accessToken: "expired-access",
        expiresAt: Date.now() / 1000 - 3600,
      }, serverUrl)

      await assert.rejects(() => startAuth(serverName, serverUrl, {
        url: serverUrl,
        auth: "oauth",
      }))

      // With no refresh token the interactive leg is unavoidable, so the stale
      // client registration is dropped to force re-registration on the new port.
      const entry = await getAuthForUrl(serverName, serverUrl)
      assert.strictEqual(entry?.clientInfo, undefined)

      clearAllCredentials(serverName)
    })
  })
})
