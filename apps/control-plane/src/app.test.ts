import { hostedTestEnv } from "./test-hosted-env.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import {Context} from "hono";
import { SpanKind } from "@opentelemetry/api";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import {HttpError} from "./authz.js";
import { DatabaseAcquireTimeoutError } from "./db.js";

import * as auth from "./auth.js";
import { createApp, type CreateAppDependencies } from "./app.js";
import { loadConfig, type Config, type GithubBackendConfig } from "./config.js";
import { configureControlPlaneTracing, shutdownControlPlaneTracing } from "./tracing.js";
import { workosTestAuth, workosTestEnv } from "./test-workos-env.js";
import { AgentLoginRequired } from "./cloud/execution/errors.js";

// These assert POSITION in the middleware chain, which no per-router test can
// see. `github.test.ts` proved `createGithubUnconfiguredRoutes()` answers 503
// — and it does, in isolation. Mounted after `createAuthMiddleware`, the same
// router was unreachable without a bearer token, so the real service answered
// `401 Missing bearer token` instead. Two callers are hurt by that: GitHub's
// browser callback, which never carries a token at all, and any desktop whose
// session lapsed, which then cannot tell "GitHub App sign-in is off on
// this control plane" from "sign in again".

// createApp only stores the pool; the routes exercised here reject before any
// query. A stub keeps the suite runnable without TEST_DATABASE_URL.
const pool = {
  query: () => {
    throw new Error("no route under test may reach the database");
  },
} as unknown as pg.Pool;

const emailConfig = { from: null, token: null, apiUrl: "", inviteLinkBase: "" };

it("answers a paired machine's key before any sign-in, and its pass only for its own routes", async () => {
  const machineId = "11111111-1111-4111-8111-111111111111", issue = vi.fn(async () => ({ pass: "given" }));
  const user = vi.fn(async () => ({ id: "22222222-2222-4222-8222-222222222222", authentication: { machinePass: { machineId } } }));
  const cloudV2 = { routes: { store: {}, computers: {}, bridgeBaseUrl: "wss://api.example.test", machinePasses: { issue, user } },
    workers: { store: {} }, proxy: { store: {}, logins: vi.fn() } };
  const app = createApp(config(null), pool, emailConfig as never, { cloudV2 } as unknown as CreateAppDependencies);
  const asked = await app.request("/v1/cloud-v2/machines/pass", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "pass",
    machineId, sessionId: "session", at: "2026-12-20T10:00:00.000Z", signature: "A".repeat(86) }) });
  expect([asked.status, await asked.json()]).toEqual([200, { pass: "given" }]);
  const headers = { authorization: `Bearer zmp_${"A".repeat(43)}` };
  expect((await app.request("/v1/me", { headers })).status).toBe(403);
  const off = createApp(config(null), pool, emailConfig as never);
  expect((await off.request("/v1/cloud-v2/machines/pass", { method: "POST", body: "{}" })).status).toBe(401);
  expect((await off.request("/v1/me", { headers })).status).toBe(401);
});

it("has no way into a shared Drive without its signing key", async () => {
  const drive = { key: Buffer.alloc(32, 1), origin: "https://drive.example.test" };
  for (const configured of [false, true]) {
    const app = createApp({ ...config(null), ...(configured ? { drive } : {}) }, pool, emailConfig as never);
    const paths = app.routes.filter((route) => route.method === "POST" && /drive/.test(route.path)).map((route) => route.path);
    expect([...new Set(paths)].sort()).toEqual(configured ? ["/drive/usage", "/v1/drive/ticket"] : []);
    expect((await app.request("/drive/usage", { method: "POST", body: "{}" })).status).toBe(configured ? 403 : 404);
  }
});

it("requires a bearer before listing or revoking account sessions", async () => {
  const app = createApp(config(null), pool, emailConfig as never);
  for (const [method, path] of [
    ["GET", "/v1/auth/sessions"], ["POST", "/v1/auth/sessions/revoke-others"], ["DELETE", "/v1/auth/sessions/example"],
  ] as const) {
    const response = await app.request(path, { method });
    expect(response.status).toBe(401);
    expect((await response.json()).error.code).toBe("unauthorized");
  }
});

it("allows the ownership negotiation header in the desktop preflight", async () => {
  const app = createApp(config(null), pool, emailConfig as never);
  const response = await app.request("/v1/cloud-v2/workspaces/fixture/reassign", {
    method: "OPTIONS", headers: { origin: "https://app.example.test", "access-control-request-method": "POST",
      "access-control-request-headers": "authorization,content-type,x-zeros-team-sharing,x-zeros-team-ownership" },
  });
  expect(response.status).toBe(204);
  expect(response.headers.get("access-control-allow-headers")?.toLowerCase().split(",")).toContain("x-zeros-team-ownership");
});





it.each(["x-zeros-client-features", "x-zeros-client-instance"])("allows rollover %s through the desktop preflight", async header => {
  const app = createApp(config(null), pool, emailConfig as never);
  const response = await app.request("/v1/cloud-v2/workspaces/fixture/connect", {
    method: "OPTIONS", headers: { origin: "https://app.example.test", "access-control-request-method": "POST",
      "access-control-request-headers": `authorization,content-type,${header}` },
  });
  expect(response.status).toBe(204);
  expect(response.headers.get("access-control-allow-headers")?.toLowerCase().split(",")).toContain(header);
  expect(response.headers.get("access-control-allow-credentials")).toBeNull();
});

it("requires app authentication before a paid chat title request", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  try {
    const app = createApp({ ...config(null), chatTitleApiKey: "synthetic-title-key" }, pool, emailConfig as never);
    const response = await app.request("/v1/chat-titles", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chatId: "chat", messageId: "message", prompt: "Fix login redirect" }),
    });
    expect(response.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally { fetchSpy.mockRestore(); }
});

