import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeSearch } from "../proxy-modes.ts";
import { checkSearchRegex } from "../regex-safety.ts";
import type { McpExtensionState } from "../state.ts";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

const spawn = vi.mocked(spawnSync);
const { spawnSync: realSpawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
const node = process.execPath;
const compiledPi = join(import.meta.dirname, "pi-compiled");
const missingExecutable = join(import.meta.dirname, "missing-recheck-executable");
const pattern = "^demo$";

function forceCompiledBun() {
  vi.stubGlobal("process", Object.create(process, {
    execPath: { value: compiledPi },
    versions: { value: { ...process.versions, bun: "1.4.5" } },
  }));
}

function forceNative(path = "mock-native") {
  vi.stubEnv("RECHECK_BACKEND", "native");
  vi.stubEnv("RECHECK_BIN", path);
}

afterEach(() => {
  spawn.mockReset();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("regex search safety", () => {
  it("uses the real pure checker after a native launch failure", () => {
    forceNative(missingExecutable);
    expect(checkSearchRegex(pattern)).toBe("safe");
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls[1]?.[2]?.env?.RECHECK_BACKEND).toBe("pure");
    expect(process.env.RECHECK_BACKEND).toBe("native");
  });

  it("classifies the regression pattern in pure JS, without matching an input", () => {
    vi.stubEnv("RECHECK_BACKEND", "pure");
    expect(checkSearchRegex("(a+)+$")).toBe("vulnerable");
    expect(spawn).toHaveBeenCalledOnce();
  });

  it.each([
    [0, "safe"],
    [1, "vulnerable"],
  ] as const)("uses a direct checker verdict (exit %s, %s) without a retry", (exit, status) => {
    forceNative();
    spawn.mockReturnValueOnce({ pid: 1, output: [], stderr: null, signal: null, status: exit, stdout: `Input     : /${pattern}/i\r\nStatus : ${status}\r\n` });
    expect(checkSearchRegex(pattern)).toBe(status);
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]?.[1]).toContain(`/${pattern}/i`);
    expect(spawn.mock.calls[0]?.[1]).not.toContain("agent");
  });

  it.each([
    ["unknown verdict", 1, `Input : /${pattern}/i\nStatus : unknown`],
    ["invalid output", 0, "startup banner"],
    ["non-zero exit", 1, `Input : /${pattern}/i\nStatus : safe`],
  ] as const)("retries after %s", (_reason, status, stdout) => {
    forceNative();
    spawn.mockReturnValueOnce({ pid: 1, output: [], stderr: null, signal: null, status, stdout });
    expect(checkSearchRegex(pattern)).toBe("safe");
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("preserves an explicit worker backend without launching a native checker", () => {
    vi.stubEnv("RECHECK_BACKEND", "worker");
    expect(checkSearchRegex(pattern)).toBe("safe");
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]?.[2]?.env?.RECHECK_BACKEND).toBe("worker");
  });

  it("uses lossless input for a pattern that cannot use CLI diagnostics", () => {
    forceNative();
    const query = "^日本/語\n?$";
    expect(checkSearchRegex(query)).toBe("safe");
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]?.[2]?.input).toBe(JSON.stringify(query));
  });

  it("uses PATH Node instead of invoking the compiled Bun app", () => {
    vi.stubEnv("RECHECK_BACKEND", "native");
    forceCompiledBun();
    spawn.mockImplementation((command, args, options) => realSpawn(
      node, command === "node" ? args : ["-e", "process.exit(64)"], options,
    ));

    expect(checkSearchRegex("^中文$")).toBe("safe");
    vi.stubEnv("RECHECK_BACKEND", "pure");
    expect(checkSearchRegex("(a+)+$")).toBe("vulnerable");
    expect(spawn.mock.calls.map(([command]) => command)).toEqual(["node", "node"]);
  });

  it.each(["missing", "broken"])("uses compiled Bun in CLI mode when PATH Node is %s", failure => {
    vi.stubEnv("RECHECK_BACKEND", "pure");
    forceCompiledBun();
    spawn.mockImplementation((command, args, options) => {
      if (command === "node" && failure === "missing") return realSpawn(missingExecutable, args, options);
      // Run the real script only if the compiled app was started in Bun CLI mode, with Bun-compatible args.
      const bunCli = command === compiledPi && options?.env?.BUN_BE_BUN === "1" && args?.[0] === "-e";
      return realSpawn(node, bunCli ? args : ["-e", "process.exit(64)"], options);
    });

    expect(checkSearchRegex("^中文\n?$")).toBe("safe");
    expect(spawn.mock.calls.map(([command]) => command)).toEqual(["node", compiledPi]);
    expect(spawn.mock.calls[1]?.[1]).toEqual(["-e", expect.any(String)]);
    expect(spawn.mock.calls[1]?.[2]).toMatchObject({ timeout: 2_000, killSignal: "SIGKILL", stdio: ["pipe", "pipe", "ignore"] });
  });

  it("does not retry with Bun after PATH Node hits the watchdog", () => {
    vi.stubEnv("RECHECK_BACKEND", "pure");
    forceCompiledBun();
    spawn.mockReturnValueOnce({
      pid: 1, output: [], stderr: null, signal: "SIGKILL", status: null, stdout: "",
      error: Object.assign(new Error("checker timed out"), { code: "ETIMEDOUT" }),
    });

    expect(checkSearchRegex(pattern)).toBe("failed");
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]?.[0]).toBe("node");
  });

  it("looks up Node on PATH if the current Node executable is gone", () => {
    vi.stubEnv("RECHECK_BACKEND", "pure");
    vi.stubGlobal("process", Object.create(process, { execPath: { value: missingExecutable } }));
    spawn.mockImplementation((command, args, options) => realSpawn(command === "node" ? node : command, args, options));

    expect(checkSearchRegex(pattern)).toBe("safe");
    expect(spawn.mock.calls.map(([command]) => command)).toEqual([missingExecutable, "node"]);
  });

  it.each(["native", "java"])("directly kills and reaps a stuck %s checker before fallback", backend => {
    vi.stubEnv("RECHECK_BACKEND", backend);
    vi.stubEnv("RECHECK_BIN", "mock-native");
    vi.stubEnv("RECHECK_JAR", "mock.jar");
    const dir = mkdtempSync(join(tmpdir(), "pi-regex-check-"));
    const pidFile = join(dir, "pid");
    spawn.mockImplementationOnce((_file, _args, options) => realSpawn(process.execPath, ["-e", `
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      console.error('native startup');
      setTimeout(() => {}, 15_000);
    `], options));
    try {
      expect(checkSearchRegex(pattern)).toBe("safe");
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(spawn.mock.calls[0]?.[2]).toMatchObject({ timeout: 2_000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] });
      expect(spawn.mock.results[0]?.value.error?.code).toBe("ETIMEDOUT");
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      if (backend === "java") expect(spawn.mock.calls[0]?.[1]?.slice(0, 2)).toEqual(["-jar", "mock.jar"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects when both checker launches throw, before reading the catalog", async () => {
    forceNative();
    const fail = () => { throw new Error("checker launch failed"); };
    spawn.mockImplementationOnce(fail).mockImplementationOnce(fail);
    const readCatalog = vi.fn(() => new Map());
    const state = { get toolMetadata() { return readCatalog(); } } as unknown as McpExtensionState;
    const result = await executeSearch(state, pattern, true);
    expect(result.content[0]).toEqual({ type: "text", text: "Regex query rejected because safety analysis failed." });
    expect(result.details).toMatchObject({ mode: "search", error: "unsafe_pattern" });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(readCatalog).not.toHaveBeenCalled();
  });
});
