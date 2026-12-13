import { execFile, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { createRequestHeadersCommandFetch } from "../request-headers-command.ts";

function commandScript(source: string): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-mcp-request-headers-"));
  const path = join(dir, "command.mjs");
  writeFileSync(path, source);
  return path;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// The command runs `action` only once its long-lived helper has started and recorded its PID.
function commandWithRunningHelper(action: string): { script: string; pidFile: string } {
  const pidFile = join(mkdtempSync(join(tmpdir(), "pi-mcp-request-headers-")), "helper.pid");
  const helper = commandScript(`
import { renameSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, String(process.pid));
renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)});
setInterval(() => {}, 1000);
`);
  const script = commandScript(`
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
spawn(process.execPath, [${JSON.stringify(helper)}], { stdio: "ignore" }).unref();
const waitForHelper = setInterval(() => {
  if (!existsSync(${JSON.stringify(pidFile)})) return;
  clearInterval(waitForHelper);
  ${action}
}, 5);
`);
  return { script, pidFile };
}

// SIGKILL delivery is asynchronous, so wait a bounded time for the helper to exit.
// The bound stays under vitest's 5s test timeout so a survivor is killed and reported.
// A killed orphan stays a zombie until PID 1 reaps it, which some container inits never do.
async function expectHelperToExit(pidFile: string): Promise<void> {
  const pid = Number(readFileSync(pidFile, "utf8"));
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    if (spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim().startsWith("Z")) return;
    await delay(20);
  }
  process.kill(pid, "SIGKILL");
  expect.fail(`helper process ${pid} survived cleanup`);
}

async function runWithWindowsTaskkillExitCode(status: number): Promise<Response> {
  const dir = mkdtempSync(join(tmpdir(), "pi-mcp-request-headers-taskkill-"));
  const priorPlatform = process.platform;
  const taskkill = join(dir, priorPlatform === "win32" ? "taskkill.cmd" : "taskkill");
  writeFileSync(taskkill, priorPlatform === "win32" ? `@exit ${status}\r\n` : `#!/bin/sh\nexit ${status}\n`);
  chmodSync(taskkill, 0o755);
  const priorPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${priorPath ?? ""}`;
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  try {
    const script = commandScript('process.stdout.write(JSON.stringify({ "x-derived": "ok" }));\n');
    const fetch = createRequestHeadersCommandFetch(
      { command: process.execPath, args: [script] },
      async () => new Response("ok"),
    );
    return await fetch("https://mcp.example.test/mcp");
  } finally {
    process.env.PATH = priorPath;
    Object.defineProperty(process, "platform", { configurable: true, value: priorPlatform });
  }
}

const readEnvelope = `
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { input += chunk; });
process.stdin.on("end", () => {
  const request = JSON.parse(input);
  const body = Buffer.from(request.bodyBase64, "base64").toString("utf8");
  process.stdout.write(JSON.stringify({
    "x-derived-method": request.method,
    "x-derived-body": body,
    "x-derived-actor": process.env.TEST_ACTOR,
  }));
});
`;

describe("per-request HTTP header commands", () => {
  it.each(["init", "Request"])("aborts a streamed response after garbage collection using the %s signal", async mode => {
    await promisify(execFile)(process.execPath, [
      "--expose-gc",
      "--import", "tsx",
      fileURLToPath(new URL("./fixtures/request-headers-stream.ts", import.meta.url)),
      mode,
    ], { timeout: 10_000 });
  }, 15_000);

  it("uses the init signal override instead of the input Request signal", async () => {
    const script = commandScript('process.stdout.write("{}");\n');
    const inputController = new AbortController();
    const overrideController = new AbortController();
    const input = new Request("https://mcp.example.test/mcp", { signal: inputController.signal });
    let forwardedSignal: AbortSignal | null | undefined;
    const fetch = createRequestHeadersCommandFetch(
      { command: process.execPath, args: [script] },
      async (_input, init) => {
        forwardedSignal = init?.signal;
        return new Response("ok");
      },
    );

    await fetch(input, { signal: overrideController.signal });
    inputController.abort();
    expect(forwardedSignal?.aborted).toBe(false);
    overrideController.abort();
    expect(forwardedSignal?.aborted).toBe(true);
  });

  it("detaches the input Request signal for an explicit null override", async () => {
    const script = commandScript('process.stdout.write("{}");\n');
    const controller = new AbortController();
    const input = new Request("https://mcp.example.test/mcp", { signal: controller.signal });
    let forwardedSignal: AbortSignal | null | undefined;
    const fetch = createRequestHeadersCommandFetch(
      { command: process.execPath, args: [script] },
      async (_input, init) => {
        forwardedSignal = init?.signal;
        return new Response("ok");
      },
    );

    controller.abort();
    await fetch(input, { signal: null });
    expect(forwardedSignal?.aborted).toBe(false);
  });

  it("derives headers from the exact request and preserves existing headers", async () => {
    const script = commandScript(readEnvelope);
    let forwarded: Request | undefined;
    const fetch = createRequestHeadersCommandFetch({
      command: process.execPath,
      args: [script],
      env: { TEST_ACTOR: "actor-123" },
    }, async (input, init) => {
      forwarded = new Request(input, init);
      return new Response("ok");
    });

    await fetch("https://mcp.example.test/mcp", {
      method: "POST",
      headers: { "x-existing": "kept" },
      body: "exact MCP bytes",
    });

    expect(forwarded?.headers.get("x-existing")).toBe("kept");
    expect(forwarded?.headers.get("x-derived-method")).toBe("POST");
    expect(forwarded?.headers.get("x-derived-body")).toBe("exact MCP bytes");
    expect(forwarded?.headers.get("x-derived-actor")).toBe("actor-123");
  });

  it("expands environment variables in the command, every argument, and env values", async ({ onTestFinished }) => {
    const script = commandScript(`
