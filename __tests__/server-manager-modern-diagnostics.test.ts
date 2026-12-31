import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { probeMcpEndpoint } from "../mcp-probe.ts";
import { McpServerManager } from "../server-manager.ts";

const version = "2026-07-28";
const servers: http.Server[] = [];
const managers: McpServerManager[] = [];
interface WireRequest {
  headers: http.IncomingHttpHeaders;
  body: { id?: string | number; method?: string };
}
const discovery = {
  resultType: "complete", supportedVersions: [version], capabilities: {},
  ttlMs: 0, cacheScope: "private",
  _meta: { "io.modelcontextprotocol/serverInfo": { name: "modern-wire-fixture", version: "1" } },
};

async function endpoint(reply: (request: WireRequest, response: http.ServerResponse) => void) {
  const wire: WireRequest[] = [];
  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const request = { headers: req.headers, body: text ? JSON.parse(text) : {} };
    wire.push(request);
    reply(request, res);
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No TCP address");
  return { url: `http://127.0.0.1:${address.port}/mcp`, wire };
}

function connect(definition: Parameters<McpServerManager["connect"]>[1]) {
  const manager = new McpServerManager();
  managers.push(manager);
  return manager.connect("fixture", definition).then(
    () => { throw new Error("Expected the connection to fail"); },
    reason => reason as Error,
  );
}

afterEach(async () => {
  await Promise.all(managers.splice(0).map(manager => manager.closeAll()));
  for (const server of servers) server.closeAllConnections();
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

describe("HTTP connection diagnostics on the wire", () => {
  it("diagnoses a 2026-07-28 pin with server/discover only and without configured headers", async () => {
    const { url, wire } = await endpoint((_request, res) => res.writeHead(404, { "content-type": "text/plain" }).end());

    const error = await connect({ url, protocolVersion: version, headers: { "X-Fixture": "configured" } });

    expect(error.message).toContain("probe:");
    expect(wire.map(request => request.body.method)).toEqual(["server/discover", "server/discover"]);
    expect(wire[0]!.headers["x-fixture"]).toBe("configured");
    expect(wire[1]!.headers["x-fixture"]).toBeUndefined();
  });

  it("diagnoses a server with no protocolVersion through modern discovery first", async () => {
    const { url, wire } = await endpoint((request, res) => {
      if (request.body.method === "server/discover") {
        res.writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: request.body.id, result: discovery }));
      } else {
        res.writeHead(400, { "content-type": "application/json" }).end("{}");
      }
    });

    const error = await connect({ url });

    expect(error.message).toContain(`probe: endpoint supports stateless MCP ${version} server/discover`);
    expect(wire.map(request => request.body.method)).toEqual(["initialize", "server/discover"]);
  });

  it("starts no diagnostic request for a pre-cancelled operation", async () => {
    const { url, wire } = await endpoint((_request, res) => res.writeHead(500).end());

    await expect(probeMcpEndpoint(url, { signal: AbortSignal.abort(new Error("already cancelled")) }))
      .rejects.toThrow("already cancelled");
    expect(wire).toHaveLength(0);
  });
});