const githubConfig: GithubBackendConfig = {
  appId: 123456,
  clientId: "Iv1.test-client",
  clientSecret: "test-client-secret",
  refreshBindingKeys: { 1: "test-binding-secret" },
  currentRefreshBindingKeyVersion: 1,
  refreshBindingKeysDedicated: true,
  appSlug: "zeros-test",
  oauthCallbackUrl: "https://api.example.test/v1/github/oauth/callback",
  completionPageUrl: "https://app.example.test/github/connected",
  webBaseUrl: "https://github.example.test",
  apiBaseUrl: "https://api.github.example.test",
  variantKey: "github.com",
  desktopSchemes: ["zeros", "zeros-alpha", "zeros-dev"],
};

function config(github: GithubBackendConfig | null): Config {
  return {
    databaseUrl: "postgres://unused",
    auth: workosTestAuth(),
    workos: null,
    inviteLinkBase: "https://app.example.test/invite",
    port: 8080,
    isProduction: true,
    deploymentChannel: "production",
    github,
    feedback: null,
    cloudWorkspaces: null,
  };
}

it.each(["worker", "realtime"] as const)("exposes only liveness and release readiness on a %s process", async processRole => {
  const query = vi.fn(async () => ({ rows: [] }));
  const app = createApp({ ...config(null), processRole }, { query } as unknown as pg.Pool, emailConfig as never);
  expect((await app.request("/healthz")).status).toBe(200);
  for (const path of ["/v1/me", "/v1/cloud-workspaces", "/v1/auth/events", "/auth/login", "/internal/v1/runtime-bases"]) {
    expect((await app.request(path)).status).toBe(404);
  }
  expect(query).toHaveBeenCalledExactlyOnceWith("SELECT 1");
});

it("opts the assembled app into scalar query-cost observation without exposing raw request data", async () => {
  const observer = vi.fn();
  const healthPool = { query: async () => ({ command: "SELECT", rowCount: 1, rows: [] }) } as unknown as pg.Pool;
  const app = createApp({ ...config(null), slowRequestLogMs: 60_000 }, healthPool, emailConfig as never,
    { requestCostObserver: observer });
  const response = await app.request("/healthz?token=private-request-sentinel");
  expect(response.status).toBe(200);
  expect(observer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ version: 1, scope: "application-query-port",
    method: "GET", route: "/healthz", status: 200, queriesStarted: 1, queriesCompleted: 1,
    sqlStatements: 1, sqlWriteStatements: 0, complete: true }));
  expect(JSON.stringify(observer.mock.calls)).not.toContain("private-request-sentinel");
  expect(app.requestCostObserverStatus?.()).toEqual({ enabled: true, pending: 0, dropped: 0, errors: 0 });
});

it("keeps an opted-in assembled-app observer failure outside the HTTP result", async () => {
  const observer = vi.fn(() => { throw new Error("synthetic observer failure"); });
  const healthPool = { query: async () => ({ command: "SELECT", rowCount: 1, rows: [] }) } as unknown as pg.Pool;
  const app = createApp(config(null), healthPool, emailConfig as never, { requestCostObserver: observer });
  expect((await app.request("/healthz")).status).toBe(200);
  expect(observer).toHaveBeenCalledOnce();
  expect(app.requestCostObserverStatus?.()).toEqual({ enabled: true, pending: 0, dropped: 0, errors: 1 });
});

it("exposes bounded pending/drop coverage to the opted-in app collector without awaiting it", async () => {
  const pending: Array<() => void> = [];
  const observer = () => new Promise<void>(resolve => { pending.push(resolve); });
  const healthPool = { query: async () => ({ command: "SELECT", rowCount: 1, rows: [] }) } as unknown as pg.Pool;
  const app = createApp(config(null), healthPool, emailConfig as never, { requestCostObserver: observer });
  try {
    for (let index = 0; index < 18; index++) expect((await app.request("/healthz")).status).toBe(200);
    const status = app.requestCostObserverStatus?.();
    expect(status).toEqual({ enabled: true, pending: 16, dropped: 2, errors: 0 });
    expect(Object.isFrozen(status)).toBe(true);
  } finally { for (const resolve of pending) resolve(); }
  await Promise.resolve();
  expect(app.requestCostObserverStatus?.()).toEqual({ enabled: true, pending: 0, dropped: 2, errors: 0 });
});

it("keeps collector inspection absent and pool identity unchanged when app observation is disabled", async () => {
  const query = async () => ({ command: "SELECT", rowCount: 1, rows: [] });
  const healthPool = { query } as unknown as pg.Pool;
  const app = createApp(config(null), healthPool, emailConfig as never);
  expect(app.requestCostObserverStatus).toBeUndefined();
  expect((await app.request("/healthz")).status).toBe(200);
  expect(healthPool.query).toBe(query);
});

function workosConfig(): Config {
  return {
    ...config(null),
    auth: {
      provider: "workos",
      issuer: "https://identity.example.test/user_management/client_web",
      jwksUrl: "https://identity.example.test/sso/jwks/client_web",
      audience: "https://api.example.test",
      webClientId: "client_web",
      desktopClientId: "client_desktop",
    },
    workos: {
      appOrigin: "https://app.example.test",
      opsOrigin: null,
      apiKey: "workos-api-key-for-tests",
      cookiePassword: "cookie-password-for-tests".repeat(2),
      webhookSecret: "webhook-secret-for-tests",
    },
  };
}

