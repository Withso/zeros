import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { loadConfig, type Config } from "./config.js";
import { createHmac } from "node:crypto";
import { developmentIdentity, localDevelopmentOwner, previewDevelopmentIdentity, previewLeaseAccepted, sameRouterAnswer } from "./development-environment.js";
import { workosTestAuth } from "./test-workos-env.js";

const database = new URL("postgresql://aws-eu-central-1-1.pg.psdb.cloud:5432/postgres?sslmode=verify-full");
database.username = "pscale_api_runtime.zdab12cd34"; database.password = "synthetic-test-password";
// The exact `api` service contract Zeros Internal deploys into a Railway slot.
const preview = {
  NODE_ENV: "production", HOST: "0.0.0.0", PORT: "8080",
  RAILWAY_PROJECT_ID: "eb9b82dc-f117-48f1-8806-e63e9d2984c6", RAILWAY_ENVIRONMENT_NAME: "zd-2",
  DATABASE_URL: database.toString(),
  DATABASE_MIGRATIONS_ON_BOOT: "false",
  ZEROS_DEV_ENVIRONMENT: "preview", ZEROS_PREVIEW_ID: "ab12cd34", ZEROS_PREVIEW_LEASE: "0123456789ab",
  ZEROS_PREVIEW_COMMIT: "a".repeat(40), ZEROS_PREVIEW_ROUTER_PROOF: "b".repeat(64),
  AUTH_PROVIDER: "workos", AUTH_ISSUER: "https://api.workos.com/user_management/client_devweb",
  AUTH_JWKS_URL: "https://api.workos.com/sso/jwks/client_devweb", AUTH_WEB_CLIENT_ID: "client_devweb",
  AUTH_DESKTOP_CLIENT_ID: "client_devdesktop", AUTH_AUDIENCE: "https://dev-api.zeros.build",
  APP_ORIGIN: "https://dev-app.zeros.build", INVITE_LINK_BASE: "https://dev-app.zeros.build/invite",
  ZEROS_PREVIEW_WORKOS_PROOF: "c".repeat(64),
};
const identity = { kind: "preview", id: "ab12cd34", slot: "zd-2", lease: "0123456789ab", commit: "a".repeat(40) };
const quiet = { error: () => {}, warn: () => {} };

describe("Zeros Dev preview identity", () => {
  it("boots a Railway slot on the exact contract as a development deployment", () => {
    expect(previewDevelopmentIdentity(preview)).toEqual(identity);
    const config = loadConfig({ ...preview }, quiet);
    expect(config.development).toEqual(identity);
    expect(config.deploymentChannel).toBe("development");
    expect(config.workos).toBeNull();
    expect(config.previewWorkOS).toEqual({ id: identity.id, proof: "c".repeat(64), appOrigin: preview.APP_ORIGIN });
    expect(localDevelopmentOwner(config.development)).toBeUndefined();
  });

  it("requires an API lease proof and accepts keyless migration configuration", () => {
    const migration = { ...preview, ZEROS_PREVIEW_WORKOS_PROOF: undefined };
    expect(() => loadConfig(migration, quiet)).toThrow(/ZEROS_PREVIEW_WORKOS_PROOF/);
    expect(loadConfig(migration, quiet, { migrationOnly: true }).workos).toBeNull();
    expect(() => loadConfig({ ...preview, WORKOS_API_KEY: "synthetic-legacy" }, quiet)).toThrow(/must not have a WorkOS API key/);
  });

  it("accepts a per-preview environment named for its own preview", () => {
    expect(previewDevelopmentIdentity({ ...preview, RAILWAY_ENVIRONMENT_NAME: "zd-ab12cd34" }))
      .toEqual({ ...identity, slot: "zd-ab12cd34" });
  });

  it.each([
    ["a release environment name", { RAILWAY_ENVIRONMENT_NAME: "alpha" }],
    ["a slot numbered from zero", { RAILWAY_ENVIRONMENT_NAME: "zd-0" }],
    ["another preview's environment", { RAILWAY_ENVIRONMENT_NAME: "zd-ef56gh78" }],
    ["no Railway project", { RAILWAY_PROJECT_ID: undefined }],
    ["a malformed preview id", { ZEROS_PREVIEW_ID: "AB12CD34" }],
    ["a malformed lease", { ZEROS_PREVIEW_LEASE: "0123456789abc" }],
    ["a short commit", { ZEROS_PREVIEW_COMMIT: "a".repeat(39) }],
    ["a loopback listener", { HOST: "127.0.0.1" }],
    ["migrations on boot", { DATABASE_MIGRATIONS_ON_BOOT: "true" }],
    ["a migration credential", { DATABASE_MIGRATION_URL: preview.DATABASE_URL }],
    ["a migration role", { DATABASE_MIGRATION_ROLE: "zeros_migrator" }],
    ["an Ops origin", { OPS_ORIGIN: "https://ops.zeros.build" }],
    ["the self-hosted opt-out", { ZEROS_SELF_HOSTED: "true" }],
    ["the Alpha audience", { AUTH_AUDIENCE: "https://api-alpha.zeros.build" }],
    ["the Alpha app origin", { APP_ORIGIN: "https://app-alpha.zeros.build", INVITE_LINK_BASE: "https://app-alpha.zeros.build/invite" }],
    ["another invite base", { INVITE_LINK_BASE: "https://dev-app.zeros.build/join" }],
    ["a non-PlanetScale database", { DATABASE_URL: preview.DATABASE_URL.replace("aws-eu-central-1-1.pg.psdb.cloud", "db.example.test") }],
    ["an unverified database TLS mode", { DATABASE_URL: preview.DATABASE_URL.replace("verify-full", "require") }],
    ["a database host override", { DATABASE_URL: `${preview.DATABASE_URL}&host=db.example.test` }],
    ["a separate listen database", { DATABASE_LISTEN_URL: preview.DATABASE_URL.replace("runtime", "listener") }],
  ])("refuses to boot with %s", (_name, change) => {
    const env: Record<string, string | undefined> = { ...preview, ...change };
    expect(() => developmentIdentity(env)).toThrow(/preview contract|DATABASE_URL/);
    expect(() => loadConfig(env, quiet)).toThrow();
  });
});

