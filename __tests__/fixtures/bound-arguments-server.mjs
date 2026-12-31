import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

// `get_issue` needs a constant `cloudId` on every call, `list_projects` takes none; both answer with the arguments they got.
const server = new Server({ name: "bound-arguments", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{
    name: "get_issue",
    inputSchema: {
      type: "object",
      properties: { cloudId: { type: "string" }, issueIdOrKey: { type: "string" } },
      required: ["cloudId", "issueIdOrKey"],
      additionalProperties: false,
    },
  }, { name: "list_projects", inputSchema: { type: "object", properties: { query: { type: "string" } } } }],
}));
server.setRequestHandler(CallToolRequestSchema, async (request) => ({
  content: [{ type: "text", text: JSON.stringify(request.params.arguments) }],
}));
await server.connect(new StdioServerTransport());