describe("unexpected error privacy", () => {
  it.each([
    { code: "55P03", where: "PL/pgSQL function other_trigger() line 3 at PERFORM" },
    { code: "40P01", where: "PL/pgSQL function track_cloud_prompt_cache() line 3 at PERFORM" },
    { code: "55P03", where: undefined },
  ])("does not mislabel another database error as a prompt cache fence ($code, $where)", async fields => {
    const app = createApp(config(null), pool, emailConfig as never);
    app.post("/test-fence/:id", () => { throw Object.assign(new Error("private detail"), fields); });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await app.request("/test-fence/private-id", { method: "POST" })).status).toBe(500);
      expect(warn).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledExactlyOnceWith("[error]", { code: "internal", sqlState: fields.code });
    } finally { warn.mockRestore(); error.mockRestore(); }
  });
  it.each(["self", "creator"] as const)("preserves the selected agent and %s payer on a shared execution login refusal", async loginRequiredFrom => {
    const app = createApp(config(null), pool, emailConfig as never);
    const path = "/v1/cloud-v2/workspaces/11111111-1111-4111-8111-111111111111/prompts";
    const context = new Context(new Request(`https://api.example.test${path}`), { path });
    const response = await app.errorHandler(new AgentLoginRequired("claude", loginRequiredFrom), context);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: { code: "agent_login_required", agent: "claude", loginRequiredFrom,
      message: loginRequiredFrom === "self" ? "Connect your claude account" : "The Creator needs to connect claude" } });
  });
  it("keeps credential uncertainty retryable without exposing the underlying diagnostic", async () => {
    const app = createApp(config(null), pool, emailConfig as never), sentinel = "private_credential_diagnostic";
    const path = "/v1/cloud-v2/workspaces/11111111-1111-4111-8111-111111111111/prompts";
    const context = new Context(new Request(`https://api.example.test${path}`), { path });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await app.errorHandler(new HttpError(503, "agent_credentials_unavailable", sentinel, { target: sentinel }), context);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: { code: "agent_credentials_unavailable", message: "Execution credentials are temporarily unavailable" } });
      expect(JSON.stringify(log.mock.calls)).not.toContain(sentinel);
    } finally { log.mockRestore(); }
  });
  it("keeps application values and escaped echoes out of cloud environment responses and logs", async () => {
    const app = createApp(config(null), pool, emailConfig as never), canary = 'synthetic-app-"canary"\nnext';
    const path = "/v1/cloud-v2/organizations/11111111-1111-4111-8111-111111111111/environment/123";
    const context = new Context(new Request(`https://api.example.test${path}`, { method: "PATCH", body: JSON.stringify({ variables: { APP_SECRET: canary } }) }), { path });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const error of [new HttpError(503, "cloud_environment_unreadable", canary, { value: canary }),
        Object.assign(new Error(JSON.stringify(canary)), { query: canary, code: "23514" })]) {
        const response = await app.errorHandler(error, context), output = JSON.stringify([await response.json(), log.mock.calls]);
        expect([canary, JSON.stringify(canary).slice(1, -1), encodeURIComponent(canary)].some(value => output.includes(value))).toBe(false);
      }
    } finally { log.mockRestore(); }
  });
  it("returns a closed retry response for capacity loss, including on customer cloud routes", async () => {
    for (const path of ["/v1/me", "/v1/cloud-v2/workspaces"]) {
      const app = createApp(config(null), pool, emailConfig as never);
      const context = new Context(new Request(`https://api.example.test${path}`));
      const response = await app.errorHandler(new DatabaseAcquireTimeoutError(), context);
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("1");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: { code: "service_busy", message: "Service is temporarily busy" } });
    }
  });
  it("projects deliberate customer cloud errors without infrastructure messages or details",async()=>{
    const app=createApp(config(null),pool,emailConfig as never);
    const context=new Context(new Request('https://api.example.test/v1/cloud-v2/workspaces/workspace'),{path:'/v1/cloud-v2/workspaces/workspace'});
    const response=await app.errorHandler(new HttpError(503,'boat_credit_limit','Boat raw diagnostic',{target:'private-target'}),context);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({error:{code:'cloud_workspace_unavailable',message:'The cloud workspace is temporarily unavailable'}});
  });
  it("tells the sender that Fast is unavailable instead of masking it as an outage", async () => {
    const app = createApp(config(null), pool, emailConfig as never), path = "/v1/cloud-v2/workspaces/workspace/prompts";
    const context = new Context(new Request(`https://api.example.test${path}`, { method: "POST" }), { path });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await app.errorHandler(new HttpError(503, "prompt_speed_unavailable", "raw diagnostic", { target: "private-target" }), context);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: { code: "prompt_speed_unavailable", message: "Speed selection is unavailable. Try again after the worker update." } });
    } finally { log.mockRestore(); }
  });
  it.each(["github_verification_busy", "github_verification_expired", "github_unavailable", "configuration_changing", "boat_credit_limit", "private_code_sentinel"])(
    "logs only a closed cause and status before masking cloud 5xx (%s)", async code => {
      const app = createApp(config(null), pool, emailConfig as never);
      const sentinel = "private_diagnostic_sentinel";
      const context = new Context(new Request(`https://api.example.test/v1/cloud-v2/workspaces/${sentinel}/connect`, {
        method: "POST", headers: { authorization: `Bearer ${sentinel}` }, body: sentinel,
      }), { path: `/v1/cloud-v2/workspaces/${sentinel}/connect` });
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const error = Object.assign(new HttpError(503, code, sentinel, { target: sentinel }), { query: sentinel, cause: new Error(sentinel) });
        const response = await app.errorHandler(error, context);
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: { code: "cloud_workspace_unavailable", message: "The cloud workspace is temporarily unavailable" } });
        expect(log).toHaveBeenCalledExactlyOnceWith("[cloud-v2] request failed", {
          code: code === "private_code_sentinel" ? "unclassified" : code, status: 503,
        });
        expect(JSON.stringify(log.mock.calls)).not.toContain(sentinel);
        expect(JSON.stringify(log.mock.calls)).not.toContain("private_code_sentinel");
      } finally { log.mockRestore(); }
    },
  );
  it.each([true, false])("omits driver details from logs and HTTP responses (production=%s)", async (isProduction) => {
    const app = createApp({ ...config(null), isProduction }, pool, emailConfig as never);
    const sentinel = "private-value-that-must-never-be-logged";
    app.get("/test-error", () => {
      throw Object.assign(new Error(sentinel), {
        code: "23505", detail: sentinel, query: sentinel, where: sentinel,
        schema: sentinel, table: sentinel, constraint: sentinel,
      });
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await app.request("/test-error");
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: { code: "internal", message: "Internal error" } });
      expect(log).toHaveBeenCalledExactlyOnceWith("[error]", { code: "internal", sqlState: "23505" });
      expect(JSON.stringify(log.mock.calls)).not.toContain(sentinel);
    } finally { log.mockRestore(); }
  });
});

