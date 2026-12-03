import { describe, expect, it } from "vitest";
import { joinBasePath } from "../base-url";

describe("joinBasePath", () => {
  it.each([
    ["https://api.example.test", "/v2/cloud/worker/hello"],
    ["https://api.example.test/", "/v2/cloud/worker/hello"],
    ["https://api.example.test?ignored=1#fragment", "/v2/cloud/worker/hello"],
    ["http://127.0.0.1:8080", "/v2/cloud/worker/prompts/pull?wait=1"],
    ["wss://rt.example.test", "/v2/cloud/workspaces/w/bridge"],
  ])("resolves %s exactly as a root-relative URL did", (base, path) => {
    expect(joinBasePath(base, path).href).toBe(new URL(path, base).href);
  });

  it("keeps a Zeros Dev preview's path prefix", () => {
    expect(joinBasePath("https://dev-api.example.test/p/zd-1/0123456789ab", "/v2/cloud/worker/hello").href)
      .toBe("https://dev-api.example.test/p/zd-1/0123456789ab/v2/cloud/worker/hello");
    expect(joinBasePath("https://dev-api.example.test/p/zd-1/0123456789ab//", "/a?b=1").href)
      .toBe("https://dev-api.example.test/p/zd-1/0123456789ab/a?b=1");
  });

  it("refuses a relative path and never leaves the base origin", () => {
    expect(() => joinBasePath("https://api.example.test", "v2")).toThrow();
    expect(() => joinBasePath("https://api.example.test", "//elsewhere.test/v2")).toThrow();
    expect(() => joinBasePath("https://api.example.test//elsewhere.test", "/v2")).toThrow();
  });
});
