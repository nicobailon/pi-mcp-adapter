import { describe, expect, it } from "vitest";
import { bindToolArguments, withBoundArguments } from "../tool-arguments.ts";

const jiraIssue = {
  type: "object",
  properties: { cloudId: { type: "string" }, issueIdOrKey: { type: "string" } },
  required: ["cloudId", "issueIdOrKey"],
  additionalProperties: false,
};

describe("bindToolArguments", () => {
  it("hides a bound property from the schema and sends its value", () => {
    const binding = bindToolArguments(jiraIssue, { cloudId: "${CLOUD}" }, { CLOUD: "abc-123" });

    expect(binding).toEqual({
      ok: true,
      schema: { type: "object", properties: { issueIdOrKey: { type: "string" } }, required: ["issueIdOrKey"], additionalProperties: false },
      bound: { cloudId: "abc-123" },
    });
    expect(binding.ok && withBoundArguments({ issueIdOrKey: "PROJ-1", cloudId: "other" }, binding.bound))
      .toEqual({ issueIdOrKey: "PROJ-1", cloudId: "abc-123" });
  });

  it("binds nothing to a tool that doesn't take the argument", () => {
    const schema = { type: "object", properties: { query: { type: "string" } } };

    expect(bindToolArguments(schema, { cloudId: "abc-123" })).toEqual({ ok: true, schema, bound: {} });
  });

  it("refuses a binding that a composed or referenced part of the schema also uses", () => {
    const conditional = { ...jiraIssue, if: { required: ["cloudId"] }, then: { required: ["projectKey"] } };
    const referenced = { $ref: "#/$defs/Args", $defs: { Args: jiraIssue } };

    expect(bindToolArguments(conditional, { cloudId: "abc-123" }).ok).toBe(false);
    expect(bindToolArguments(referenced, { cloudId: "abc-123" }).ok).toBe(false);
    expect(bindToolArguments({ ...jiraIssue, anyOf: [{ required: ["issueIdOrKey"] }] }, { cloudId: "abc-123" }).ok).toBe(true);
  });

  it("binds a key that a composed part names only inside another argument or as a value", () => {
    const nested = { ...jiraIssue, anyOf: [{ properties: { filter: { properties: { cloudId: { type: "string" } } } } }] };
    const enumValue = { ...jiraIssue, oneOf: [{ properties: { field: { enum: ["cloudId"] } } }] };
    const dependent = { ...jiraIssue, dependentRequired: { issueIdOrKey: ["cloudId"] } };

    expect(bindToolArguments(nested, { cloudId: "abc-123" })).toMatchObject({ ok: true, bound: { cloudId: "abc-123" } });
    expect(bindToolArguments(enumValue, { cloudId: "abc-123" })).toMatchObject({ ok: true, bound: { cloudId: "abc-123" } });
    expect(bindToolArguments(dependent, { cloudId: "abc-123" }).ok).toBe(false);
  });
});
