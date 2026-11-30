import assert from "node:assert/strict";
import test from "node:test";
import {
  PREVIEW_LEASE_HEADER,
  previewHealthResponse,
  previewLease,
  publicOrigin,
  withPreviewLease,
} from "./preview-environment.mjs";
import { fetchWorkOSRailway } from "./workos-railway.mjs";
import { validMutationOrigin } from "./control-plane-policy.mjs";

const LEASE = "0123456789ab";
const RAILWAY_WEB = "https://zeros-dev-zd-1-web.up.railway.app";
const PREVIEW = {
  CONTROL_PLANE_URL: "https://zeros-dev-zd-1.up.railway.app",
  ZEROS_PREVIEW_LEASE: LEASE,
  APP_ORIGIN: "https://dev-app.zeros.build",
  AUTH_PROVIDER: "workos",
};
const NOT_A_LEASE = [undefined, "", "0123456789AB", "0123456789abc", "0123456789a", ` ${LEASE}`, "0123456789ag"];

test("only an exact 12-hex lease marks a preview container", () => {
  assert.equal(previewLease(PREVIEW), LEASE);
  for (const value of NOT_A_LEASE) {
    assert.equal(previewLease({ ZEROS_PREVIEW_LEASE: value }), null, String(value));
  }
  assert.equal(previewLease({}), null);
});

test("the lease header is added to every header shape without dropping others", () => {
  const fromObject = withPreviewLease(PREVIEW, { accept: "application/json" });
  assert.equal(fromObject.get(PREVIEW_LEASE_HEADER), LEASE);
  assert.equal(fromObject.get("accept"), "application/json");
  const fromHeaders = withPreviewLease(PREVIEW, new Headers({ cookie: "a=b" }));
  assert.equal(fromHeaders.get("x-zeros-preview-lease"), LEASE);
  assert.equal(fromHeaders.get("cookie"), "a=b");
  assert.equal(withPreviewLease(PREVIEW, undefined).get(PREVIEW_LEASE_HEADER), LEASE);
});

test("outside a preview the caller's headers are returned untouched", () => {
  const original = { accept: "application/json" };
  for (const value of NOT_A_LEASE) {
    assert.equal(withPreviewLease({ ZEROS_PREVIEW_LEASE: value }, original), original);
  }
  assert.equal(withPreviewLease({}, undefined), undefined);
});

test("Railway WorkOS calls carry the preview lease to the control plane", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(null, { status: 204 });
  };
  await fetchWorkOSRailway(
    PREVIEW,
    "/auth/browser/session",
    { method: "GET", headers: { cookie: "__Host-zeros_session=x" } },
    fetchImpl,
  );
  await fetchWorkOSRailway(
    PREVIEW,
    "/auth/desktop/start?state=s",
    { method: "GET" },
    fetchImpl,
  );
  await fetchWorkOSRailway(
    PREVIEW,
    "/auth/browser/refresh",
    { method: "POST", headers: new Headers({ "x-zeros-session-revision": "3" }) },
    fetchImpl,
  );
  assert.equal(calls[0].url, "https://zeros-dev-zd-1.up.railway.app/auth/browser/session");
  for (const { init } of calls) {
    assert.equal(new Headers(init.headers).get(PREVIEW_LEASE_HEADER), LEASE);
    assert.equal(init.redirect, "manual");
  }
  assert.equal(new Headers(calls[0].init.headers).get("cookie"), "__Host-zeros_session=x");
  assert.equal(new Headers(calls[2].init.headers).get("x-zeros-session-revision"), "3");
});