describe("database cutover maintenance", () => {
  it("rejects every application surface before auth, provider calls or writes", async () => {
    const query = vi.fn(async () => ({ rows: [{ value: 1 }] }));
    const maintenance = { ...workosConfig(), databaseMaintenanceMode: true };
    const app = createApp(maintenance, { query } as unknown as pg.Pool, emailConfig as never);
    for (const [method, path] of [
      ["GET", "/v1/me"], ["POST", "/auth/workos-webhook"], ["GET", "/auth/start"],
      ["POST", "/v1/organizations"], ["POST", "/internal/v2/cloud-workspaces/engine/register"],
      ["GET", "/healthz/extra"], ["POST", "/healthz"], ["GET", "/preview/"],
    ]) {
      const response = await app.request(path!, { method });
      expect(response.status, `${method} ${path}`).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("retry-after")).toBe("30");
    }
    expect(query).not.toHaveBeenCalled();
    const health = await app.request("/healthz");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, maintenance: true });
    expect(query).toHaveBeenCalledExactlyOnceWith("SELECT 1");
  });
});

function phoneConfig(channel: "alpha" | "production", only?: "ios" | "android"): Config {
  const suffix = channel === "alpha" ? "-alpha" : "";
  return loadConfig({
    ...workosTestEnv(), DATABASE_URL: "postgresql://fixture@localhost/unused", ...hostedTestEnv(channel), RAILWAY_ENVIRONMENT_NAME: channel,
    APP_ORIGIN: `https://app${suffix}.zeros.build`, AUTH_AUDIENCE: `https://api${suffix}.zeros.build`,
    AUTH_ISSUER: "https://api.workos.com/user_management/client_web", AUTH_JWKS_URL: "https://api.workos.com/sso/jwks/client_web",
    AUTH_IOS_CLIENT_ID: only === "android" ? "" : "client_ios", AUTH_ANDROID_CLIENT_ID: only === "ios" ? "" : "client_android",
  });
}

