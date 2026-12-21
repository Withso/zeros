import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import {
  createDeploymentManifest,
  handleMarketingRequest,
  isAppOnlyPath,
  MARKETING_CSP,
  MARKETING_SPA_PATHS,
  pagesHeaders,
  pagesRoutes,
} from "../../../edge/pages.mjs";
import * as webHosts from "../../../../web/lib/hosts";
import { resolveMarketingPath } from "../marketing-route";

function assets() {
  return {
    fetch: vi.fn(async (input: Request | string) =>
      new Response(`asset:${new URL(typeof input === "string" ? input : input.url).pathname}`),
    ),
  };
}

describe("marketing Pages edge routes", () => {
  it("lists exactly the client routes in the middleware and _redirects", () => {
    for (const path of MARKETING_SPA_PATHS) {
      expect(["home", "not-found"]).not.toContain(resolveMarketingPath(path));
    }
    expect(MARKETING_SPA_PATHS.map(resolveMarketingPath).sort()).toEqual(["changelog", "privacy", "terms"]);
    const redirects = readFileSync(new URL("../../../public/_redirects", import.meta.url), "utf8")
      .split("\n")
      .filter((line) => line.trim() && !line.startsWith("#"))
      .map((line) => line.split(/\s+/));
    expect(redirects).toEqual(MARKETING_SPA_PATHS.map((path) => [path, "/spa", "200"]));
  });

  it("serves client routes from the SPA shell regardless of case or trailing slash", async () => {
    const fetcher = assets();
    const response = await handleMarketingRequest(new Request("https://zeros.build/Changelog/"), { assets: fetcher });
    expect(await response.text()).toBe("asset:/spa");
    expect(response.headers.get("content-security-policy")).toBe(MARKETING_CSP);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  it("passes the homepage and unknown paths to static assets", async () => {
    const fetcher = assets();
    expect(await (await handleMarketingRequest(new Request("https://zeros.build/"), { assets: fetcher })).text()).toBe("asset:/");
    expect(await (await handleMarketingRequest(new Request("https://zeros.build/missing"), { assets: fetcher })).text()).toBe(
      "asset:/missing",
    );
  });

  it("redirects app-only paths to the app origin with their query", async () => {
    const fetcher = assets();
    const response = await handleMarketingRequest(new Request("https://zeros.build/invite?token=abc"), { assets: fetcher });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://app.zeros.build/invite?token=abc");
    expect(fetcher.fetch).not.toHaveBeenCalled();

    const custom = await handleMarketingRequest(new Request("https://zeros.build/auth/callback?code=1"), {
      assets: fetcher,
      appOrigin: "https://app-alpha.zeros.build/",
    });
    expect(custom.headers.get("location")).toBe("https://app-alpha.zeros.build/auth/callback?code=1");
  });

  it("keeps the app-path and CSP policy identical to zeros-web while it still serves marketing", () => {
    for (const path of ["/invite", "/workspace/x", "/acme/w/12", "/acme/w/0", "/api", "/api/v1", "/auth/x", "/github/connected", "/changelog", "/"]) {
      expect(isAppOnlyPath(path), path).toBe(webHosts.isAppOnlyPath(path));
    }
    expect(MARKETING_CSP).toBe(webHosts.MARKETING_CSP);
  });

  it("routes only pages through Functions and gives static files the same headers", () => {
    const routes = pagesRoutes();
    expect(routes.include).toEqual(["/*"]);
    expect(routes.exclude).toEqual(expect.arrayContaining(["/assets/*", "/robots.txt", "/zeros-deployment.json"]));
    const headers = pagesHeaders();
    expect(headers).toContain(`Content-Security-Policy: ${MARKETING_CSP}`);
    expect(headers).toMatch(/\/zeros-deployment\.json\n {2}Cache-Control: no-store/);
  });

  it("writes a marketing deployment manifest only for a full commit SHA", () => {
    expect(createDeploymentManifest("A".repeat(40))).toEqual({ version: 1, commitSha: "a".repeat(40), surface: "marketing" });
    expect(() => createDeploymentManifest("abc")).toThrow(TypeError);
  });
});
