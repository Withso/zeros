/** Unit tests for the actual host-routing implementation. Node 22+ strips the
 * erasable TypeScript syntax in hosts.ts, so no mirrored test implementation is
 * needed. Run from apps/web with `npm test`. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  APP_CSP,
  OPS_CSP,
  applyHostHeaders,
  appOrigin,
  classifyHost,
  marketingOrigin,
  robotsTxt,
} from "./hosts.ts";

describe("applyHostHeaders", () => {
  it("preserves a route-specific Content-Security-Policy", async () => {
    const strictCsp = "default-src 'none'; script-src 'nonce-desktop-auth'";
    const response = applyHostHeaders(
      new Response("desktop callback", {
        headers: { "content-security-policy": strictCsp },
      }),
      "app",
      "/auth/callback",
    );

    assert.equal(response.headers.get("content-security-policy"), strictCsp);
    assert.equal(await response.text(), "desktop callback");
  });

  it("adds the default app policy when a route does not provide one", () => {
    const response = applyHostHeaders(new Response("hub"), "app", "/");
    assert.equal(response.headers.get("content-security-policy"), APP_CSP);
  });

  it("uses a stricter external-asset-only policy for Ops", () => {
    const response = applyHostHeaders(new Response("ops"), "ops", "/");
    assert.equal(response.headers.get("content-security-policy"), OPS_CSP);
    assert.doesNotMatch(OPS_CSP, /unsafe-inline/);
  });

  it("replaces the generic static fallback with the Ops policy", () => {
    const response = applyHostHeaders(
      new Response("static asset", {
        headers: { "content-security-policy": APP_CSP },
      }),
      "ops",
      "/ops.js",
    );
    assert.equal(response.headers.get("content-security-policy"), OPS_CSP);
  });

  it("revalidates every security-sensitive hosted UI asset at runtime", () => {
    for (const [kind, pathname] of [
      ["app", "/account-deletion.js"],
      ["app", "/dashboard.js"],
      ["app", "/dashboard.css"],
      ["app", "/dashboard-tokens.css"],
      ["ops", "/ops.js"],
      ["ops", "/ops.css"],
    ]) {
      const response = applyHostHeaders(
        new Response("asset", {
          headers: { "cache-control": "public, max-age=14400" },
        }),
        kind,
        pathname,
      );
      assert.equal(response.headers.get("cache-control"), "no-cache", pathname);
    }
  });

  it("preserves the cache policy for unrelated static assets", () => {
    const response = applyHostHeaders(
      new Response("logo", {
        headers: { "cache-control": "public, max-age=14400" },
      }),
      "app",
      "/logo.svg",
    );
    assert.equal(
      response.headers.get("cache-control"),
      "public, max-age=14400",
    );
  });
});

describe("classifyHost", () => {
  const env = {};

  it("treats zeros.build / www / zeros.design as marketing", () => {
    assert.equal(classifyHost("zeros.build", env), "marketing");
    assert.equal(classifyHost("www.zeros.build", env), "marketing");
    assert.equal(classifyHost("zeros.design", env), "marketing");
  });

  it("treats app.zeros.build as app", () => {
    assert.equal(classifyHost("app.zeros.build", env), "app");
  });

  it("defaults unknown hosts (pages.dev, localhost) to app", () => {
    assert.equal(classifyHost("abc.pages.dev", env), "app");
    assert.equal(classifyHost("127.0.0.1", env), "app");
    assert.equal(classifyHost("localhost", env), "app");
  });

  it("pins every host to Ops in the isolated Ops Pages project", () => {
    const e = { ZEROS_SURFACE: "ops" };
    assert.equal(classifyHost("ops-alpha.zeros.build", e), "ops");
    assert.equal(classifyHost("preview.pages.dev", e), "ops");
  });

  it("honors a MARKETING_HOSTS override", () => {
    const e = { MARKETING_HOSTS: "marketing.example" };
    assert.equal(classifyHost("marketing.example", e), "marketing");
    assert.equal(classifyHost("zeros.build", e), "app"); // not in override list
  });
});

describe("robotsTxt", () => {
  it("keeps every zeros-web host out of search indexes", async () => {
    assert.equal(await robotsTxt().text(), "User-agent: *\nDisallow: /\n");
  });
});

describe("origins", () => {
  it("defaults and strips trailing slash", () => {
    assert.equal(appOrigin({}), "https://app.zeros.build");
    assert.equal(
      appOrigin({ APP_ORIGIN: "https://app.zeros.build/" }),
      "https://app.zeros.build",
    );
    assert.equal(marketingOrigin({}), "https://zeros.build");
  });
});

describe("marketing hosts on zeros-web", () => {
  it("are refused before any hub or auth handler runs", async () => {
    const { readFile } = await import("node:fs/promises");
    const middleware = await readFile(
      new URL("../functions/_middleware.ts", import.meta.url),
      "utf8",
    );
    const refusal = middleware.indexOf('if (kind === "marketing")');
    assert.ok(refusal > 0);
    assert.ok(refusal < middleware.indexOf("await next()"));
    assert.match(
      middleware.slice(refusal, middleware.indexOf("}", refusal)),
      /status: 404/,
    );
  });
});