describe("app assembly — Railway WorkOS boundary", () => {
  const app = createApp(workosConfig(), pool, emailConfig as never);

  it("mounts browser, webhook, and desktop routes before /v1 bearer auth", async () => {
    const cases = [
      ["GET", "/auth/start?provider=unknown", 400],
      ["GET", "/auth/browser/session", 401],
      ["GET", "/auth/desktop/start?provider=unknown", 400],
      ["POST", "/auth/desktop-revoke", 400],
      ["POST", "/auth/workos-webhook", 401],
    ] as const;
    for (const [method, path, status] of cases) {
      const response = await app.request(path, { method });
      expect({ path, status: response.status }).toEqual({ path, status });
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it.each(["ios", "android"])("keeps both unconfigured %s entrypoints closed and uncacheable", async (platform) => {
    const query = new URLSearchParams({ state: `zeros-${platform}.${"n".repeat(43)}`, code_challenge: "c".repeat(43) });
    for (const [method, path] of [["GET", `/auth/${platform}/start?${query}`], ["POST", `/auth/${platform}-revoke`]] as const) {
      const response = await app.request(path, { method });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it.each([
    ["ios", "alpha", "zeros-ios-alpha"], ["ios", "production", "zeros-ios"],
    ["android", "alpha", "zeros-android-alpha"], ["android", "production", "zeros-android"],
  ] as const)(
    "starts PKCE only for the %s %s app and the configured callback", async (platform, channel, scheme) => {
      const configured = phoneConfig(channel);
      const phone = createApp(configured, pool, emailConfig as never);
      const nonce = "n".repeat(43), challenge = "c".repeat(43);
      const start = (state: string, extra = "", pkce = challenge) => phone.request(
        `https://other.example.test/auth/${platform}/start?state=${state}&code_challenge=${pkce}${extra}`);
      const result = await start(`${scheme}.${nonce}`, "&fresh=1&client_id=client_web&redirect_uri=https://other.example.test&return=https://other.example.test");
      expect(result.status).toBe(303);
      expect(result.headers.get("referrer-policy")).toBe("no-referrer");
      const target = new URL(result.headers.get("location")!);
      expect(target.origin).toBe(new URL(configured.auth.issuer).origin);
      expect(target.searchParams.get("client_id")).toBe(`client_${platform}`);
      expect(target.searchParams.get("redirect_uri")).toBe(`${configured.workos!.appOrigin}/auth/${platform}/callback`);
      expect(target.searchParams.get("code_challenge_method")).toBe("S256");
      expect(target.searchParams.get("code_challenge") === challenge).toBe(true);
      expect(target.searchParams.get("state") === `${scheme}.${nonce}`).toBe(true);
      expect(target.searchParams.get("prompt")).toBe("login");
      for (const wrong of ["zeros", "zeros-alpha", "zeros-dev", "zeros-ios", "zeros-ios-alpha", "zeros-android", "zeros-android-alpha"].filter(other => other !== scheme)) {
        expect((await start(`${wrong}.${nonce}`)).status).toBe(400);
      }
      for (const extra of ["&state=another", "&code_challenge=another", "&fresh=1&fresh=1", "&fresh=0"]) {
        expect((await start(`${scheme}.${nonce}`, extra)).status).toBe(400);
      }
      expect((await start(`${scheme}.short`)).status).toBe(400);
      expect((await start(`${scheme}.${nonce}`, "", "short")).status).toBe(400);
      expect((await phone.request(`/auth/${platform}-revoke`, { method: "POST" })).status).toBe(400);
    },
  );

  it.each([["ios", "android"], ["android", "ios"]] as const)("keeps %s closed while only %s is configured", async (closed, open) => {
    const configured = phoneConfig("alpha", open);
    const phone = createApp(configured, pool, emailConfig as never);
    const start = (platform: string) => phone.request(`/auth/${platform}/start?${new URLSearchParams({
      state: `zeros-${platform}-alpha.${"n".repeat(43)}`, code_challenge: "c".repeat(43),
    })}`);
    expect((await start(open)).status).toBe(303);
    expect((await start(closed)).status).toBe(404);
    expect((await phone.request(`/auth/${open}-revoke`, { method: "POST" })).status).toBe(400);
    expect((await phone.request(`/auth/${closed}-revoke`, { method: "POST" })).status).toBe(404);
  });

  it("does not expose an anonymous verification-continuation endpoint", async () => {
    const response = await app.request(
      "/auth/desktop/complete-github-verification",
      { method: "POST" },
    );
    expect(response.status).toBe(404);
  });
});

describe("public Alpha Dev onboarding configuration", () => {
  /** Build a valid Alpha discovery contract with placeholder public client IDs. */
  function alphaConfig(): Config {
    const configured = workosConfig();
    configured.deploymentChannel = "alpha";
    configured.auth = {
      provider: "workos",
      issuer: "https://api.workos.com/user_management/client_web",
      jwksUrl: "https://api.workos.com/sso/jwks/client_web",
      audience: "https://api-alpha.zeros.build",
      desktopClientId: "client_desktop",
      webClientId: "client_web",
    };
    configured.workos!.appOrigin = "https://app-alpha.zeros.build";
    return configured;
  }

  it("serves only the public Alpha contract without authentication or a database read", async () => {
    const app = createApp(alphaConfig(), pool, emailConfig as never);
    const response = await app.request("/auth/desktop/dev-config");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      version: 1,
      environment: "alpha",
      env: {
        AUTH_PROVIDER: "workos",
        AUTH_DESKTOP_CLIENT_ID: "client_desktop",
        AUTH_ISSUER: "https://api.workos.com/user_management/client_web",
        AUTH_JWKS_URL: "https://api.workos.com/sso/jwks/client_web",
        AUTH_AUDIENCE: "https://api-alpha.zeros.build",
        VITE_APP_BASE_URL: "https://app-alpha.zeros.build",
        VITE_CONTROL_PLANE_URL: "https://api-alpha.zeros.build",
      },
    });
  });

  it("publishes the optional public phone IDs for Alpha discovery", async () => {
    const configured = phoneConfig("alpha");
    const response = await createApp(configured, pool, emailConfig as never).request("/auth/desktop/dev-config");
    expect((await response.json()).env).toMatchObject({ AUTH_IOS_CLIENT_ID: "client_ios", AUTH_ANDROID_CLIENT_ID: "client_android" });
  });

  it.each(["production"] as const)(
    "does not bootstrap Dev from %s",
    async (channel) => {
      const configured = alphaConfig();
      configured.deploymentChannel = channel;
      expect(
        (
          await createApp(configured, pool, emailConfig as never).request(
            "/auth/desktop/dev-config",
          )
        ).status,
      ).toBe(404);
    },
  );

  it("fails closed while Alpha is unconfigured or mismatched", async () => {
    const configured = alphaConfig();
    configured.auth.audience = "https://api.zeros.build";
    expect(
      (
        await createApp(configured, pool, emailConfig as never).request(
          "/auth/desktop/dev-config",
        )
      ).status,
    ).toBe(503);
    const legacy = config(null);
    legacy.deploymentChannel = "alpha";
    expect(
      (
        await createApp(legacy, pool, emailConfig as never).request(
          "/auth/desktop/dev-config",
        )
      ).status,
    ).toBe(503);
  });
});

describe("app assembly — isolated Ops browser namespace", () => {
  const configured = workosConfig();
  configured.deploymentChannel = "alpha";
  configured.workos!.opsOrigin = "https://ops-alpha.example.test";
  const app = createApp(configured, pool, emailConfig as never);

  it("mounts the Ops WorkOS ceremony before bearer auth without widening app callbacks", async () => {
    const ops = await app.request("/ops/auth/start");
    expect(ops.status).toBe(400);
    expect(ops.headers.get("cache-control")).toBe("no-store");
    const invented = await app.request("/ops-auth/start");
    expect(invented.status).toBe(404);
  });
});

describe("app assembly — no GitHub App registered", () => {
  const app = createApp(config(null), pool, emailConfig as never);

  it("answers /v1/github/* with 503 github_not_configured, not 401", async () => {
    for (const [method, path] of [
      ["POST", "/v1/github/oauth/start"],
      ["POST", "/v1/github/oauth/exchange"],
      ["POST", "/v1/github/oauth/refresh"],
      ["GET", "/v1/github/installations"],
      ["GET", "/v1/github/oauth/callback?state=abc"],
    ] as const) {
      const response = await app.request(path, { method });
      expect(
        { path, status: response.status },
        "an unconfigured GitHub block must announce itself before auth",
      ).toEqual({ path, status: 503 });
      expect(await response.json()).toMatchObject({
        error: { code: "github_not_configured" },
      });
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("pragma")).toBe("no-cache");
    }
  });

  it("still requires a bearer token on every OTHER /v1 route", async () => {
    const response = await app.request("/v1/me");
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { code: "unauthorized" },
    });
  });
});

describe("app assembly — GitHub App registered", () => {
  const app = createApp(config(githubConfig), pool, emailConfig as never);

  it("serves the OAuth callback without a bearer token", async () => {
    // GitHub redirects the user's BROWSER here; it can never carry the
    // desktop's access token. 422 is the malformed-state rejection, which
    // proves the route ran instead of being swallowed by the auth middleware.
    const response = await app.request("/v1/github/oauth/callback?state=abc");
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      error: { code: "invalid_oauth_state" },
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("pragma")).toBe("no-cache");
  });

  it("answers GitHub's own post-installation redirect instead of rejecting it as a sign-in", async () => {
    // Granting repositories from GitHub's page returns here without a Zeros
    // state; there is nothing to exchange, and the grant already succeeded.
    for (const action of ["install", "update"]) {
      const response = await app.request(`/v1/github/oauth/callback?code=synthetic-code&installation_id=7&setup_action=${action}`);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("GitHub access updated");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    }
    const unsolicited = await app.request("/v1/github/oauth/callback?code=synthetic-code");
    expect(unsolicited.status).toBe(422);
    expect(await unsolicited.json()).toMatchObject({ error: { code: "invalid_oauth_state" } });
  });

  it("keeps every other GitHub route behind auth", async () => {
    const response = await app.request("/v1/github/oauth/start", {
      method: "POST",
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("pragma")).toBe("no-cache");
  });
});

describe("app assembly — cloud GitHub connections", () => {
  function cloudDependencies(callback = vi.fn(async () => {})): CreateAppDependencies {
    return { cloudV2: {
      routes: { store: {}, computers: {}, bridgeBaseUrl: "wss://api.example.test",
        githubConnections: { callback, authorizeRepositoryConfiguration: vi.fn() } },
      workers: {}, proxy: {},
    } } as unknown as CreateAppDependencies;
  }

  it.each([true, false])("requires authentication for App and PAT routes (App configured=%s)", async configured => {
    const app = createApp(config(configured ? githubConfig : null), pool, emailConfig as never, cloudDependencies());
    for (const [method, path] of [
      ["GET", "/v1/cloud-v2/github/connection"],
      ["POST", "/v1/cloud-v2/github/connection"],
      ["GET", "/v1/cloud-v2/github/repositories"],
    ]) {
      const response = await app.request(path!, { method });
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("pragma")).toBe("no-cache");
    }
  });

  it("dispatches cloud OAuth from the browser without returning credentials or Local handoff data", async () => {
    const callback = vi.fn(async () => {}), state = `zcg_${"a".repeat(43)}`;
    const app = createApp(config(githubConfig), pool, emailConfig as never, cloudDependencies(callback));
    const response = await app.request(`/v1/github/oauth/callback?state=${state}&code=synthetic-code`);
    expect(response.status).toBe(200);
    expect(callback).toHaveBeenCalledExactlyOnceWith(state, "synthetic-code", false, undefined);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("location")).toBeNull();
    const html = await response.text();
    expect(html).toContain("Return to Zeros");
    expect(html).not.toContain(state);
    expect(html).not.toContain("synthetic-code");
  });

  it("keeps non-cloud states on the Local single-use handoff route", async () => {
    const callback = vi.fn(async () => {}), query = vi.fn(async (_sql: string) => ({ rows: [] }));
    const localPool = { connect: async () => ({ query, release: vi.fn() }) } as unknown as pg.Pool;
    const app = createApp(config(githubConfig), localPool, emailConfig as never, cloudDependencies(callback));
    const response = await app.request(`/v1/github/oauth/callback?state=${"b".repeat(43)}&code=synthetic-code`);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "oauth_state_expired" } });
    expect(callback).not.toHaveBeenCalled();
    expect(query.mock.calls.some(([sql]) => String(sql).includes("DELETE FROM github_oauth_states"))).toBe(true);
  });
});

