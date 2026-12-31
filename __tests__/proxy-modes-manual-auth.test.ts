import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  completeAuthFromInput: vi.fn(),
  getAuthStatus: vi.fn(),
  startAuth: vi.fn(),
  lazyConnect: vi.fn(),
  updateServerMetadata: vi.fn(),
  updateMetadataCache: vi.fn(),
  markKeepAliveAfterConnect: vi.fn(),
  getFailureAgeSeconds: vi.fn(),
  updateStatusBar: vi.fn(),
  clearFailure: vi.fn(),
}));

vi.mock("../mcp-auth-flow.ts", () => ({
  authenticate: mocks.authenticate,
  completeAuthFromInput: mocks.completeAuthFromInput,
  getAuthStatus: mocks.getAuthStatus,
  startAuth: mocks.startAuth,
}));

vi.mock("../init.ts", () => ({
  lazyConnect: mocks.lazyConnect,
  updateServerMetadata: mocks.updateServerMetadata,
  updateMetadataCache: mocks.updateMetadataCache,
  markKeepAliveAfterConnect: mocks.markKeepAliveAfterConnect,
  getFailureAgeSeconds: mocks.getFailureAgeSeconds,
  updateStatusBar: mocks.updateStatusBar,
  clearFailure: mocks.clearFailure,
}));

function createState(overrides: Record<string, unknown> = {}) {
  const ownerController = new AbortController();
  return {
    config: {
      settings: {},
      mcpServers: {
        demo: { url: "https://api.example.com/mcp", auth: "oauth" },
        bearer: { url: "https://api.example.com/mcp", auth: "bearer" },
      },
    },
    manager: { close: vi.fn(async () => {}) },
    owner: { signal: ownerController.signal, isActive: () => true },
    oauthRuntime: { signal: new AbortController().signal },
    authStorageOptions: {},
    openBrowser: vi.fn(async () => {}),
    sendMessage: vi.fn(),
    toolMetadata: new Map(),
    failureTracker: new Map([["demo", Date.now()]]),
    failureMessages: new Map([["demo", "stale failure"]]),
    ...overrides,
  } as any;
}

