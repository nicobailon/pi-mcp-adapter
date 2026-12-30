import http from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpServerManager } from "../server-manager.ts";

const servers: http.Server[] = [];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(servers.map(server => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  })));
  await Promise.all(temporaryDirectories.map(directory => rm(directory, { recursive: true, force: true })));
  servers.length = 0;
  temporaryDirectories.length = 0;
});

/** `!command` that reads `.token` from the process it runs in and prints `prefix` + token. */
function readTokenCommand(prefix = ""): string {
  const read = "require('node:fs').readFileSync('.token','utf8').trim()";
  return `!${process.execPath} -e "process.stdout.write('${prefix}' + ${read})"`;
}

async function startTokenServer(observed: string[]): Promise<string> {
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(405, { Allow: "POST" }).end("Method Not Allowed");
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end("Method Not Allowed");
      return;
    }

    observed.push(req.headers.authorization ?? "");
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body) as { id?: string | number; method?: string };
    if (message.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    const result = message.method === "initialize"
      ? {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "token-echo", version: "1.0.0" },
        }
      : message.method === "tools/list"
        ? { tools: [] }
        : undefined;
    if (!result) {
      res.writeHead(500).end(`unexpected method: ${message.method}`);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result,
    }));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind to a TCP port");
  return `http://127.0.0.1:${address.port}/mcp`;
}

describe("command-backed secrets use the session directory", () => {
  it("reads headers, bearerToken and requestHeadersCommand secrets from the manager's cwd", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-mcp-command-cwd-"));
    temporaryDirectories.push(root);
    const hostDirectory = join(root, "A");
    const sessionDirectory = join(root, "B");
    await Promise.all([mkdir(hostDirectory, { recursive: true }), mkdir(sessionDirectory, { recursive: true })]);
    await writeFile(join(hostDirectory, ".token"), "token-from-A");
    await writeFile(join(sessionDirectory, ".token"), "token-from-B");

    const previousCwd = process.cwd();
    // The host process stays in A, like a `/resume` into a session from B.
    process.chdir(hostDirectory);
    try {
      const observed: string[] = [];
      const url = await startTokenServer(observed);
      const manager = new McpServerManager(sessionDirectory);
      try {
        await manager.connect("headers", { url, headers: { Authorization: readTokenCommand("Bearer ") } });
        expect(observed.at(-1)).toBe("Bearer token-from-B");
        await manager.close("headers");

        await manager.connect("bearer", { url, auth: "bearer", bearerToken: readTokenCommand() });
        expect(observed.at(-1)).toBe("Bearer token-from-B");
        await manager.close("bearer");

        await manager.connect("request-headers", {
          url,
          auth: false,
          requestHeadersCommand: {
            command: process.execPath,
            args: ["-e", "process.stdout.write(JSON.stringify({Authorization:`Bearer ${require('node:fs').readFileSync('.token','utf8').trim()}`}))"],
          },
        });
        expect(observed.at(-1)).toBe("Bearer token-from-B");
        await manager.close("request-headers");
      } finally {
        await manager.closeAll();
      }
    } finally {
      process.chdir(previousCwd);
    }
  }, 30_000);
});
