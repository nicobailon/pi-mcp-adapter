import { existsSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

// Like a code index: `projectPath` is required unless the directory it runs in has an index.
// With "static" as its argument it lists the same schema everywhere. Without it, it fails to start where `.broken` exists.
if (process.argv[2] !== "static" && existsSync(".broken")) process.exit(1);
const required = process.argv[2] === "static" || existsSync(".index") ? ["query"] : ["query", "projectPath"];
const server = new Server({ name: "directory-schema-server", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{
    name: "explore",
    inputSchema: { type: "object", properties: { query: { type: "string" }, projectPath: { type: "string" } }, required },
  }],
}));

await server.connect(new StdioServerTransport());