process.stdout.write(JSON.stringify({
  "x-args": JSON.stringify(process.argv.slice(2)),
  "x-actor": process.env.TEST_ACTOR,
}));
`);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv("TEST_NODE", process.execPath);
    vi.stubEnv("TEST_SCRIPT", script);
    vi.stubEnv("TEST_USER", "alice");
    vi.stubEnv("HOME", "/test/home");
    vi.stubEnv("TEST_MISSING", undefined);

    const fetch = createRequestHeadersCommandFetch({
      command: "${TEST_NODE}",
      args: ["${TEST_SCRIPT}", "user=${TEST_USER}", "${HOME}", "${TEST_MISSING}"],
      env: { TEST_ACTOR: "actor-${TEST_USER}" },
    }, async (_input, init) => new Response(null, { headers: new Headers(init?.headers) }));

    const response = await fetch("https://mcp.example.test/mcp");
    expect(response.headers.get("x-args")).toBe(JSON.stringify(["user=alice", "/test/home", ""]));
    expect(response.headers.get("x-actor")).toBe("actor-alice");
  });

  it("runs for every request instead of caching derived headers", async () => {
    const script = commandScript(readEnvelope);
    const bodies: string[] = [];
    const fetch = createRequestHeadersCommandFetch({
      command: process.execPath,
      args: [script],
    }, async (input, init) => {
      bodies.push(new Request(input, init).headers.get("x-derived-body") ?? "");
      return new Response("ok");
    });

    await fetch("https://mcp.example.test/mcp", { method: "POST", body: "one" });
    await fetch("https://mcp.example.test/mcp", { method: "POST", body: "two" });
    expect(bodies).toEqual(["one", "two"]);
  });

  it("treats Windows taskkill exit code 128 as successful cleanup", async () => {
    await expect(runWithWindowsTaskkillExitCode(128)).resolves.toBeInstanceOf(Response);
  });

  it("preserves real Windows taskkill cleanup failures", async () => {
    await expect(runWithWindowsTaskkillExitCode(7)).rejects.toThrow(
      "HTTP request headers command cleanup failed: taskkill exited with code 7",
    );
  });

  it.skipIf(process.platform === "win32")("uses one cleanup process snapshot per stabilization pass", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-mcp-request-headers-ps-"));
    const calls = join(dir, "calls");
    const ps = join(dir, "ps");
    writeFileSync(ps, `#!/bin/sh\nprintf 'scan\\n' >> ${JSON.stringify(calls)}\n`);
    chmodSync(ps, 0o755);
    const priorPath = process.env.PATH;
    process.env.PATH = dir;
    try {
      const fetch = createRequestHeadersCommandFetch(
        { command: "/usr/bin/printf", args: ["{}"] },
        async () => new Response("ok"),
      );
      await expect(fetch("https://mcp.example.test/mcp")).resolves.toBeInstanceOf(Response);
      const snapshots = readFileSync(calls, "utf8").trim().split("\n");
      expect(snapshots.length).toBeGreaterThanOrEqual(3);
    } finally {
      process.env.PATH = priorPath;
    }
  });

  it("fails closed when the command exits unsuccessfully", async () => {
    const script = commandScript("process.exit(7);\n");
    const fetch = createRequestHeadersCommandFetch({ command: process.execPath, args: [script] });
    await expect(fetch("https://mcp.example.test/mcp")).rejects.toThrow(
      "HTTP request headers command exited with code 7",
    );
  });

  it.skipIf(process.platform === "win32")("kills helpers when the command exits unsuccessfully", async () => {
    const { script, pidFile } = commandWithRunningHelper("process.exit(7);");
    const fetch = createRequestHeadersCommandFetch({ command: process.execPath, args: [script] });

    await expect(fetch("https://mcp.example.test/mcp")).rejects.toThrow(
      "HTTP request headers command exited with code 7",
    );
    await expectHelperToExit(pidFile);
  });

  it("fails closed on malformed command output", async () => {
    const script = commandScript('process.stdout.write("not-json");\n');
    const fetch = createRequestHeadersCommandFetch({ command: process.execPath, args: [script] });
    await expect(fetch("https://mcp.example.test/mcp")).rejects.toThrow(
      "HTTP request headers command returned invalid JSON",
    );
  });

  it.skipIf(process.platform === "win32")("kills helpers when the command returns valid output", async () => {
    const { script, pidFile } = commandWithRunningHelper('process.stdout.write(JSON.stringify({ "x-derived": "ok" }));');
    const fetch = createRequestHeadersCommandFetch(
      { command: process.execPath, args: [script] },
      async () => new Response("ok"),
    );

    const response = await fetch("https://mcp.example.test/mcp");
    expect(response.status).toBe(200);
    await expectHelperToExit(pidFile);
  });

  it.skipIf(process.platform === "win32")("kills helpers when the command returns malformed output", async () => {
    const { script, pidFile } = commandWithRunningHelper('process.stdout.write("not-json");');
    const fetch = createRequestHeadersCommandFetch({ command: process.execPath, args: [script] });

    await expect(fetch("https://mcp.example.test/mcp")).rejects.toThrow(
      "HTTP request headers command returned invalid JSON",
    );
    await expectHelperToExit(pidFile);
  });

  it("kills a command that keeps running after timeout", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "pi-mcp-request-headers-")), "marker");
    const script = commandScript(`
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
setTimeout(() => {
  writeFileSync(${JSON.stringify(marker)}, "alive");
}, 100);
setInterval(() => {}, 1000);
`);
    const fetch = createRequestHeadersCommandFetch({ command: process.execPath, args: [script], timeoutMs: 25 });

    await expect(fetch("https://mcp.example.test/mcp")).rejects.toThrow(
      "HTTP request headers command timed out after 25ms",
    );
    await delay(200);
    expect(existsSync(marker)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("kills descendant commands after timeout", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "pi-mcp-request-headers-")), "marker");
    const descendant = commandScript(`
import { writeFileSync } from "node:fs";
setTimeout(() => {
  writeFileSync(${JSON.stringify(marker)}, "alive");
}, 100);
setInterval(() => {}, 1000);
`);
    const script = commandScript(`
import { spawn } from "node:child_process";
spawn(process.execPath, [${JSON.stringify(descendant)}], { stdio: "ignore" });
setInterval(() => {}, 1000);
`);
    const fetch = createRequestHeadersCommandFetch({ command: process.execPath, args: [script], timeoutMs: 25 });

    await expect(fetch("https://mcp.example.test/mcp")).rejects.toThrow(
      "HTTP request headers command timed out after 25ms",
    );
    await delay(200);
    expect(existsSync(marker)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("kills descendants that move into another process group", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "pi-mcp-request-headers-")), "marker");
    const descendant = commandScript(`
import { writeFileSync } from "node:fs";
setTimeout(() => {
  writeFileSync(${JSON.stringify(marker)}, "alive");
}, 100);
setInterval(() => {}, 1000);
`);
    const script = commandScript(`
import { spawn } from "node:child_process";
spawn(process.execPath, [${JSON.stringify(descendant)}], { detached: true, stdio: "ignore" });
setInterval(() => {}, 1000);
`);
    const fetch = createRequestHeadersCommandFetch({ command: process.execPath, args: [script], timeoutMs: 25 });

    await expect(fetch("https://mcp.example.test/mcp")).rejects.toThrow(
      "HTTP request headers command timed out after 25ms",
    );
    await delay(200);
    expect(existsSync(marker)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("kills descendants that reparent before timeout", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "pi-mcp-request-headers-")), "marker");
    const descendant = commandScript(`
import { writeFileSync } from "node:fs";
setTimeout(() => {
  writeFileSync(${JSON.stringify(marker)}, "alive");
}, 150);
setInterval(() => {}, 1000);
`);
    const spawner = commandScript(`
import { spawn } from "node:child_process";
spawn(process.execPath, [${JSON.stringify(descendant)}], { detached: true, stdio: "ignore" }).unref();
`);
    const script = commandScript(`
import { spawn } from "node:child_process";
spawn(process.execPath, [${JSON.stringify(spawner)}], { stdio: "ignore" });
setInterval(() => {}, 1000);
`);
    const fetch = createRequestHeadersCommandFetch({ command: process.execPath, args: [script], timeoutMs: 75 });

    await expect(fetch("https://mcp.example.test/mcp")).rejects.toThrow(
      "HTTP request headers command timed out after 75ms",
    );
    await delay(220);
    expect(existsSync(marker)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("fails closed before running the command when process discovery fails", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "pi-mcp-request-headers-")), "marker");
    const script = commandScript(`
import { writeFileSync } from "node:fs";
setTimeout(() => {
  writeFileSync(${JSON.stringify(marker)}, "alive");
}, 100);
setInterval(() => {}, 1000);
`);
    process.env.PI_MCP_ADAPTER_TEST_FAIL_PS = "1";
    try {
      const fetch = createRequestHeadersCommandFetch({ command: process.execPath, args: [script], timeoutMs: 25 });

      await expect(fetch("https://mcp.example.test/mcp")).rejects.toThrow(
        "HTTP request headers command cleanup failed: ps exited with code 1",
      );
      await delay(200);
      expect(existsSync(marker)).toBe(false);
    } finally {
      delete process.env.PI_MCP_ADAPTER_TEST_FAIL_PS;
    }
  });

  it.skipIf(process.platform === "win32")("fails closed before running helpers when process discovery fails before successful output", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "pi-mcp-request-headers-")), "marker");
    const helper = commandScript(`
import { writeFileSync } from "node:fs";
setTimeout(() => {
  writeFileSync(${JSON.stringify(marker)}, "alive");
}, 150);
setInterval(() => {}, 1000);
`);
    const script = commandScript(`
import { spawn } from "node:child_process";
spawn(process.execPath, [${JSON.stringify(helper)}], { stdio: "ignore" }).unref();
setTimeout(() => {
  process.stdout.write(JSON.stringify({ "x-derived": "ok" }));
}, 75);
`);
    process.env.PI_MCP_ADAPTER_TEST_FAIL_PS = "1";
    try {
      const fetch = createRequestHeadersCommandFetch({ command: process.execPath, args: [script] });

      await expect(fetch("https://mcp.example.test/mcp")).rejects.toThrow(
        "HTTP request headers command cleanup failed: ps exited with code 1",
      );
      await delay(220);
      expect(existsSync(marker)).toBe(false);
    } finally {
      delete process.env.PI_MCP_ADAPTER_TEST_FAIL_PS;
    }
  });

  it.skipIf(process.platform === "win32")("fails closed before running helpers when process discovery fails before unsuccessful output", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "pi-mcp-request-headers-")), "marker");
    const helper = commandScript(`
import { writeFileSync } from "node:fs";
setTimeout(() => {
  writeFileSync(${JSON.stringify(marker)}, "alive");
}, 150);
setInterval(() => {}, 1000);
`);
    const script = commandScript(`
import { spawn } from "node:child_process";
spawn(process.execPath, [${JSON.stringify(helper)}], { stdio: "ignore" }).unref();
setTimeout(() => {
  process.exit(1);
}, 75);
`);
    process.env.PI_MCP_ADAPTER_TEST_FAIL_PS = "1";
    try {
      const fetch = createRequestHeadersCommandFetch({ command: process.execPath, args: [script] });

      await expect(fetch("https://mcp.example.test/mcp")).rejects.toThrow(
        "HTTP request headers command cleanup failed: ps exited with code 1",
      );
      await delay(220);
      expect(existsSync(marker)).toBe(false);
    } finally {
      delete process.env.PI_MCP_ADAPTER_TEST_FAIL_PS;
    }
  });

  it("validates configuration before issuing a request", () => {
    expect(() => createRequestHeadersCommandFetch({ command: "" })).toThrow(
      "requires a non-empty command",
    );
    expect(() => createRequestHeadersCommandFetch({ command: "node", timeoutMs: 0 })).toThrow(
      "timeoutMs must be an integer between 1 and 60000",
    );
  });

  it.skipIf(process.platform === "win32")("tolerates ps output exceeding the default spawnSync buffer", async () => {
    // `ps axeww` dumps every process environment; on busy hosts that exceeds
    // spawnSync's 1 MiB default maxBuffer, which SIGTERMs `ps` and makes
    // process discovery fail spuriously. A fake `ps` emitting ~1.7 MiB of
    // valid lines must not break the request.
    const dir = mkdtempSync(join(tmpdir(), "pi-mcp-request-headers-ps-"));
    const ps = join(dir, "ps");
    const line = "1 1 " + "x".repeat(64);
    const lineCount = 24_000; // ~1.7 MiB, comfortably over 1 MiB
    // Shell builtins only: the test runs with PATH restricted to this dir, so
    // external binaries like `yes`/`head` would not be found (exit 127).
    writeFileSync(ps, `#!/bin/sh\ni=0\nwhile [ "$i" -lt ${lineCount} ]; do\n  echo ${JSON.stringify(line)}\n  i=$((i + 1))\ndone\n`);
    chmodSync(ps, 0o755);
    const priorPath = process.env.PATH;
    process.env.PATH = dir;
    try {
      const fetch = createRequestHeadersCommandFetch(
        { command: "/usr/bin/printf", args: ["{}"] },
        async () => new Response("ok"),
      );
      await expect(fetch("https://mcp.example.test/mcp")).resolves.toBeInstanceOf(Response);
    } finally {
      process.env.PATH = priorPath;
    }
  });

  it.skipIf(process.platform === "win32")("fails closed before spawning when the full cleanup scan fails after a lightweight scan would pass", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-mcp-request-headers-ps-"));
    const ps = join(dir, "ps");
    const marker = join(dir, "marker");
    writeFileSync(ps, `#!/bin/sh\ncase "$*" in\n  *axeww*) exit 1 ;;\n  *) exit 0 ;;\nesac\n`);
    chmodSync(ps, 0o755);
    const script = commandScript(`
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "spawned");
process.stdout.write(JSON.stringify({ "x-derived": "ok" }));
`);
    const priorPath = process.env.PATH;
    process.env.PATH = dir;
    try {
      const fetch = createRequestHeadersCommandFetch({ command: process.execPath, args: [script] });

      await expect(fetch("https://mcp.example.test/mcp")).rejects.toThrow(
        "HTTP request headers command cleanup failed: ps exited with code 1",
      );
      expect(existsSync(marker)).toBe(false);
    } finally {
      process.env.PATH = priorPath;
    }
  });
});