describe("app assembly — healthz", () => {
  it("needs no bearer token so Railway's healthcheck can pass", async () => {
    const healthy = createApp(
      config(null),
      {
        query: async () => ({ rows: [] }),
      } as unknown as pg.Pool,
      emailConfig as never,
    );
    const response = await healthy.request("/healthz");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });



  it("exposes a boot-deferred migration while cloud runtime remains disabled", async () => {
    const healthy = createApp(
      config(null),
      {
        query: async () => ({ rows: [] }),
      } as unknown as pg.Pool,
      emailConfig as never,
      {
        migrationStatus: {
          state: "controlled_migration_pending",
          migration: "0025_cloud_workspace_engine_authority.sql",
          dependentRuntime: "cloud_workspaces",
        },
      },
    );

    const response = await healthy.request("/healthz");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      migrations: {
        state: "controlled_migration_pending",
        migration: "0025_cloud_workspace_engine_authority.sql",
        dependentRuntime: "cloud_workspaces",
      },
    });
  });

  it("rejects every cloud route before auth or database access while migration is pending", async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    const pending = createApp(
      config(null),
      { query } as unknown as pg.Pool,
      emailConfig as never,
      {
        migrationStatus: {
          state: "controlled_migration_pending",
          migration: "0025_cloud_workspace_engine_authority.sql",
          dependentRuntime: "cloud_workspaces",
        },
      },
    );
    const paths = [
      "/api/v0/me", "/api/v0/workspaces", "/api/mcp",
      "/v1/organizations/11111111-1111-4111-8111-111111111111/api-keys",
      "/v1/cloud-v2/organizations/11111111-1111-4111-8111-111111111111/api-access",
      "/v1/cloud-v2/workspaces", "/v1/cloud-v2/computers",
      "/v1/cloud-agent-credentials", "/v1/organizations/11111111-1111-4111-8111-111111111111/agent-connections",
      "/v1/auth/snapshot", "/v1/auth/events",
    ];

    for (const requestPath of paths) {
      const response = await pending.request(requestPath);
      expect(response.status, requestPath).toBe(503);
      expect(await response.json(), requestPath).toMatchObject({
        error: {
          code: "controlled_migration_pending",
          migration: "0025_cloud_workspace_engine_authority.sql",
        },
      });
    }
    expect(query).not.toHaveBeenCalled();

    const unrelated = await pending.request("/v1/me");
    expect(unrelated.status).toBe(401);
    expect(query).not.toHaveBeenCalled();
  });
});





