import { describe, expect, it } from "vitest";
import { hideBoundArguments, toolArgumentIssues } from "../tool-arguments.ts";

const jiraIssue = {
  type: "object",
  properties: { cloudId: { type: "string" }, issueIdOrKey: { type: "string" } },
  required: ["cloudId", "issueIdOrKey"],
  additionalProperties: false,
};
const conditional = { ...jiraIssue, if: { required: ["issueIdOrKey"] }, then: { required: ["projectKey"] } };
const binding = { cloudId: "abc-123" };

describe("toolArguments on schemas that are not simple", () => {
  it("keeps the full schema of such a tool and names it once per enabled server", () => {
    const unrelated = { type: "object", properties: { query: { type: "string" } }, anyOf: [{ required: ["query"] }] };
    const tools = [{ name: "get_issue", inputSchema: jiraIssue }, { name: "search", inputSchema: conditional }, { name: "status", inputSchema: unrelated }];
    const entry = { configHash: "", tools, resources: [], cachedAt: 0 };
    const cache = { version: 1, servers: { jira: entry, off: entry } };

    expect(hideBoundArguments(conditional, binding)).toBe(conditional);
    expect(toolArgumentIssues({ jira: { command: "x", toolArguments: binding }, off: { command: "x", toolArguments: binding, disabled: true } }, cache))
      .toEqual(['toolArguments of MCP server "jira" are not applied to tool "search": its input schema uses "if", and only simple object schemas are supported.']);
  });
});