describe("Zeros Dev preview GitHub access for enrolled hosts", () => {
  it("uses the development account policy when the preview has an App backend", () => {
    const config = loadConfig({ ...preview, GITHUB_APP_ID: "1234", GITHUB_APP_CLIENT_ID: "Iv1.synthetic",
      GITHUB_APP_CLIENT_SECRET: "synthetic", GITHUB_APP_SLUG: "test", GITHUB_ACCOUNT_CONNECTION_ENABLED: "false",
      GITHUB_OAUTH_CALLBACK_URL: "https://api.example.test/v1/github/oauth/callback" }, quiet);
    expect(config.github?.accountConnection).toBe(true);
  });

  const proof = "d".repeat(64);
  const asked = { ...preview, REMOTE_MACHINES_ENABLED: "on", ZEROS_PREVIEW_GITHUB_PROOF: proof,
    GITHUB_APP_ID: "1234", GITHUB_APP_CLIENT_ID: "Iv1.synthetic" };

  it("is off unless Zeros Internal gives the preview its proof, and needs no App secret", () => {
    expect(loadConfig({ ...asked, ZEROS_PREVIEW_GITHUB_PROOF: undefined }, quiet).previewGithub).toBeUndefined();
    const config = loadConfig(asked, quiet);
    expect(config.previewGithub).toEqual({ id: identity.id, proof, appId: 1234, clientId: "Iv1.synthetic" });
    expect(config.github).toBeNull();
  });

  it.each([
    ["a malformed proof", { ZEROS_PREVIEW_GITHUB_PROOF: "D".repeat(64) }],
    ["no App id", { GITHUB_APP_ID: undefined }], ["no client id", { GITHUB_APP_CLIENT_ID: undefined }],
    ["the App's client secret", { GITHUB_APP_CLIENT_SECRET: "synthetic" }], ["the App's private key", { GITHUB_APP_PRIVATE_KEY: "synthetic" }],
  ])("refuses to boot with %s", (_name, change) => {
    let message = "";
    try { loadConfig({ ...asked, ...change }, quiet); } catch (error) { message = String(error); }
    expect(message).toContain("ZEROS_PREVIEW_GITHUB_PROOF requires");
    expect(message).not.toContain(proof);
  });
});

