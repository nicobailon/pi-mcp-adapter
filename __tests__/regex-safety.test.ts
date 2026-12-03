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
const pattern = "^demo$";

function forceNative(path = "mock-native") {
  vi.stubEnv("RECHECK_BACKEND", "native");
  vi.stubEnv("RECHECK_BIN", path);
}

afterEach(() => {
  spawn.mockReset();
  vi.unstubAllEnvs();
});

describe("regex search safety", () => {
  it("uses the real pure checker after a native launch failure", () => {
    forceNative(join(import.meta.dirname, "missing-recheck-executable"));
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

  it.each(["native", "java"])("directly kills and reaps a stuck %s checker before fallback", async backend => {
    vi.stubEnv("RECHECK_BACKEND", backend);
    vi.stubEnv("RECHECK_BIN", "mock-native");
    vi.stubEnv("RECHECK_JAR", "mock.jar");
    const dir = mkdtempSync(join(tmpdir(), "pi-regex-check-"));
    const pidFile = join(dir, "pid");
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    spawn.mockImplementationOnce((_file, _args, options) => actual.spawnSync(process.execPath, ["-e", `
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
