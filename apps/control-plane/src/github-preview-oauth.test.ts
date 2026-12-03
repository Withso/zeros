import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import pg from "pg";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";
import { createApp, type CreateAppDependencies } from "./app.js";
import type { Config } from "./config.js";
import { PREVIEW_API_ORIGIN, PREVIEW_APP_ORIGIN } from "./development-environment.js";
import { workosTestAuth } from "./test-workos-env.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { AUTH_CLAIM_NAMESPACE } from "./auth-token-contract.js";
import { Hono } from "hono";
import { createGithubPublicRoutes } from "./github.js";
import { previewGithubRouter } from "./github-preview-oauth.js";
import { createCloudGithubConnectionRoutes } from "./cloud/github-connection-routes.js";
import type { CloudGithubConnections } from "./cloud/github-connections.js";

const lease = "0123456789ab";
const slot = "zd-2";
const proof = randomBytes(32);
const identity = { kind: "preview", slot, lease, id: "abcd1234", commit: "a".repeat(40) } as const;
const github = {
  appId: 1, clientId: "dev-fixture", clientSecret: "synthetic-fixture", appSlug: "zeros-test",
  webBaseUrl: "https://github.com", apiBaseUrl: "https://api.github.com",
  oauthCallbackUrl: PREVIEW_API_ORIGIN + "/v1/github/oauth/callback",
  completionPageUrl: PREVIEW_APP_ORIGIN + "/github/connected", variantKey: "github.com",
  desktopSchemes: ["zeros", "zeros-alpha", "zeros-dev"] as const, refreshBindingKeys: { 1: "synthetic-fixture" },
  refreshBindingKeysDedicated: true, currentRefreshBindingKeyVersion: 1,
};
const config = { development: identity, previewRouterProof: proof.toString("hex"), github,
  auth: workosTestAuth(PREVIEW_API_ORIGIN), deploymentChannel: "development" } as Config;
const makeApp = (settings = config, pool = {} as pg.Pool) =>
  createApp(settings, pool, { from: null, apiKey: null });

function seal(operation: string, fields: object, key = proof, aad = slot + "." + lease) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", createHmac("sha256", key)
    .update(`zeros-dev/github-oauth-${operation}/v1`).digest(), iv);
  cipher.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(fields)), cipher.final(), cipher.getAuthTag()]);
  return { version: 1, iv: iv.toString("base64url"), ciphertext: ciphertext.toString("base64url") };
}

function post(app: ReturnType<typeof makeApp>, operation: string, envelope: object, headers = {}) {
  return app.request("/v1/github/oauth/router-" + operation, { method: "POST",
    headers: { "content-type": "application/json", "x-zeros-preview-lease": lease, ...headers },
    body: JSON.stringify(envelope) });
}

