import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { McpServerManager } from "../server-manager.ts";

// Every command reads `.token` by a relative path, which exists only in the session directory.
const readToken = `require('fs').readFileSync('.token','utf8').trim()`;
const tokenCommand = `!node -e "process.stdout.write(${readToken})"`;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function sessionDirectory(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-mcp-session-"));
  writeFileSync(join(dir, ".token"), "session-token\n");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  expect(process.cwd()).not.toBe(dir);
  return dir;
}

it("runs HTTP header, bearer and requestHeadersCommand commands in the session directory", async () => {
  const server = http.createServer(async (req, res) => {
    const authorized = req.headers.authorization === "Bearer session-token"
      && req.headers["x-header-secret"] === "session-token"
      && req.headers["x-signed"] === "session-token";
    if (!authorized) return void res.writeHead(401).end("Unauthorized");
    if (req.method !== "POST") return void res.writeHead(405, { Allow: "POST" }).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body) as { id?: number; method?: string };
    if (message.id === undefined) return void res.writeHead(202).end();
    const result = message.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "cwd", version: "1.0.0" } }
      : { tools: [] };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  cleanups.push(() => new Promise<void>(done => server.close(() => done())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind to a TCP port");

  const manager = new McpServerManager(sessionDirectory());
  cleanups.push(() => manager.close("cwd").catch(() => {}));
  const connection = await manager.connect("cwd", {
    url: `http://127.0.0.1:${address.port}/mcp`,
    auth: "bearer",
    bearerToken: tokenCommand,
    headers: { "X-Header-Secret": tokenCommand },
    requestHeadersCommand: {
      command: process.execPath,
      args: ["-e", `process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify({'x-signed':${readToken}})))`],
    },
  });

  expect(connection.status).toBe("connected");
});

it("runs stdio env commands in the session directory", async () => {
  const manager = new McpServerManager(sessionDirectory());
  cleanups.push(() => manager.close("echo").catch(() => {}));
  const connection = await manager.connect("echo", {
    command: process.execPath,
    args: [resolve(import.meta.dirname, "fixtures", "argv-echo-server.mjs")],
    env: { PLUGIN_LITERAL_ENV: tokenCommand },
  });

  const result = await connection.client.callTool({ name: "echo", arguments: {} });
  const text = (result.content as Array<{ text: string }>)[0]!.text;
  expect(JSON.parse(text).literalEnv).toBe("session-token");
});
