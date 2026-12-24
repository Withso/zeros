import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { runInNewContext } from "node:vm";
import { beginWorkOSPhoneAuthorization, renderWorkOSPhoneCallback } from "./workos-desktop-authorization.mjs";

const app = "https://app-alpha.zeros.build";
const env = { ZEROS_DEPLOY_ENV: "alpha", CONTROL_PLANE_URL: "https://api-alpha.zeros.build" };
const challenge = "c".repeat(43);
const state = (scheme) => scheme + "." + "n".repeat(43);
const query = (scheme) => new URLSearchParams({ state: state(scheme), code_challenge: challenge });
const start = (platform, params, bindings, fetch) =>
  beginWorkOSPhoneAuthorization(platform, new Request(app + "/auth/" + platform + "?" + params), bindings, { fetch });
const finish = (platform, params, bindings) =>
  renderWorkOSPhoneCallback(platform, new Request(app + "/auth/" + platform + "/callback?" + params), bindings);
const schemes = { ios: { alpha: "zeros-ios-alpha", production: "zeros-ios" }, android: { alpha: "zeros-android-alpha", production: "zeros-android" } };

for (const [platform, channel, scheme] of Object.entries(schemes).flatMap(([platform, channels]) =>
  Object.entries(channels).map(([channel, scheme]) => [platform, channel, scheme]))) {
  test(platform + " " + channel + " starts through Railway with only the validated PKCE parameters and preserves its response", async () => {
    const bindings = { ...env, ZEROS_DEPLOY_ENV: channel };
    const params = query(scheme);
    params.set("fresh", "1");
    params.set("redirect_uri", "https://other.example.test");
    params.set("client_id", "client_web");
    for (const status of [303, 404, 503]) {
      let calls = 0;
      const result = await start(platform, params, bindings, async (input, init) => {
        calls++;
        const upstream = new URL(input);
        assert.equal(upstream.origin, env.CONTROL_PLANE_URL);
        assert.equal(upstream.pathname, "/auth/" + platform + "/start");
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

  if (platform === "android") test("android " + channel + " never passes a loaded callback on, and strips browser history", async () => {
    for (const name of ["code", "error"]) {
      const privateValue = randomUUID();
      const response = finish(platform, new URLSearchParams({ state: state(scheme), [name]: privateValue }), { ...env, ZEROS_DEPLOY_ENV: channel });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      const html = await response.text();
      for (const hidden of [privateValue, "n".repeat(43), scheme, "open-zeros"]) assert.equal(html.includes(hidden), false);
      const script = /<script nonce="([^"]+)">([\s\S]+?)<\/script>/.exec(html);
      assert.ok(response.headers.get("content-security-policy").includes("'nonce-" + script[1] + "'"));
      const pathname = "/auth/android/callback", location = { search: "?code=" + privateValue, pathname };
      let historyPath;
      runInNewContext(script[2], { window: { location }, history: { replaceState: (_a, _b, path) => { historyPath = path; } } });
      assert.equal(historyPath, pathname);
      assert.equal(location.href, undefined);
    }
  });
  else test(platform + " " + channel + " returns credentials only in the fixed app fragment and strips browser history", async () => {
    for (const success of [true, false]) {
      const privateValue = randomUUID() + "&?/#";
      const params = new URLSearchParams({ state: state(scheme), [success ? "code" : "error"]: privateValue,
        redirect_uri: "https://other.example.test", error_description: privateValue });
      const pathname = "/auth/" + platform + "/callback";
      const response = finish(platform, params, { ...env, ZEROS_DEPLOY_ENV: channel });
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

for (const platform of Object.keys(schemes)) test(platform + " rejects other schemes, deployments and ambiguous input before any upstream request or bounce", async () => {
  let calls = 0;
  const fetch = async () => { calls++; return new Response(null, { status: 303 }); };
  for (const bindings of [env, { ...env, ZEROS_DEPLOY_ENV: "production" }, { ...env, ZEROS_DEPLOY_ENV: "dev" },
    { ...env, ZEROS_DEPLOY_ENV: "" }, { ...env, ZEROS_SURFACE: "ops" }, { ...env, ZEROS_PREVIEW_LEASE: "abcdef123456" }]) {
    const valid = bindings.ZEROS_SURFACE === "ops" || bindings.ZEROS_PREVIEW_LEASE ? null : schemes[platform][bindings.ZEROS_DEPLOY_ENV];
    for (const scheme of ["zeros-ios", "zeros-ios-alpha", "zeros-android", "zeros-android-alpha", "zeros", "zeros-alpha", "zeros-dev", "https"]) {
      if (scheme === valid) continue;
      const params = query(scheme);
      assert.equal((await start(platform, params, bindings, fetch)).status, 400);
      params.set("code", randomUUID());
      assert.equal(finish(platform, params, bindings).status, 400);
    }
  }
  for (const extra of ["&state=x", "&code_challenge=x", "&fresh=0", "&fresh=1&fresh=1"]) {
    assert.equal((await start(platform, query(schemes[platform].alpha) + extra, env, fetch)).status, 400);
  }
  for (const tail of ["", "&state=x&code=a", "&code=a&code=b", "&error=a&error=b", "&code=a&error=b",
    "&code=&error=b", "&code=a&error=", "&code=" + "c".repeat(8193)]) {
    const params = new URLSearchParams({ state: state(schemes[platform].alpha) });
    assert.equal(finish(platform, params + tail, env).status, 400);
  }
  assert.equal(calls, 0);
});

test("an unreachable Railway returns an uncacheable service error", async () => {
  const response = await start("android", query("zeros-android-alpha"), env, async () => { throw new Error("offline"); });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
});