describe("sealed Dev GitHub receivers", () => {
  const input = { scheme: "zeros-dev", nonce: "n".repeat(43), installFlow: false };
  const startFields = () => ({ input, authorization: "Bearer fixture", expiresAt: Date.now() + 29_000 });
  const callbackFields = () => ({ state: "s".repeat(43), code: "synthetic", expiresAt: Date.now() + 599_000 });

  it.each(["start", "callback"])("requires the current lease and authenticated %s envelope", async op => {
    const fields = op === "start" ? startFields() : callbackFields();
    const valid = seal(op, fields);
    const app = makeApp();
    expect((await post(app, op, valid, { "x-zeros-preview-lease": "000000000000" })).status).toBe(410);
    const tampered = Buffer.from(valid.ciphertext, "base64url");
    tampered[tampered.length - 1] ^= 1;
    for (const rejected of [
      { ...valid, version: "1" }, { ...valid, version: 2 }, { ...valid, ciphertext: tampered.toString("base64url") },
      { ...valid, iv: valid.iv + "=" }, { ...valid, ciphertext: valid.ciphertext + "=" }, { ...valid, extra: true },
      seal(op, fields, randomBytes(32)), seal(op, fields, proof, "zd-3." + lease),
      seal(op === "start" ? "callback" : "start", fields),
      seal(op, { ...fields, expiresAt: Date.now() - 1 }), seal(op, { ...fields, expiresAt: Date.now() + 900_000 }),
    ]) {
      const res = await post(app, op, rejected);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: { code: "github_router_invalid", message: "Invalid Dev GitHub request." } });
    }
  });

  it("requires one normalized outcome and ignores ambient authentication", async () => {
    const app = makeApp();
    for (const fields of [{ code: "c", error: "oauth_failed" }, {}, { error: "provider detail" }]) {
      const res = await post(app, "callback", seal("callback", {
        expiresAt: Date.now() + 1000, state: "s".repeat(43), ...fields,
      }));
      expect(res.status).toBe(400);
    }
    const res = await post(app, "start", seal("start", { input, expiresAt: Date.now() + 5000 }),
      { authorization: "Bearer outer", cookie: "session=outer" });
    expect(res.status).toBe(400);
  });

  it("routes only sealed cloud OAuth starts to the authenticated connection mutation", async () => {
    const fields = { ...startFields(), kind: "cloud", input: { action: "oauth",
      organizationId: "12345678-1234-4123-8123-123456789abc", expected: "b".repeat(64) } };
    expect((await post(makeApp(), "start", seal("start", fields))).status).toBe(401);
    expect((await post(makeApp(), "start", seal("start", { ...fields, input: { ...fields.input, action: "pat" } }))).status).toBe(400);

    const userId = "12345678-1234-4123-8123-123456789abd";
    const response = { generation: "c".repeat(64), url: "https://github.com/login/oauth/authorize" };
    const begin = vi.fn(async () => response);
    const app = new Hono();
    app.route("/", createGithubPublicRoutes({} as pg.Pool, github, {}, previewGithubRouter(config, app)));
    app.use("/v1/cloud-v2/*", async (c, next) => {
      if (c.req.header("authorization") !== fields.authorization || c.req.header("cookie")) return c.body(null, 401);
      c.set("user", { id: userId } as never);
      await next();
    });
    app.route("/", createCloudGithubConnectionRoutes({ begin } as unknown as CloudGithubConnections));
    const started = await post(app, "start", seal("start", fields), { authorization: "Bearer outer", cookie: "outer=unused" });
    expect(started.status).toBe(200);
    expect(await started.json()).toEqual(response);
    expect(begin).toHaveBeenCalledWith({ userId, organizationId: fields.input.organizationId }, fields.input.expected, false);
  });

  it("delivers a bound installation update to the cloud owner and rejects mixed callback namespaces", async () => {
    const finish = vi.fn(async () => "updated" as const);
    const app = new Hono();
    app.onError((_error, c) => c.body(null, 400));
    app.route("/", createGithubPublicRoutes({} as pg.Pool, github, { cloudCallback: finish }, previewGithubRouter(config, app)));
    const state = "zcg_" + "s".repeat(43);
    const fields = { kind: "cloud", state, expiresAt: Date.now() + 5000, setupAction: "update" };
    for (const invalid of [{ ...fields, kind: undefined }, { ...fields, state: "s".repeat(43) },
      { ...fields, code: "fixture" }, { ...fields, setupAction: "other" }]) {
      expect((await post(app, "callback", seal("callback", invalid))).status).toBe(400);
    }
    expect(finish).not.toHaveBeenCalled();
    const result = await post(app, "callback", seal("callback", fields));
    expect(result.status).toBe(204);
    expect(result.headers.get("X-Zeros-Github-Callback")).toBe("sealed-v1");
    expect(finish).toHaveBeenCalledWith(state, undefined, false, "update");
  });

  it("advertises neither receiver outside a configured Dev GitHub preview", async () => {
    for (const change of [{ development: undefined }, { development: { owner: "local", runId: "test" } },
      { previewRouterProof: undefined }, { github: null },
      { github: { ...github, completionPageUrl: "https://app.zeros.build/github/connected" } }]) {
      const app = makeApp({ ...config, ...change } as Config);
      for (const op of ["start", "callback"]) {
        const res = await post(app, op, seal(op, op === "start" ? startFields() : callbackFields()));
        expect(res.headers.has("X-Zeros-Github-Callback")).toBe(false);
        expect([401, 404, 503]).toContain(res.status);
      }
    }
  });

  it("mounts only the sealed Cloud start with the broker and no preview App credentials", async () => {
    const slot = "zd-abcd1234";
    const dependencies = { cloudV2: {
      routes: { store: {}, computers: {}, bridgeBaseUrl: "wss://api.example.test",
        githubConnections: { store: {}, authorizeRepositoryConfiguration: vi.fn() } },
      workers: {}, proxy: {},
    } } as unknown as CreateAppDependencies;
    const app = createApp({ ...config, development: { ...identity, slot }, github: null }, {} as pg.Pool,
      { from: null, apiKey: null }, dependencies);
    const fields = { kind: "cloud", ...startFields(), input: { action: "oauth", install: true,
      organizationId: "12345678-1234-4123-8123-123456789abc", expected: "b".repeat(64) } };
    const sealed = (operation: string, fields: object) => seal(operation, fields, proof, slot + "." + lease);
    const admitted = await post(app, "start", sealed("start", fields));
    expect(admitted.status).toBe(401);
    expect(admitted.headers.get("X-Zeros-Github-Callback")).toBe("sealed-v1");
    expect((await post(app, "start", sealed("start", startFields()))).status).toBe(400);
    expect((await post(app, "callback", sealed("callback", callbackFields()))).status).toBe(503);
  });

  it("authenticates the original start bearer through ordinary OAuth auth", async () => {
    const response = await post(makeApp(), "start", seal("start", {
      authorization: "Bearer invalid", input: {}, expiresAt: Date.now() + 30_000,
    }));
    expect(response.headers.get("X-Zeros-Github-Callback")).toBe("sealed-v1");
    expect(response.status).toBe(401);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("accepts a full start window when the router clock leads the receiver by two seconds", async () => {
    const receiverTime = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(receiverTime);
    try {
      const response = await post(makeApp(), "start", seal("start", { ...startFields(), expiresAt: receiverTime + 32_000 }));
      expect(response.status).toBe(401);
      expect(response.headers.get("X-Zeros-Github-Callback")).toBe("sealed-v1");
    } finally { clock.mockRestore(); }
  });

  it.skipIf(!process.env.TEST_DATABASE_URL)("verifies a desktop JWT, exchanges with PKCE and consumes a racing callback once", async () => {
    const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    const jwt = await new SignJWT({
      sid: "session_preview", client_id: config.auth.desktopClientId,
      [AUTH_CLAIM_NAMESPACE + "email"]: "preview@example.test", [AUTH_CLAIM_NAMESPACE + "email_verified"]: true,
    }).setProtectedHeader({ alg: "RS256", kid: "fixture" }).setIssuedAt().setExpirationTime("5m")
      .setIssuer(config.auth.issuer).setAudience(config.auth.audience).setJti("token_preview").setSubject("user_preview").sign(privateKey);
    let exchanges = 0;
    const remote = async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === config.auth.jwksUrl) return Response.json({ keys: [{ ...jwk, kid: "fixture" }] });
      if (target === github.webBaseUrl + "/login/oauth/access_token") {
        const params = new URLSearchParams(String(init?.body));
        if (!params.get("code_verifier") || params.get("redirect_uri") !== github.oauthCallbackUrl) throw new Error("Missing PKCE or callback");
        exchanges++;
        return Response.json({ access_token: "synthetic-access", refresh_token: "synthetic-refresh",
          expires_in: 28_800, refresh_token_expires_in: 15_897_600, token_type: "bearer" });
      }
      if (target === github.apiBaseUrl + "/user") return Response.json({ id: 123, login: "fixture" });
      if (target.startsWith(github.apiBaseUrl + "/user/installations?")) return Response.json({ total_count: 0, installations: [] });
      throw new Error("Unexpected fixture request");
    };
    vi.stubGlobal("fetch", remote);
    try {
      await resetMigratedTestDatabase(pool);
      const app = makeApp(config, pool);
      const started = await post(app, "start", seal("start", { ...startFields(), authorization: "Bearer " + jwt }),
        { authorization: "Bearer outer-is-ignored" });
      expect(started.status).toBe(200);
      expect(started.headers.get("X-Zeros-Github-Callback")).toBe("sealed-v1");
      const result = await started.json();
      expect(result.flowKind).toBe("oauth");
      expect(new URL(result.authorizeUrl).searchParams.get("redirect_uri")).toBe(github.oauthCallbackUrl);
      const sealed = seal("callback", { ...callbackFields(), state: result.state });
      // Pin the pending row until both callback transactions are waiting in
      // DELETE. A scheduler that runs one request to completion cannot pass.
      const lock = await pool.connect();
      let deliveries: Promise<Response[]>;
      try {
        await lock.query("BEGIN");
        await lock.query("SELECT state_hash FROM github_oauth_states WHERE client_nonce = $1 FOR UPDATE", [input.nonce]);
        deliveries = Promise.all([post(app, "callback", sealed), post(app, "callback", sealed)]);
        await expect.poll(async () => {
          const waiting = await pool.query(`SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND ltrim(query) LIKE 'DELETE FROM github_oauth_states%'`);
          return waiting.rows[0].count;
        }).toBe(2);
      } finally {
        await lock.query("ROLLBACK");
        lock.release();
      }
      const raced = await deliveries;
      expect(raced.map(res => res.status).sort()).toEqual([302, 422]);
      expect(raced.find(res => res.status === 302)?.headers.get("location")).toBe(
        github.completionPageUrl + "#scheme=zeros-dev&nonce=" + input.nonce);
      expect(exchanges).toBe(1);
      expect((await pool.query("SELECT github_login FROM github_authorizations")).rows).toEqual([{ github_login: "fixture" }]);
    } finally {
      vi.unstubAllGlobals();
      await pool.end();
    }
  });
});
