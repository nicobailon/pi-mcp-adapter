import { describe, expect, it } from "vitest";
import { projectToolSchema, toolArgumentIssues } from "../tool-arguments.ts";

const jiraIssue = {
  type: "object",
  properties: { cloudId: { type: "string" }, issueIdOrKey: { type: "string" } },
  required: ["cloudId", "issueIdOrKey"],
  additionalProperties: false,
};
const binding = { cloudId: "abc-123" };

describe("projectToolSchema", () => {
  it("binds nothing to a tool that doesn't take the argument", () => {
    const schema = { type: "object", properties: { query: { type: "string" } } };

    expect(projectToolSchema(schema, binding)).toEqual({ schema, keys: [] });
  });

  it("counts the bound arguments toward the schema's property limits", () => {
    expect(projectToolSchema({ ...jiraIssue, minProperties: 2, maxProperties: 2 }, binding).schema).toMatchObject({ minProperties: 1, maxProperties: 1 });
  });

  it("refuses a binding that a composed or referenced part of the schema also uses", () => {
    const conditional = { ...jiraIssue, if: { required: ["cloudId"] }, then: { required: ["projectKey"] } };
    const referenced = { $ref: "#/$defs/Args", $defs: { Args: jiraIssue } };
    const dependent = { ...jiraIssue, dependentRequired: { issueIdOrKey: ["cloudId"] } };
    const enumerated = { ...jiraIssue, enum: [{ cloudId: "abc-123", issueIdOrKey: "PROJ-1" }] };
    const nestedConst = { ...jiraIssue, anyOf: [{ const: { cloudId: "abc-123", issueIdOrKey: "PROJ-1" } }] };

    for (const schema of [conditional, referenced, dependent, enumerated, nestedConst]) {
      expect(projectToolSchema(schema, binding)).toMatchObject({ schema, keys: [], refused: expect.stringContaining("cloudId") });
    }
    for (const limit of [{ minProperties: 2 }, { not: { additionalProperties: false } }]) {
      const schema = { ...jiraIssue, allOf: [limit] };
      expect(projectToolSchema(schema, binding)).toMatchObject({ schema, keys: [], refused: expect.stringContaining("limits which arguments") });
    }
    expect(projectToolSchema({ type: "object", properties: { query: {} }, allOf: [{ minProperties: 1 }] }, binding)).not.toHaveProperty("refused");
    expect(projectToolSchema({ ...jiraIssue, anyOf: [{ required: ["issueIdOrKey"] }] }, binding).keys).toEqual(["cloudId"]);
  });

  it("binds a key that a composed part names only inside another argument or as a value", () => {
    const nested = { ...jiraIssue, anyOf: [{ properties: { filter: { properties: { cloudId: { type: "string" } } } } }] };
    const enumValue = { ...jiraIssue, oneOf: [{ properties: { field: { enum: ["cloudId"] } } }] };

    expect(projectToolSchema(nested, binding).keys).toEqual(["cloudId"]);
    expect(projectToolSchema(enumValue, binding).keys).toEqual(["cloudId"]);
  });
});

describe("toolArgumentIssues", () => {
  it("names each enabled server's tool whose binding is refused", () => {
    const conditional = { ...jiraIssue, if: { required: ["cloudId"] }, then: { required: ["projectKey"] } };
    const tools = [{ name: "get_issue", inputSchema: jiraIssue }, { name: "search", inputSchema: conditional }];
    const entry = { configHash: "", tools, resources: [], cachedAt: 0 };
    const cache = { version: 1, servers: { jira: entry, off: entry } };

    expect(toolArgumentIssues({ jira: { command: "x", toolArguments: binding }, off: { command: "x", toolArguments: binding, disabled: true } }, cache))
      .toEqual(['toolArguments of MCP server "jira" are not applied to tool "search": its input schema uses "cloudId" in a composed or conditional part.']);
  });
});