describe("Zeros Dev router proof", () => {
  const pool = { query: async () => ({ command: "SELECT", rowCount: 1, rows: [] }) } as unknown as pg.Pool;
  const emailConfig = { from: null, token: null, apiUrl: "", inviteLinkBase: "" };
  const proof = createHmac("sha256", "router-secret-fixture").update("zd-2.0123456789ab").digest("hex");
  const config = { databaseUrl: "postgres://unused", auth: workosTestAuth(), workos: null,
    inviteLinkBase: "https://dev-app.zeros.build/invite", port: 8080, isProduction: true, deploymentChannel: "development",
    github: null, feedback: null, cloudWorkspaces: null, development: identity, previewRouterProof: proof } as unknown as Config;

  it("answers a router challenge with HMAC(proof, challenge) and never publishes the proof", async () => {
    const app = createApp(config, pool, emailConfig as never);
    const challenge = "0123456789abcdef0123456789abcdef";
    const body = await (await app.request("/healthz", { headers: { "x-zeros-router-challenge": challenge } })).json();
    expect(body.routerProof).toBe(createHmac("sha256", Buffer.from(proof, "hex")).update(challenge).digest("hex"));
    expect(JSON.stringify(body)).not.toContain(proof);
    for (const bad of [undefined, "0123", "0123456789ABCDEF0123456789ABCDEF"]) {
      const plain = await (await app.request("/healthz", bad ? { headers: { "x-zeros-router-challenge": bad } } : {})).json();
      expect(plain).toEqual({ ok: true, development: identity });
    }
  });

  it("refuses to boot a preview without a router proof and loads it otherwise", () => {
    expect(() => previewDevelopmentIdentity({ ...preview, ZEROS_PREVIEW_ROUTER_PROOF: undefined })).toThrow(/preview contract/);
    expect(() => previewDevelopmentIdentity({ ...preview, ZEROS_PREVIEW_ROUTER_PROOF: "B".repeat(64) })).toThrow(/preview contract/);
    expect(loadConfig({ ...preview }, quiet).previewRouterProof).toBe("b".repeat(64));
    expect(sameRouterAnswer("ab", "ab")).toBe(true);
    expect(sameRouterAnswer("ab", "ac")).toBe(false);
  });
});

describe("Zeros Dev preview lease", () => {
  const pool = { query: async () => ({ command: "SELECT", rowCount: 1, rows: [] }) } as unknown as pg.Pool;
  const emailConfig = { from: null, token: null, apiUrl: "", inviteLinkBase: "" };
  const config = { databaseUrl: "postgres://unused", auth: workosTestAuth(), workos: null,
    inviteLinkBase: "https://dev-app.zeros.build/invite", port: 8080, isProduction: true, deploymentChannel: "development",
    github: null, feedback: null, cloudWorkspaces: null, development: identity } as unknown as Config;

  it("keeps liveness open and reports the lease it serves", async () => {
    const response = await createApp(config, pool, emailConfig as never).request("/healthz");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, development: identity });
  });

  it("refuses requests from an earlier lease of the slot or straight to the Railway domain", async () => {
    const app = createApp(config, pool, emailConfig as never);
    for (const headers of [{}, { "x-zeros-preview-lease": "ffffffffffff" }]) {
      const response = await app.request("/v1/me", { headers });
      expect(response.status).toBe(410);
      expect(await response.json()).toEqual({ error: "preview_lease_ended" });
    }
    expect((await app.request("/v1/me", { headers: { "x-zeros-preview-lease": identity.lease } })).status).not.toBe(410);
  });

  it("leaves every other deployment unfenced", () => {
    expect(previewLeaseAccepted(undefined, "/v1/me", null)).toBe(true);
    expect(previewLeaseAccepted({ owner: "a".repeat(24), runId: "fb87f8dd-6161-463b-981c-d039c675e0ca" }, "/v1/me", null)).toBe(true);
    expect(previewLeaseAccepted(identity as never, "/v2/cloud/realtime", identity.lease)).toBe(true);
    expect(previewLeaseAccepted(identity as never, "/v2/cloud/realtime", null)).toBe(false);
  });
});

