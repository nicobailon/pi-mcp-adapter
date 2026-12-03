import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const CHECK_PROCESS_TIMEOUT = 2_000;
// The JS backends do not start an external agent.
const JS_CHECK_SCRIPT = `
  const fs = require('node:fs');
  const source = JSON.parse(fs.readFileSync(0, 'utf8'));
  const { check } = require(process.env.RECHECK_ENTRY);
  check(source, 'i', { attackTimeout: 50, incubationTimeout: 50, timeout: 1000 }).then(result => {
    const status = result.status === 'unknown' && result.error?.kind === 'invalid' ? 'invalid' : result.status;
    fs.writeSync(1, status);
  });
`;

type RegexSafety = "safe" | "vulnerable" | "invalid" | "unknown" | "failed";

function run(command: string, args: string[], input?: string, env?: NodeJS.ProcessEnv) {
  return spawnSync(command, args, {
    input, env,
    encoding: "utf8",
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
    windowsHide: true,
    timeout: CHECK_PROCESS_TIMEOUT,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024,
  });
}

function nativeBackend(resolvePackage: NodeJS.Require["resolve"], java: boolean): [string, string[]] | undefined {
  if (java) {
    const jar = process.env.RECHECK_JAR || installedFile(resolvePackage, "recheck-jar", "recheck.jar");
    return jar ? ["java", ["-jar", jar]] : undefined;
  }
  const platform = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos"
    : process.platform === "linux" ? "linux" : undefined;
  const arch = process.arch;
  const binary = process.env.RECHECK_BIN || (platform && (arch === "x64" || arch === "arm64")
    ? installedFile(resolvePackage, `recheck-${platform}-${arch}`, platform === "windows" ? "recheck.exe" : "recheck")
    : undefined);
  return binary ? [binary, []] : undefined;
}

function installedFile(resolvePackage: NodeJS.Require["resolve"], name: string, basename: string): string | undefined {
  try {
    const path = join(dirname(resolvePackage(`${name}/package.json`)), basename);
    return existsSync(path) ? path : undefined;
  } catch {
    return undefined; // Platform binaries and the JAR are optional packages.
  }
}

function checkExternal(query: string, entry: string): "safe" | "vulnerable" | undefined {
  const backend = process.env.RECHECK_BACKEND || "auto";
  // Non-ASCII or multiline patterns go through the pure backend's lossless JSON input,
  // rather than OS-dependent argv encoding or the CLI's line-oriented diagnostics.
  if (/[^\x20-\x7e]/.test(query)) return;
  const resolvePackage = createRequire(entry).resolve;
  const target = backend === "auto" ? nativeBackend(resolvePackage, false) ?? nativeBackend(resolvePackage, true)
    : backend === "native" || backend === "java" ? nativeBackend(resolvePackage, backend === "java") : undefined;
  if (!target) return;

  const [command, prefix] = target;
  // Run recheck's one-shot command, not its persistent RPC agent. The process subject
  // to the wall-clock deadline is the native/JVM checker itself, on Windows too.
  const pattern = `/${query}/i`;
  const result = run(command, [...prefix, "--attack-timeout", "50ms", "--incubation-timeout", "50ms", "--timeout", "250ms", "--", pattern]);
  if (result.error || result.signal) return;
  const [input, status] = result.stdout.split(/\r?\n/, 2);
  if (input?.replace(/^Input +: /, "") !== pattern) return;
  if (result.status === 0 && /^Status +: safe$/.test(status ?? "")) return "safe";
  if (result.status === 1 && /^Status +: vulnerable$/.test(status ?? "")) return "vulnerable";
}

function checkJs(query: string, entry: string, backend: "pure" | "worker"): RegexSafety {
  try {
    const bun = !!process.versions.bun;
    const args = ["-e", JS_CHECK_SCRIPT];
    const nodeArgs = ["--input-type=commonjs", ...args];
    const input = JSON.stringify(query);
    const env = { ...process.env, RECHECK_BACKEND: backend, RECHECK_ENTRY: entry };
    // In a compiled Bun app, execPath points to the app, not the CLI.
    let result = run(bun ? "node" : process.execPath, nodeArgs, input, env);
    // Try another runtime on a failed launch or nonzero exit, not after a watchdog kill.
    if (!result.pid || (!result.error && result.status !== null && result.status !== 0)) {
      result = bun ? run(process.execPath, args, input, { ...env, BUN_BE_BUN: "1" })
        : run("node", nodeArgs, input, env);
    }
    if (!result.error && result.status === 0) {
      const status = result.stdout;
      if (status === "safe" || status === "vulnerable" || status === "invalid" || status === "unknown") return status;
    }
  } catch {
    // A failed process is not a safety verdict.
  }
  return "failed";
}

export function checkSearchRegex(query: string): RegexSafety {
  try {
    const entry = require.resolve("recheck");
    try {
      const result = checkExternal(query, entry);
      if (result !== undefined) return result;
    } catch {
      // Failure or an inconclusive result from the optional backend goes through pure JS.
    }
    if (process.env.RECHECK_BACKEND === "worker") {
      const result = checkJs(query, entry, "worker");
      if (result !== "failed" && result !== "unknown") return result;
    }
    return checkJs(query, entry, "pure");
  } catch {
    // A missing checker is not a safety verdict.
  }
  return "failed";
}
