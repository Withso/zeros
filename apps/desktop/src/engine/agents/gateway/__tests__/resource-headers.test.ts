import { describe, expect, it } from "vitest";
import { mcpResourceHeaders, mcpUrlHasSealedParams, resolveMcpUrl } from "../resource-headers";

describe("MCP resource credentials", () => {
  it("substitutes only this entry's configured variables, including empty values", () => {
    expect(mcpResourceHeaders({ env: { TOKEN: "${zeros.secret}", EMPTY: "" }, headers: { Authorization: "${zeros.secret}", "X-Empty": "${EMPTY}" } },
      { env: { TOKEN: "private" }, headers: { Authorization: "Bearer ${env:TOKEN}" } })).toEqual({ Authorization: "Bearer private", "X-Empty": "" });
  });
  it("never revives a cleared draft credential and rejects missing variables", () => {
    expect(() => mcpResourceHeaders({ headers: { Authorization: "${zeros.secret}" } }, { headers: { Authorization: "old" } }, { headers: { authorization: null } })).toThrow(/missing/);
    expect(() => mcpResourceHeaders({ headers: { Authorization: "${PATH}" } })).toThrow(/undefined/);
  });
  it("checks injection after substitution and preserves unrelated saved fields", () => {
    const saved = { env: { TOKEN: "bad\r\nInjected: true" }, headers: { "X-Account": "one" } };
    expect(() => mcpResourceHeaders({ env: { TOKEN: "${zeros.secret}" }, headers: { "X-Key": "${TOKEN}" } }, saved)).toThrow(/Invalid/);
    expect(saved.headers).toEqual({ "X-Account": "one" });
  });
  it("fills a marked URL query parameter from the saved entry and leaves every other URL alone", () => {
    const sealed = "https://h.example.test/mcp?api_key=${zeros.secret}&mode=a%20b";
    expect(mcpUrlHasSealedParams(sealed)).toBe(true);
    expect(mcpUrlHasSealedParams("https://h.example.test/mcp?api_key=plain")).toBe(false);
    expect(mcpUrlHasSealedParams("not a url")).toBe(false);
    expect(resolveMcpUrl(sealed, { query: { api_key: "fake value&1" } })).toBe("https://h.example.test/mcp?api_key=fake%20value%261&mode=a%20b");
    expect(resolveMcpUrl("https://h.example.test/mcp?x=1", {})).toBe("https://h.example.test/mcp?x=1");
    expect(() => resolveMcpUrl(sealed, {})).toThrow(/missing/);
  });
});
