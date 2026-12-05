import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { runInNewContext } from "node:vm";
import { beginWorkOSIosAuthorization, renderWorkOSIosCallback } from "./workos-desktop-authorization.mjs";

const app = "https://app-alpha.zeros.build";
const env = { ZEROS_DEPLOY_ENV: "alpha", CONTROL_PLANE_URL: "https://api-alpha.zeros.build" };
const challenge = "c".repeat(43);
const state = (scheme) => scheme + "." + "n".repeat(43);
const query = (scheme) => new URLSearchParams({ state: state(scheme), code_challenge: challenge });
const start = (params, bindings, fetch) =>
  beginWorkOSIosAuthorization(new Request(app + "/auth/ios?" + params), bindings, { fetch });

for (const [channel, scheme] of [["alpha", "zeros-ios-alpha"], ["production", "zeros-ios"]]) {
  test(channel + " starts through Railway with only the validated PKCE parameters and preserves its response", async () => {
    const bindings = { ...env, ZEROS_DEPLOY_ENV: channel };
    const params = query(scheme);
    params.set("fresh", "1");
    params.set("redirect_uri", "https://other.example.test");
    params.set("client_id", "client_web");
    for (const status of [303, 404, 503]) {
      let calls = 0;
      const result = await start(params, bindings, async (input, init) => {
        calls++;
        const upstream = new URL(input);
        assert.equal(upstream.origin, env.CONTROL_PLANE_URL);
        assert.equal(upstream.pathname, "/auth/ios/start");
        assert.equal(upstream.searchParams.toString() === query(scheme).toString() + "&fresh=1", true);
        assert.equal(init.redirect, "manual");
        return new Response(null, { status });
      });
      assert.equal(calls, 1);
      assert.equal(result.status, status);
      assert.equal(result.headers.get("cache-control"), "no-store");
      assert.equal(result.headers.get("referrer-policy"), "no-referrer");
    }
  });

  test(channel + " returns credentials only in the fixed app fragment and strips browser history", async () => {
    for (const success of [true, false]) {
      const privateValue = randomUUID() + "&?/#";
      const params = new URLSearchParams({ state: state(scheme), [success ? "code" : "error"]: privateValue,
        redirect_uri: "https://other.example.test", error_description: privateValue });
      const pathname = "/auth/ios/callback";
      const response = renderWorkOSIosCallback(new Request(app + pathname + "?" + params), { ...env, ZEROS_DEPLOY_ENV: channel });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      const html = await response.text();
      assert.equal(html.includes(privateValue), false);
      const script = /<script nonce="([^"]+)">([\s\S]+?)<\/script>/.exec(html);
      assert.ok(script);
      assert.ok(response.headers.get("content-security-policy").includes("'nonce-" + script[1] + "'"));
      const button = {}, location = { search: "?" + params, pathname };
      let historyPath;
      runInNewContext(script[2], { window: { location }, URLSearchParams, document: { getElementById: () => button },
        history: { replaceState: (_a, _b, path) => { historyPath = path; } } });
      assert.equal(historyPath, pathname);
      const target = new URL(button.href);
      assert.equal(target.protocol + "//" + target.host + target.pathname, scheme + "://auth/callback");
      assert.equal(target.search, "");
      const fragment = new URLSearchParams(target.hash.slice(1));
      assert.equal(fragment.get("state") === state(scheme), true);
      assert.equal(fragment.get(success ? "code" : "error") === (success ? privateValue : "provider_error"), true);
      assert.equal(success ? location.href === button.href : !location.href, true);
    }
  });
}

test("iOS rejects other schemes, deployments and ambiguous input before any upstream request or bounce", async () => {
  let calls = 0;
  const fetch = async () => { calls++; return new Response(null, { status: 303 }); };
  for (const bindings of [env, { ...env, ZEROS_DEPLOY_ENV: "production" }, { ...env, ZEROS_DEPLOY_ENV: "dev" },
    { ...env, ZEROS_DEPLOY_ENV: "" }, { ...env, ZEROS_SURFACE: "ops" }, { ...env, ZEROS_PREVIEW_LEASE: "abcdef123456" }]) {
    const valid = bindings.ZEROS_SURFACE === "ops" || bindings.ZEROS_PREVIEW_LEASE ? null : { alpha: "zeros-ios-alpha", production: "zeros-ios" }[bindings.ZEROS_DEPLOY_ENV];
    for (const scheme of ["zeros-ios", "zeros-ios-alpha", "zeros", "zeros-alpha", "zeros-dev", "https"]) {
      if (scheme === valid) continue;
      const params = query(scheme);
      assert.equal((await start(params, bindings, fetch)).status, 400);
      params.set("code", randomUUID());
      assert.equal(renderWorkOSIosCallback(new Request(app + "/auth/ios/callback?" + params), bindings).status, 400);
    }
  }
  for (const extra of ["&state=x", "&code_challenge=x", "&fresh=0", "&fresh=1&fresh=1"]) {
    assert.equal((await start(query("zeros-ios-alpha") + extra, env, fetch)).status, 400);
  }
  for (const tail of ["", "&state=x&code=a", "&code=a&code=b", "&error=a&error=b", "&code=a&error=b",
    "&code=&error=b", "&code=a&error=", "&code=" + "c".repeat(8193)]) {
    const params = new URLSearchParams({ state: state("zeros-ios-alpha") });
    assert.equal(renderWorkOSIosCallback(new Request(app + "/auth/ios/callback?" + params + tail), env).status, 400);
  }
  assert.equal(calls, 0);
});

test("an unreachable Railway returns an uncacheable service error", async () => {
  const response = await start(query("zeros-ios-alpha"), env, async () => { throw new Error("offline"); });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
});