describe("app assembly — tracing", () => {
  const PARENT = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
  let exporter: InMemorySpanExporter;
  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    configureControlPlaneTracing({ exporter, sampleRatio: 1, processRole: "api", processor: "simple" });
  });
  afterEach(async () => {
    await shutdownControlPlaneTracing();
  });

  it("records one server span on the caller's trace without the organization identifier", async () => {
    const app = createApp(config(null), pool, emailConfig as never);
    await app.request("/v1/organizations/11111111-1111-4111-8111-111111111111/does-not-exist", {
      headers: { traceparent: PARENT },
    });
    const servers = exporter.getFinishedSpans().filter(span => span.kind === SpanKind.SERVER);
    expect(servers).toHaveLength(1);
    expect(servers[0]!.spanContext().traceId).toBe("0af7651916cd43dd8448eb211c80319c");
    const text = [servers[0]!.name, ...Object.values(servers[0]!.attributes).map(String)].join(" ");
    expect(text).not.toContain("11111111-1111-4111-8111-111111111111");
  });

  it("allows the traceparent header through CORS preflight", async () => {
    const app = createApp(config(null), pool, emailConfig as never);
    const response = await app.request(
      "/v1/organizations/11111111-1111-4111-8111-111111111111/cloud-workspaces/22222222-2222-4222-8222-222222222222/access/33333333-3333-4333-8333-333333333333",
      {
        method: "OPTIONS",
        headers: {
          origin: "app://zeros",
          "access-control-request-method": "DELETE",
          "access-control-request-headers": "authorization,traceparent",
        },
      },
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-headers")).toContain("traceparent");
  });

  it("exposes Retry-After to cross-origin Cloud clients", async () => {
    const app = createApp(config(null), pool, emailConfig as never);
    const response = await app.request("/v1/cloud-v2/workspaces", { headers: { origin: "app://zeros" } });
    expect(response.headers.get("access-control-expose-headers")).toContain("Retry-After");
  });
});