describe("manual OAuth proxy actions", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.authenticate.mockReset().mockImplementation(() => new Promise(() => {}));
    mocks.completeAuthFromInput.mockReset().mockResolvedValue("authenticated");
    mocks.getAuthStatus.mockReset().mockResolvedValue("not_authenticated");
    mocks.startAuth.mockReset().mockResolvedValue({
      authorizationUrl: "https://auth.example.com/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A19876%2Fcallback",
    });
    mocks.updateStatusBar.mockReset();
    mocks.clearFailure.mockReset().mockImplementation((state: any, serverName: string) => {
      state.failureTracker.delete(serverName);
      state.failureMessages?.delete(serverName);
    });
  });

  it.each(["LOCALHOST", "127.0.0.1", "[::1]"])("watches the callback and returns copyable instructions for %s", async (host) => {
    const authorizationUrl = `https://auth.example.com/authorize?redirect_uri=${encodeURIComponent(`http://${host}:19876/callback`)}`;
    mocks.startAuth.mockResolvedValueOnce({ authorizationUrl });
    const { executeAuthStart } = await import("../proxy-modes.ts");
    const state = createState();

    const result = await executeAuthStart(state, "demo");

    expect(mocks.startAuth).toHaveBeenCalledWith(
      "demo",
      "https://api.example.com/mcp",
      state.config.mcpServers.demo,
      { authStorageOptions: state.authStorageOptions, signal: state.owner.signal, runtime: state.oauthRuntime },
    );
    expect(mocks.authenticate).toHaveBeenCalledWith(
      "demo",
      "https://api.example.com/mcp",
      state.config.mcpServers.demo,
      { authStorageOptions: state.authStorageOptions, runtime: state.oauthRuntime, openAuthorizationUrl: state.openBrowser },
    );
    expect(state.openBrowser).not.toHaveBeenCalled();
    expect(result.content[0].text).toContain("attempting to open this authorization URL");
    expect(result.content[0].text).toContain("watching for its callback");
    expect(result.content[0].text).toContain(authorizationUrl);
    expect(result.content[0].text).toContain("auth-complete");
    expect(result.content[0].text).toContain('args: { redirectUrl: "PASTE_REDIRECT_URL_HERE" }');
    expect(result.content[0].text).toContain('args: { code: "PASTE_CODE_HERE" }');
    expect(result.content[0].text).toContain("JSON-string args remain supported");
    expect(result.details).toMatchObject({ mode: "auth-start", server: "demo", authorizationUrl });
    expect(result.details).not.toHaveProperty("handoff");
  });

  it("reports background callback completion and resets connection state", async () => {
    mocks.authenticate.mockResolvedValueOnce("authenticated");
    const { executeAuthStart } = await import("../proxy-modes.ts");
    const state = createState();

    await executeAuthStart(state, "demo");

    await vi.waitFor(() => expect(state.manager.close).toHaveBeenCalledWith("demo"));
    expect(state.failureTracker.has("demo")).toBe(false);
    expect(mocks.updateStatusBar).toHaveBeenCalledWith(state);
    expect(state.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: "mcp-oauth-status",
        details: expect.objectContaining({ server: "demo", status: "authenticated" }),
      }),
      { triggerTurn: true },
    );
  });

  it.each(["ui", "headless", "warning-throws", "notify-throws", "stderr-throws"])("preserves background authentication when connection cleanup fails (%s)", async (mode) => {
    mocks.authenticate.mockResolvedValueOnce("authenticated");
    const { executeAuthStart } = await import("../proxy-modes.ts");
    const notify = vi.fn((_message: string, level: string) => {
      if (mode === "notify-throws" || (mode === "warning-throws" && level === "warning")) throw new Error("UI unavailable");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      if (mode === "stderr-throws") throw new Error("stderr unavailable");
    });
    onTestFinished(() => warn.mockRestore());
    const hasUI = mode !== "headless" && mode !== "stderr-throws";
    const state = createState(hasUI ? { ui: { notify } } : {});
    state.manager.close.mockRejectedValueOnce(new AggregateError([
      new Error("transport close failed", { cause: new Error("Authorization: Bearer test-only-canary") }),
    ], "MCP connection cleanup failed"));

    await executeAuthStart(state, "demo");

    await vi.waitFor(() => expect(state.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: "mcp-oauth-status",
        details: { server: "demo", status: "authenticated", nextAction: { connect: "demo" } },
      }),
      { triggerTurn: true },
    ));
    expect(state.sendMessage).toHaveBeenCalledTimes(1);
    expect(mocks.clearFailure).toHaveBeenCalledWith(state, "demo", "auth-background-complete");
    expect(mocks.updateStatusBar).toHaveBeenCalledWith(state);
    expect(mocks.getAuthStatus).not.toHaveBeenCalled();
    const warning = expect.stringMatching(/connection cleanup failed.*"demo"/);
    if (hasUI) {
      expect(notify).toHaveBeenCalledWith(warning, "warning");
      expect(warn).not.toHaveBeenCalled();
    } else expect(warn).toHaveBeenCalledWith(warning);
    expect(JSON.stringify([notify.mock.calls, warn.mock.calls, state.sendMessage.mock.calls])).not.toContain("test-only-canary");

    await executeAuthStart(state, "demo");
    expect(mocks.authenticate).toHaveBeenCalledTimes(2);
  });

  it.each(["before-close", "during-close", "during-close-rejection", "close-abort-error"])("does not publish background completion after cancellation (%s)", async (boundary) => {
    const controller = new AbortController();
    let finishAuth!: (status: string) => void;
    mocks.authenticate.mockImplementationOnce(() => new Promise<string>((resolve) => { finishAuth = resolve; }));
    const { executeAuthStart } = await import("../proxy-modes.ts");
    const notify = vi.fn();
    const state = createState({ owner: { signal: controller.signal }, ui: { notify } });
    if (boundary === "during-close" || boundary === "during-close-rejection") {
      state.manager.close.mockImplementation(async () => {
        controller.abort();
        if (boundary === "during-close-rejection") throw new Error("transport close failed");
      });
    } else if (boundary === "close-abort-error") {
      state.manager.close.mockRejectedValueOnce(new DOMException("Cancelled", "AbortError"));
    }

    await executeAuthStart(state, "demo");
    if (boundary === "before-close") controller.abort();
    finishAuth("authenticated");
    await new Promise(resolve => setTimeout(resolve, 0));

    if (boundary === "before-close") expect(state.manager.close).not.toHaveBeenCalled();
    expect(mocks.clearFailure).not.toHaveBeenCalled();
    expect(mocks.updateStatusBar).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(state.sendMessage).not.toHaveBeenCalled();
  });

  it.each(["rejected", "not_authenticated"])("still reports genuine background authentication failure (%s)", async (outcome) => {
    if (outcome === "rejected") mocks.authenticate.mockRejectedValueOnce(new Error("authentication failed"));
    else mocks.authenticate.mockResolvedValueOnce(outcome);
    const { executeAuthStart } = await import("../proxy-modes.ts");
    const state = createState();

    await executeAuthStart(state, "demo");

    await vi.waitFor(() => expect(state.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ customType: "mcp-oauth-status", details: { server: "demo", status: "failed" } }),
      { triggerTurn: true },
    ));
    expect(state.manager.close).not.toHaveBeenCalled();
    expect(mocks.clearFailure).not.toHaveBeenCalled();
  });

  it("names the cause of a failed background sign-in, sanitized and bounded", async () => {
    mocks.authenticate
      .mockRejectedValueOnce(new AggregateError([
        new Error("issuer \"https://as.example/\" \u001b[31mdoes not match\u001b[0m"),
        new Error("credential store busy."),
      ], "OAuth cancellation cleanup failed"))
      .mockRejectedValueOnce(new Error("word ".repeat(1000)));
    const { executeAuthStart } = await import("../proxy-modes.ts");
    const first = createState();
    const second = createState();

    await executeAuthStart(first, "demo");
    await executeAuthStart(second, "demo");

    const failureText = (state: any) => vi.waitFor(() => {
      const message = state.sendMessage.mock.calls[0]?.[0];
      expect(message?.details).toEqual({ server: "demo", status: "failed" });
      return message.content[0].text as string;
    });
    expect(await failureText(first)).toContain(
      'OAuth authentication failed for "demo": issuer "https://as.example/" does not match; credential store busy. Run mcp(',
    );
    expect((await failureText(second)).length).toBeLessThan(900);
  });

  it("does not publish failure when the owner stops during the credential recheck", async () => {
    const controller = new AbortController();
    mocks.authenticate.mockRejectedValueOnce(new Error("authentication failed"));
    mocks.getAuthStatus.mockImplementationOnce(async () => {
      controller.abort();
      return "not_authenticated";
    });
    const { executeAuthStart } = await import("../proxy-modes.ts");
    const state = createState({ owner: { signal: controller.signal } });
    await executeAuthStart(state, "demo");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mocks.getAuthStatus).toHaveBeenCalled();
    expect(state.sendMessage).not.toHaveBeenCalled();
  });

  it("deduplicates repeated background callback watchers", async () => {
    const { executeAuthStart } = await import("../proxy-modes.ts");
    const state = createState();

    await executeAuthStart(state, "demo");
    await executeAuthStart(state, "demo");

    expect(mocks.startAuth).toHaveBeenCalledTimes(2);
    expect(mocks.authenticate).toHaveBeenCalledTimes(1);
  });

  it("returns a manual handoff for pre-registered HTTPS callbacks", async () => {
    const authorizationUrl = "https://auth.example.com/authorize?redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback";
    mocks.startAuth.mockResolvedValueOnce({ authorizationUrl });
    const { executeAuthStart } = await import("../proxy-modes.ts");

    const state = createState();
    const result = await executeAuthStart(state, "demo");

    expect(mocks.authenticate).not.toHaveBeenCalled();
    expect(state.openBrowser).toHaveBeenCalledWith(authorizationUrl);
    expect(result.details).toStrictEqual({ mode: "auth-start", server: "demo", authorizationUrl, handoff: "manual" });
    expect(result.content[0].text).toContain(authorizationUrl);
    expect(result.content[0].text).toContain("pre-registered HTTPS callback");
    expect(result.content[0].text).toContain("even if the destination page reports an error");
    expect(result.content[0].text).toContain("Remote HTTPS callbacks must include the full callback URL");
    expect(result.content[0].text).not.toContain('args: { code: "PASTE_CODE_HERE" }');
    expect(result.content[0].text).not.toContain("redirected localhost URL");
  });

  it("omits the handoff when OAuth completes without browser authorization", async () => {
    mocks.startAuth.mockResolvedValueOnce({ authorizationUrl: "" });
    const { executeAuthStart } = await import("../proxy-modes.ts");
    const state = createState();

    const result = await executeAuthStart(state, "demo");

    expect(result.details).toMatchObject({ mode: "auth-start", server: "demo", authenticated: true });
    expect(result.details).not.toHaveProperty("handoff");
    expect(mocks.authenticate).not.toHaveBeenCalled();
    expect(state.openBrowser).not.toHaveBeenCalled();
  });

  it("rejects auth-start for non-OAuth servers", async () => {
    const { executeAuthStart } = await import("../proxy-modes.ts");

    const result = await executeAuthStart(createState(), "bearer");

    expect(mocks.startAuth).not.toHaveBeenCalled();
    expect(result.content[0].text).toContain("not configured for OAuth");
    expect(result.details).toMatchObject({ error: "oauth_not_supported" });
    expect(result.details).not.toHaveProperty("handoff");
  });

  it("completes auth from a copied redirect URL and resets connection state", async () => {
    const { executeAuthComplete } = await import("../proxy-modes.ts");
    const state = createState();

    const result = await executeAuthComplete(state, "demo", "http://localhost:19876/callback?code=abc&state=state");

    expect(mocks.completeAuthFromInput).toHaveBeenCalledWith(
      "demo",
      "http://localhost:19876/callback?code=abc&state=state",
      { authStorageOptions: state.authStorageOptions, signal: state.owner.signal, runtime: state.oauthRuntime },
    );
    expect(state.manager.close).toHaveBeenCalledWith("demo");
    expect(state.failureTracker.has("demo")).toBe(false);
    expect(mocks.updateStatusBar).toHaveBeenCalledWith(state);
    expect(result.content[0].text).toContain("OAuth authentication successful");
  });
});
