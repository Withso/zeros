import { describe, expect, it } from "vitest";
import { joinBasePath, trimmedBase } from "./base-url.js";

describe("joinBasePath", () => {
  it.each([
    ["https://api.example.test", "/mcp/oauth/callback"],
    ["https://api.example.test/", "/.well-known/mcp-client.json"],
    ["https://api.example.test?ignored=1#fragment", "/mcp/oauth/callback"],
    ["http://127.0.0.1:8080", "/v2/cloud/worker/hello?wait=1"],
  ])("resolves %s exactly as a root-relative URL did", (base, path) => {
    expect(joinBasePath(base, path).href).toBe(new URL(path, base).href);
  });

  it("keeps a Zeros Dev preview's path prefix", () => {
    expect(joinBasePath("https://dev-api.example.test/p/zd-1/0123456789ab", "/mcp/oauth/callback").href)
      .toBe("https://dev-api.example.test/p/zd-1/0123456789ab/mcp/oauth/callback");
    expect(joinBasePath("https://dev-api.example.test/p/zd-1/0123456789ab/", "/a?b=1").href)
      .toBe("https://dev-api.example.test/p/zd-1/0123456789ab/a?b=1");
  });

  it("refuses a relative path and never leaves the base origin", () => {
    expect(() => joinBasePath("https://api.example.test", "mcp")).toThrow();
    expect(() => joinBasePath("https://api.example.test", "//elsewhere.test/mcp")).toThrow();
    expect(() => joinBasePath("https://api.example.test//elsewhere.test", "/mcp")).toThrow();
  });
});

describe("trimmedBase", () => {
  it("is the bare origin for an origin and drops one or more trailing slashes from a path", () => {
    expect(trimmedBase(new URL("https://api.example.test/"))).toBe("https://api.example.test");
    expect(trimmedBase(new URL("wss://rt.example.test"))).toBe("wss://rt.example.test");
    expect(trimmedBase(new URL("https://dev-api.example.test/p/zd-1/0123456789ab/"))).toBe("https://dev-api.example.test/p/zd-1/0123456789ab");
  });
});