describe("app assembly — request body limits", () => {
  const app = createApp(config(null), pool, emailConfig as never);
  const body = JSON.stringify({ logs: "x".repeat(300 * 1024) });

  it("allows feedback's scrubbed-log payload past the default route ceiling", async () => {
    const response = await app.request("/v1/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    // It reached authentication; the default 256 KiB limiter did not reject it.
    expect(response.status).toBe(401);
  });

  it("authenticates before granting feedback's larger transport ceiling", async () => {
    const response = await app.request("/v1/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ logs: "x".repeat(2 * 1024 * 1024) }),
    });

    // An unauthenticated request is rejected before the feedback-only body
    // middleware is allowed to inspect or buffer its multi-megabyte payload.
    expect(response.status).toBe(401);
  });

  it("throttles repeated feedback attempts by client IP before auth", async () => {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = await app.request("/v1/feedback", {
        method: "POST",
        headers: { "x-real-ip": "192.0.2.10" },
      });
      statuses.push(response.status);
    }

    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
  });

  it("gives follow-up feedback logs the same transport ceiling and their own throttle", async () => {
    const large = await app.request("/v1/feedback/logs", {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-ip": "192.0.2.11" },
      body,
    });
    expect(large.status).toBe(401);

    const attempts = async (path: string) => {
      const statuses: number[] = [];
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const response = await app.request(path, {
          method: "POST",
          headers: { "x-real-ip": "192.0.2.12" },
        });
        statuses.push(response.status);
      }
      return statuses;
    };
    expect(await attempts("/v1/feedback")).toEqual([401, 401, 401, 401, 401, 429]);
    const statuses = await attempts("/v1/feedback/logs");
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
  });

  const prompts = "/v1/cloud-v2/workspaces/11111111-1111-4111-8111-111111111111/prompts";

  it("requires sign-in before reading a large cloud prompt", async () => {
    const request = new Request(`https://api.example.test${prompts}`, { method: "POST", body });
    expect((await app.request(request)).status).toBe(401);
    expect(request.bodyUsed).toBe(false);
  });

  it("admits signed-in sends through 8 MiB and rejects larger prompts before enqueue", async () => {
    const enqueue = vi.fn(async () => ({ receipt: {}, replay: false }));
    const store = { promptContext: vi.fn(), prompts: { enqueue } };
    const cloudV2 = { routes: { store, promptOutbox: true, computers: {}, bridgeBaseUrl: "wss://api.example.test" },
      workers: { store: {} }, proxy: { store: {}, logins: vi.fn() } };
    const signIn = vi.spyOn(auth, "createAuthMiddleware").mockReturnValueOnce(async (c, next) => {
      c.set("user", { id: "user" } as never);
      await next();
    });
    const signedIn = createApp(config(null), pool, emailConfig as never, { cloudV2 } as unknown as CreateAppDependencies);
    signIn.mockRestore();
    const send = (text: string) => JSON.stringify({ chatId: "chat", userMessageId: "message", agentId: "codex",
      startedAt: 1, prompt: [{ type: "text", text }] });
    const limit = send("x".repeat(8 * 1024 * 1024 - send("").length));
    expect((await signedIn.request(`${prompts}?lastStop=none`, { method: "POST", body: limit })).status).toBe(201);
    expect((await signedIn.request(prompts, { method: "POST", body: limit + " " })).status).toBe(413);
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it("keeps the default ceiling for Stop, other methods and neighboring paths", async () => {
    for (const [method, path] of [["POST", `${prompts}/stop`], ["PUT", prompts], ["POST", `${prompts}/`], ["POST", `${prompts}-other`]] as const) {
      expect((await app.request(path, { method, body })).status).toBe(413);
    }
  });

  it("keeps the 256 KiB ceiling on ordinary API routes", async () => {
    const response = await app.request("/v1/teams", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(response.status).toBe(413);
  });
});

it("keeps remote agent sign-in out of every non-preview", () => {
  const local = { owner: "dev", runId: "local" };
  const hosted = { ...local, generation: "1", sourceSha256: "a".repeat(64), workerInputsSha256: "b".repeat(64) };
  const cloudAgentCredentials = { settingsSecretKeyV1: Buffer.alloc(32, 7).toString("base64url") };
  for (const environment of [
    { deploymentChannel: "production" },
    { deploymentChannel: "alpha" },
    { deploymentChannel: "development", development: local },
    { deploymentChannel: "development", development: hosted },
  ] as const) {
    const app = createApp({ ...config(null), ...environment, cloudAgentCredentials }, pool, emailConfig as never);
    expect(app.routes.filter(route => route.path.startsWith("/v1/remote-agent/"))).toEqual([]);
  }
});

it("keeps remote model access behind preview routing and the owner's login", async () => {
  const credentials = { settingsSecretKeyV1: Buffer.alloc(32, 7).toString("base64url") };
  const development = { kind: "preview" as const, lease: "12345678abcd", id: "dev", slot: "zd-1", commit: "a".repeat(40) };
  const path = "/v1/remote-agent/turn";
  for (const options of [
    { ...config(null), cloudAgentCredentials: credentials },
    { ...config(null), development, cloudAgentCredentials: null },
  ]) {
    const app = createApp(options, pool, emailConfig as never);
    expect(app.routes.some(route => route.path.startsWith("/v1/remote-agent/"))).toBe(false);
  }
  const app = createApp({ ...config(null), development, cloudAgentCredentials: credentials }, pool, emailConfig as never);
  expect(app.routes.some(route => route.path === path && route.method === "POST")).toBe(true);
  expect((await app.request(path, { method: "POST" })).status).toBe(410);
  for (const method of ["approve", "turn", "renew", "current", "revoke"]) {
    const response = await app.request("/v1/remote-agent/" + method, {
      method: "POST", headers: { "x-zeros-preview-lease": development.lease, "content-type": "application/json" }, body: "{}",
    });
    expect(response.status).toBe(401);
  }
});

it("mounts the Relay issuer only in a preview with its router proof, behind sign-in", async () => {
  const development = { kind: "preview" as const, lease: "12345678abcd", id: "dev", slot: "zd-1", commit: "a".repeat(40) };
  const relay = (app: ReturnType<typeof createApp>) => app.routes.some(route => route.path.startsWith("/v1/remote-hosts/relay/"));
  expect(relay(createApp({ ...config(null), previewRouterProof: "b".repeat(64) }, pool, emailConfig as never))).toBe(false);
  expect(relay(createApp({ ...config(null), development }, pool, emailConfig as never))).toBe(false);
  const app = createApp({ ...config(null), development, previewRouterProof: "b".repeat(64) }, pool, emailConfig as never);
  expect(relay(app)).toBe(true);
  for (const path of ["reserve", "ticket", "remove"]) {
    const response = await app.request("/v1/remote-hosts/relay/" + path, {
      method: "POST", headers: { "x-zeros-preview-lease": development.lease, "content-type": "application/json" }, body: "{}",
    });
    expect(response.status).toBe(401);
  }
  expect((await app.request("/v1/remote-hosts/relay/issuer", { headers: { "x-zeros-preview-lease": development.lease } })).status).toBe(401);
});

describe("enrolled hosts", () => {
  const post = (app: ReturnType<typeof createApp>, path: string) => app.request(path, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });

  it("have no route while the switch is off, and with it on only a host asks without signing in", async () => {
    const off = createApp(config(null), pool, emailConfig as never);
    for (const path of ["/v1/remote-hosts/directory", "/v1/remote-hosts/machines"]) expect((await post(off, path)).status).toBe(401);
    const on = createApp(config(null), pool, emailConfig as never, { remoteMachines: { directory: async () => ({ state: "unchanged" }) } as never });
    expect((await post(on, "/v1/remote-hosts/directory")).status).toBe(400);
    expect((await post(on, "/v1/remote-hosts/machines")).status).toBe(401);
  });
});