describe("Zeros Dev preview desktop discovery", () => {
  const pool = { query: async () => { throw new Error("discovery must not read the database"); } } as unknown as pg.Pool;
  const emailConfig = { from: null, token: null, apiUrl: "", inviteLinkBase: "" };
  const lease = { "x-zeros-preview-lease": identity.lease };
  const discover = (config: Config, headers: Record<string, string> = lease) =>
    createApp(config, pool, emailConfig as never).request("/auth/desktop/dev-config", { headers });

  it("serves only the public preview contract, addressed through this preview's router base", async () => {
    const response = await discover(loadConfig({ ...preview }, quiet));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      version: 1,
      environment: "preview",
      env: {
        AUTH_PROVIDER: "workos",
        AUTH_DESKTOP_CLIENT_ID: "client_devdesktop",
        AUTH_ISSUER: "https://api.workos.com/user_management/client_devweb",
        AUTH_JWKS_URL: "https://api.workos.com/sso/jwks/client_devweb",
        AUTH_AUDIENCE: "https://dev-api.zeros.build",
        VITE_APP_BASE_URL: "https://dev-app.zeros.build",
        VITE_CONTROL_PLANE_URL: "https://dev-api.zeros.build/p/zd-2/0123456789ab",
      },
    });
  });

  it("names a per-preview environment's own slot", async () => {
    const response = await discover(loadConfig({ ...preview, RAILWAY_ENVIRONMENT_NAME: "zd-ab12cd34" }, quiet));
    expect((await response.json()).env.VITE_CONTROL_PLANE_URL).toBe("https://dev-api.zeros.build/p/zd-ab12cd34/0123456789ab");
  });

  it("stays behind the lease fence", async () => {
    expect((await discover(loadConfig({ ...preview }, quiet), {})).status).toBe(410);
  });

  it("starts public-client PKCE without constructing a confidential WorkOS provider", async () => {
    const app = createApp(loadConfig({ ...preview }, quiet), pool, emailConfig as never);
    const state = `zeros-dev.${"s".repeat(43)}`, challenge = "c".repeat(43);
    const response = await app.request(`/auth/desktop/start?state=${state}&code_challenge=${challenge}&fresh=1`, { headers: lease });
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location")!);
    expect(location.origin + location.pathname).toBe("https://api.workos.com/user_management/authorize");
    expect(Object.fromEntries(location.searchParams)).toEqual({
      provider: "authkit", client_id: "client_devdesktop", response_type: "code", state,
      redirect_uri: "https://dev-app.zeros.build/auth/desktop/callback",
      code_challenge: challenge, code_challenge_method: "S256", prompt: "login",
    });
  });

  it.each([
    ["a mismatched JWKS application", (c: Config) => { c.auth.jwksUrl = "https://api.workos.com/sso/jwks/client_other"; }],
    ["an issuer outside WorkOS", (c: Config) => { c.auth.issuer = "https://identity.example.test/user_management/client_devweb"; }],
    ["a malformed desktop client", (c: Config) => { c.auth.desktopClientId = "desktop"; }],
    ["the Alpha audience", (c: Config) => { c.auth.audience = "https://api-alpha.zeros.build"; }],
    ["the Alpha app origin", (c: Config) => { c.previewWorkOS!.appOrigin = "https://app-alpha.zeros.build"; }],
    ["no preview WorkOS configuration", (c: Config) => { delete c.previewWorkOS; }],
  ])("fails closed with %s", async (_name, change) => {
    const config = loadConfig({ ...preview }, quiet);
    change(config);
    const response = await discover(config);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "dev_auth_unavailable" });
  });

  it("omits a configured phone application from preview bearer authority and public discovery", async () => {
    const warn = vi.fn();
    const config = loadConfig({ ...preview, AUTH_IOS_CLIENT_ID: "client_phone" }, { ...quiet, warn });
    expect([config.auth.iosClientId, config.auth.iosScheme]).toEqual([undefined, undefined]);
    expect(warn).toHaveBeenCalledTimes(1);
    const response = await discover(config);
    expect(response.status).toBe(200);
    expect((await response.json()).env).not.toHaveProperty("AUTH_IOS_CLIENT_ID");
  });

  it("is absent from Local and hosted Dev stacks", async () => {
    const config = loadConfig({ ...preview }, quiet);
    config.development = { owner: "a".repeat(24), runId: "fb87f8dd-6161-463b-981c-d039c675e0ca" };
    expect((await discover(config)).status).toBe(404);
  });
});