test("Alpha, Production and local WorkOS calls send exactly the caller's init", async () => {
  for (const env of [
    { CONTROL_PLANE_URL: "https://api-alpha.zeros.build" },
    { CONTROL_PLANE_URL: "https://api.zeros.build", ZEROS_PREVIEW_LEASE: "" },
    { CONTROL_PLANE_URL: "http://127.0.0.1:8787", ZEROS_PREVIEW_LEASE: "not-a-lease" },
  ]) {
    const headers = { cookie: "a=b" };
    let seen;
    await fetchWorkOSRailway(env, "/auth/logout", { method: "GET", headers }, async (_url, init) => {
      seen = init;
      return new Response(null, { status: 204 });
    });
    assert.deepEqual(seen, { method: "GET", headers, redirect: "manual" });
    assert.equal(seen.headers, headers);
  }
  let bare;
  await fetchWorkOSRailway({}, "/auth/logout", undefined, async (_url, init) => {
    bare = init;
    return new Response(null, { status: 204 });
  });
  assert.deepEqual(bare, { redirect: "manual" });
});

test("a preview's public origin is the router's app origin, never the Railway host", () => {
  const request = new Request(`${RAILWAY_WEB}/auth/start?return=x`);
  assert.equal(publicOrigin(request, PREVIEW), "https://dev-app.zeros.build");
  assert.equal(
    publicOrigin(request, { ...PREVIEW, APP_ORIGIN: "https://dev-app.zeros.build/" }),
    "https://dev-app.zeros.build",
  );
  for (const value of NOT_A_LEASE) {
    assert.equal(
      publicOrigin(request, { ...PREVIEW, ZEROS_PREVIEW_LEASE: value }),
      RAILWAY_WEB,
    );
  }
  assert.equal(
    publicOrigin(new Request("http://127.0.0.1:8788/"), {}),
    "http://127.0.0.1:8788",
  );
});

function mutation(url, origin) {
  return new Request(url, {
    method: "POST",
    headers: {
      origin,
      "content-type": "application/json",
      "x-zeros-request": "dashboard",
    },
    body: "{}",
  });
}

test("preview mutations are checked against the browser's origin behind the router", () => {
  const url = `${RAILWAY_WEB}/api/v1/organizations`;
  assert.equal(validMutationOrigin(mutation(url, "https://dev-app.zeros.build"), PREVIEW), true);
  assert.equal(validMutationOrigin(mutation(url, RAILWAY_WEB), PREVIEW), false);
  assert.equal(validMutationOrigin(mutation(url, "https://app.zeros.build"), PREVIEW), false);
});

test("without a preview lease mutations still match the request's own origin", () => {
  const url = "https://app-alpha.zeros.build/api/v1/organizations";
  const alpha = { APP_ORIGIN: "https://app-alpha.zeros.build", CONTROL_PLANE_URL: "https://api-alpha.zeros.build" };
  assert.equal(validMutationOrigin(mutation(url, "https://app-alpha.zeros.build"), alpha), true);
  assert.equal(validMutationOrigin(mutation(url, "https://app-alpha.zeros.build")), true);
  // APP_ORIGIN alone never replaces the request origin outside a preview.
  assert.equal(
    validMutationOrigin(mutation(`${RAILWAY_WEB}/api/v1/organizations`, "https://dev-app.zeros.build"), {
      ...PREVIEW,
      ZEROS_PREVIEW_LEASE: undefined,
    }),
    false,
  );
});

test("/healthz answers only in a preview container and only for GET", async () => {
  const response = previewHealthResponse(new Request(`${RAILWAY_WEB}/healthz`), PREVIEW);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^application\/json/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(await response.text(), '{"ok":true}');
  assert.equal(previewHealthResponse(new Request(`${RAILWAY_WEB}/healthz`), {}), null);
  assert.equal(
    previewHealthResponse(new Request(`${RAILWAY_WEB}/healthz`), { ZEROS_PREVIEW_LEASE: "x" }),
    null,
  );
  assert.equal(
    previewHealthResponse(new Request(`${RAILWAY_WEB}/healthz`, { method: "POST" }), PREVIEW),
    null,
  );
  assert.equal(previewHealthResponse(new Request(`${RAILWAY_WEB}/healthz/`), PREVIEW), null);
  assert.equal(previewHealthResponse(new Request(`${RAILWAY_WEB}/`), PREVIEW), null);
});
