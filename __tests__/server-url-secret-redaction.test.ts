import { describe, expect, it } from "vitest";
import { resolveServerUrl } from "../utils.ts";

const environment = { HOST: "mcp.example.com", KEY: "SECRET" };

function captureError(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("Expected the call to throw");
}

describe("resolveServerUrl secret redaction", () => {
  it("omits the interpolated secret from the invalid URL error", () => {
    const error = captureError(() => resolveServerUrl({ url: "${HOST}/mcp?key=${KEY}" }, environment));

    expect(error.message).toContain("Invalid MCP server URL after environment interpolation");
    expect(error.message).not.toContain("SECRET");
    expect(error.message).not.toContain("mcp.example.com/mcp?key=SECRET");
    // The configured template stays visible for debugging.
    expect(error.message).toContain("${KEY}");
  });

  it("rejects URLs with credentials before fetch can quote them", () => {
    const error = captureError(() => resolveServerUrl({ url: "https://user:${KEY}@mcp.example.com/mcp" }, environment));

    expect(error.message).toMatch(/must not include a username or password/);
    expect(error.message).toMatch(/Authorization header/);
    expect(error.message).not.toContain("SECRET");
    expect(error.message).not.toContain("user:");
  });

  it("still resolves URLs without secrets in them", () => {
    expect(resolveServerUrl({ url: "https://${HOST}/mcp?key=${KEY}" }, environment))
      .toBe("https://mcp.example.com/mcp?key=SECRET");
  });
});
