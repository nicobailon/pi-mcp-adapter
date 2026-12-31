import { describe, expect, it } from "vitest";
import { projectToolSchema, resolveBoundArguments, toolArgumentIssues, withBoundArguments } from "../tool-arguments.ts";

const jiraIssue = {
  type: "object",
  properties: { cloudId: { type: "string" }, issueIdOrKey: { type: "string" } },
  required: ["cloudId", "issueIdOrKey"],
  additionalProperties: false,
};
const binding = { cloudId: "abc-123" };

describe("projectToolSchema", () => {
  it("hides a bound property from the schema", () => {
    expect(projectToolSchema(jiraIssue, binding)).toEqual({
      schema: { type: "object", properties: { issueIdOrKey: { type: "string" } }, required: ["issueIdOrKey"], additionalProperties: false },
      keys: ["cloudId"],
    });
  });

  it("binds nothing to a tool that doesn't take the argument", () => {
    const schema = { type: "object", properties: { query: { type: "string" } } };

    expect(projectToolSchema(schema, binding)).toEqual({ schema, keys: [] });
  });

  it("refuses a binding that a composed or referenced part of the schema also uses", () => {
    const conditional = { ...jiraIssue, if: { required: ["cloudId"] }, then: { required: ["projectKey"] } };
    const referenced = { $ref: "#/$defs/Args", $defs: { Args: jiraIssue } };
    const dependent = { ...jiraIssue, dependentRequired: { issueIdOrKey: ["cloudId"] } };

    for (const schema of [conditional, referenced, dependent]) {
      expect(projectToolSchema(schema, binding)).toMatchObject({ schema, keys: [], refused: expect.stringContaining("cloudId") });
    }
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

describe("resolveBoundArguments", () => {
  it("expands environment variables and wins over the caller's value", () => {
    const resolved = resolveBoundArguments("jira", { cloudId: "${CLOUD}" }, ["cloudId"], { CLOUD: "abc-123" });

    expect(resolved).toEqual({ ok: true, bound: { cloudId: "abc-123" } });
    expect(resolved.ok && withBoundArguments({ issueIdOrKey: "PROJ-1", cloudId: "other" }, resolved.bound))
      .toEqual({ issueIdOrKey: "PROJ-1", cloudId: "abc-123" });
  });

  it("refuses the call when a bound value's environment variable is unset", () => {
    expect(resolveBoundArguments("jira", { cloudId: "${CLOUD}" }, ["cloudId"], {})).toEqual({
      ok: false,
      message: 'MCP server "jira" binds tool argument "cloudId" to environment variable CLOUD, which is not set, so the call was not sent.',
    });
  });
});
