import {
  createHash,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  verify,
} from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DevConnectionRuntime } from "./dev-connections/runtime.js";
import { DatabaseDevConnectionRestore } from "./dev-connections/restore.js";
import type { ConnectionReference } from "./dev-connections/types.js";
import { Hono } from "hono";
import pg from "pg";

import { ensureUser, type AuthedUser } from "./auth.js";
import { HttpError } from "./authz.js";
import { mcpRepositoryCatalog } from "./mcp/repositories.js";
import type { GithubBackendConfig } from "./config.js";
import {
  cleanupExpiredGithubOauth,
  startGithubOauthCleanup,
  createGithubPublicRoutes,
  createGithubRoutes,
  createGithubUnconfiguredRoutes,
  GITHUB_HANDOFF_TTL_MS,
  GITHUB_OAUTH_CLEANUP_EVENT_MS,
  createGithubAppJwt,
  githubCompletionUrl,
  resolveGithubOauthFlowKind,
  type GithubRouteDependencies,
} from "./github.js";
import { runMigrations } from "./migrate.js";
import { CloudGithubConnectionStore } from "./cloud/github-connections-store.js";
import { CloudGithubConnections } from "./cloud/github-connections.js";
import { withSystemTx } from "./db.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { configureCloudPersonal } from "./db-context.js";
import { grantTestPro } from "./test-pro.js";

// An environment with no GitHub App registered used to get the router's generic
// 404 "Not found", which the desktop surfaced as
// `GithubAppClientError: Not found`. A precise code is what lets Settings say
// "use gh CLI or a Personal Access Token for now".
describe("GitHub routes without a registered App", () => {
  it("does not log database error details from the OAuth cleanup loop", async () => {
    const sentinel = "private-cleanup-database-value";
    const pool = { connect: vi.fn().mockRejectedValue(new Error(sentinel)) } as unknown as pg.Pool;
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stop = startGithubOauthCleanup(pool);
    try {
      await vi.waitFor(() => expect(log).toHaveBeenCalled());
      expect(log).toHaveBeenCalledExactlyOnceWith("[github] OAuth cleanup failed");
      expect(JSON.stringify(log.mock.calls)).not.toContain(sentinel);
    } finally { stop(); log.mockRestore(); }
  });

  it("cleans up at the event-scheduling interval when given it, not each minute", async () => {
    vi.useFakeTimers();
    const pool = { connect: vi.fn().mockRejectedValue(new Error("unavailable")) } as unknown as pg.Pool;
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stop = startGithubOauthCleanup(pool, GITHUB_OAUTH_CLEANUP_EVENT_MS);
    try {
      await vi.advanceTimersByTimeAsync(0); expect(pool.connect).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(GITHUB_OAUTH_CLEANUP_EVENT_MS - 1); expect(pool.connect).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1); expect(pool.connect).toHaveBeenCalledTimes(2);
    } finally { stop(); log.mockRestore(); vi.useRealTimers(); }
  });

  it("answers every /v1/github route with github_not_configured", async () => {
    const app = createGithubUnconfiguredRoutes();

    for (const [method, path] of [
      ["POST", "/v1/github/oauth/start"],
      ["POST", "/v1/github/oauth/exchange"],
      ["POST", "/v1/github/oauth/refresh"],
      ["POST", "/v1/github/oauth/revoke"],
      ["POST", "/v1/github/installations/refresh"],
      ["GET", "/v1/github/installations"],
    ] as const) {
      const response = await app.request(path, { method });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        error: { code: "github_not_configured" },
      });
    }
  });
});

describe("cloud GitHub connection page", () => {
  it("finishes on the shared page shell, styled by hash only", async () => {
    const calls: Array<[string, string | undefined, boolean]> = [];
    const app = createGithubPublicRoutes({} as pg.Pool, githubConfig, {
      cloudCallback: async (state, code, denied) => {
        calls.push([state, code, denied]);
        return "connected";
      },
    });
    const state = `zcg_${"a".repeat(40)}`;

    const response = await app.request(
      `/v1/github/oauth/callback?state=${state}&code=temporary-code`,
    );

    expect(response.status).toBe(200);
    expect(calls).toEqual([[state, "temporary-code", false]]);
    const policy = response.headers.get("content-security-policy") ?? "";
    expect(policy).toContain("default-src 'none'");
    expect(policy).toMatch(/style-src 'sha256-[A-Za-z0-9+/]+=*'/);
    expect(policy).not.toContain("unsafe-inline");
    const page = await response.text();
    expect(page).toContain('<div class="title">GitHub connected</div>');
    expect(page).toContain(
      '<div class="sub">Return to Zeros to continue. You can close this tab.</div>',
    );
    expect(page).toMatch(/<svg class="hero-logo"/);
  });
});

describe("cloud GitHub installation return", () => {
  it("passes GitHub's setup action through and titles an access-only return", async () => {
    const calls: Array<string | undefined> = [];
    const app = createGithubPublicRoutes({} as pg.Pool, githubConfig, {
      cloudCallback: async (_state, _code, _denied, setupAction) => {
        calls.push(setupAction);
        return "updated";
      },
    });
    const response = await app.request(`/v1/github/oauth/callback?state=zcg_${"a".repeat(40)}&installation_id=7&setup_action=update`);
    expect(response.status).toBe(200);
    expect(calls).toEqual(["update"]);
    expect(await response.text()).toContain('<div class="title">GitHub access updated</div>');
  });
});

describe("GitHub OAuth flow selection", () => {
  it("limits the hosted gesture to one minute plus desktop exchange grace", () => {
    expect(GITHUB_HANDOFF_TTL_MS).toBe(90_000);
  });

  it("reauthorizes instead of reopening installation settings for a known cross-device connection", () => {
    expect(
      resolveGithubOauthFlowKind({
        installRequested: true,
        forceInstallRequested: false,
        hasAuthorization: true,
        hasInstallation: true,
      }),
    ).toBe("oauth");
  });

  it("installs when the account has no setup evidence", () => {
    expect(
      resolveGithubOauthFlowKind({
        installRequested: true,
        forceInstallRequested: false,
        hasAuthorization: false,
        hasInstallation: false,
      }),
    ).toBe("install");
  });

  it("keeps direct OAuth when authorization survives an incomplete inventory", () => {
    expect(
      resolveGithubOauthFlowKind({
        installRequested: true,
        forceInstallRequested: false,
        hasAuthorization: true,
        hasInstallation: false,
      }),
    ).toBe("oauth");
  });

  it("keeps direct OAuth when an installation exists without authorization", () => {
    expect(
      resolveGithubOauthFlowKind({
        installRequested: true,
        forceInstallRequested: false,
        hasAuthorization: false,
        hasInstallation: true,
      }),
    ).toBe("oauth");
  });

  it("preserves explicit OAuth behavior for a brand-new account", () => {
    expect(
      resolveGithubOauthFlowKind({
        installRequested: false,
        forceInstallRequested: false,
        hasAuthorization: false,
        hasInstallation: false,
      }),
    ).toBe("oauth");
  });

  it("honors an explicit install request despite earlier account setup", () => {
    expect(
      resolveGithubOauthFlowKind({
        installRequested: true,
        forceInstallRequested: true,
        hasAuthorization: true,
        hasInstallation: true,
      }),
    ).toBe("install");
  });

  it("keeps the desktop handoff secret in the hosted page fragment", () => {
    const completion = new URL(
      githubCompletionUrl(
        "https://app.zeros.build/github/connected",
        {
          scheme: "zeros-alpha",
          client_nonce: "n".repeat(43),
        },
      ),
    );

    expect(completion.origin).toBe("https://app.zeros.build");
    expect(completion.pathname).toBe("/github/connected");
    expect(completion.search).toBe("");
    expect(new URLSearchParams(completion.hash.slice(1))).toEqual(
      new URLSearchParams({
        scheme: "zeros-alpha",
        nonce: "n".repeat(43),
      }),
    );
  });
});

const databaseUrl = process.env.TEST_DATABASE_URL;
const dbDescribe = databaseUrl ? describe : describe.skip;

dbDescribe('hosted Dev GitHub ownership cutover',()=>{
  let pool:pg.Pool;
  beforeAll(async()=>{pool=new pg.Pool({connectionString:databaseUrl,max:3});await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');await runMigrations(pool);});
  afterAll(async()=>{await pool.end();});
  afterEach(()=>{vi.unstubAllEnvs();vi.restoreAllMocks();});
  it('hands OAuth material to the broker, exchanges only a reference and freezes the old refresh endpoint',async()=>{
    const generation=randomUUID(),org=randomUUID(),subject=`user_${randomUUID()}`,issuer='https://identity.example.test';
    const user=await ensureUser(pool,{provider:'workos',providerSubject:subject,email:`dev-${randomUUID()}@example.test`,displayName:'Dev member'});
    await withSystemTx(pool,async tx=>{
      await tx.query("INSERT INTO organizations(id,slug,name,created_by) VALUES($1,$2,'Dev connection test',$3)",[org,`dev-${org}`,user.id]);
      await tx.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')",[org,user.id]);
      await tx.query("INSERT INTO workos_organization_links(organization_id,workos_organization_id,external_id,state) VALUES($1::uuid,'org_dev',($1::uuid)::text,'active')",[org]);
    });
    for(const [name,value] of Object.entries({ZEROS_DEPLOY_ENV:'dev',ZEROS_DEV_ENVIRONMENT:'hosted',ZEROS_DEV_CONNECTIONS_ENABLED:'true',ZEROS_DEV_GENERATION:generation,
      DEV_CONNECTIONS_GENERATION:generation,DEV_CONNECTIONS_ORIGIN:'https://connections.example.test',DEV_CONNECTIONS_AUDIENCE:'zeros-dev-connections-v1',DEV_CONNECTIONS_GENERATION_CREDENTIAL:'a'.repeat(43)}))vi.stubEnv(name,value);
    const ref:ConnectionReference={mode:'dev-reference',bindingId:randomUUID(),connectionId:randomUUID(),generationId:generation,organization:'org_dev',kind:'github-app',
      accountId:'1234',appScope:'123456:Iv1.test-client',revision:1,consentRevision:1,consent:{models:[],repositories:[],scopes:['github:read','github:write']},connectionMethod:'account',expiresAt:new Date(Date.now()+3600000).toISOString()};
    const connect=vi.spyOn(DevConnectionRuntime.prototype,'connectGithub').mockImplementation(async()=>{
      await new DatabaseDevConnectionRestore(pool).replace({issuer,subject,workosOrganizationId:'org_dev',localUserId:user.id,localOrganizationId:org},generation,[ref]);return ref;
    });
    vi.spyOn(DevConnectionRuntime.prototype,'githubReference').mockImplementation(async()=>({binding_id:ref.bindingId,owner_user_id:user.id,org_id:org,issuer,subject,workos_org_id:'org_dev',generation_id:generation,reference:ref,fingerprint:'a'.repeat(64)}));
    vi.spyOn(DevConnectionRuntime.prototype,'githubGrant').mockResolvedValue({material:{kind:'github-app',accessToken:'synthetic-broker-github-access',accountId:'1234'},expiresAt:new Date(Date.now()+60000).toISOString()} as never);
    const calls:FetchCall[]=[],app=testApp(pool,user,{fetch:githubFetch(calls)}),nonce='d'.repeat(43);
    const flow=await startFlow(app,nonce,false);expect((await callback(app,flow.state)).status).toBe(302);
    expect(connect).toHaveBeenCalledWith(user.id,expect.objectContaining({kind:'github-app',refreshToken:'initial-refresh-token'}));
    expect((await pool.query('SELECT * FROM github_oauth_handoffs')).rowCount).toBe(0);
    const response=await app.request('/v1/github/oauth/exchange',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({nonce})});
    expect(response.status).toBe(200);const body=await response.json();expect(body).toMatchObject({reference:{bindingId:ref.bindingId,generationId:generation,subject},login:'octocat'});
    expect(JSON.stringify(body)).not.toMatch(/accessToken|refreshToken|refreshBinding/);
    const refresh=await app.request('/v1/github/oauth/refresh',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({refreshToken:'old-refresh-token'})});
    expect(refresh.status).toBe(409);expect(calls.filter(call=>call.url.endsWith('/login/oauth/access_token'))).toHaveLength(1);
  });
});

const githubConfig: GithubBackendConfig = {
  appId: 123456,
  clientId: "Iv1.test-client",
  clientSecret: "test-client-secret",
  privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString(),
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

describe("GitHub App installation JWT", () => {
  it("uses a short-lived RS256 app identity without embedding secrets", () => {
    const now = 1_800_000_000_000;
    const token = createGithubAppJwt(githubConfig, now);
    const [header, payload, signature] = token.split(".");
    expect(JSON.parse(Buffer.from(header, "base64url").toString("utf8"))).toEqual(
      { alg: "RS256", typ: "JWT" },
    );
    expect(JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))).toEqual({
      iat: Math.floor(now / 1_000) - 60,
      exp: Math.floor(now / 1_000) + 9 * 60,
      iss: githubConfig.clientId,
    });
    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        createPublicKey(githubConfig.privateKey!),
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
    expect(token).not.toContain(githubConfig.clientSecret);
  });
});

type FetchCall = { url: string; init?: RequestInit };

function githubFetch(calls: FetchCall[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    calls.push({ url, init });

    if (url.endsWith("/login/oauth/access_token")) {
      const form = new URLSearchParams(String(init?.body ?? ""));
      if (form.get("grant_type") === "refresh_token") {
        return Response.json({
          access_token: "rotated-access-token",
          expires_in: 28_800,
          refresh_token: "rotated-refresh-token",
          refresh_token_expires_in: 15_897_600,
          token_type: "bearer",
        });
      }
      return Response.json({
        access_token: "initial-access-token",
        expires_in: 28_800,
        refresh_token: "initial-refresh-token",
        refresh_token_expires_in: 15_897_600,
        token_type: "bearer",
      });
    }
    if (url.endsWith("/user")) {
      return Response.json({ id: 1234, login: "octocat", name: "Test Member", email: "private@example.test" });
    }
    if (url.includes("/user/installations?")) {
      return Response.json({
        total_count: 1,
        installations: [
          {
            id: 987654,
            app_id: githubConfig.appId,
            account: { login: "acme", type: "Organization" },
            target_type: "Organization",
            repository_selection: "selected",
            suspended_at: null,
            created_at: "2026-07-01T00:00:00.000Z",
            html_url:
              "https://github.example.test/organizations/acme/settings/installations/987654",
          },
        ],
      });
    }
    if (url.includes("/user/installations/987654/repositories")) {
      return Response.json({ total_count: 3, repositories: [] });
    }
    if (url.endsWith("/app/installations/987654/access_tokens")) {
      return Response.json(
        {
          token: "ghs_cloud-installation-working-copy",
          expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
          permissions: JSON.parse(String(init?.body)).permissions,
          repository_selection: "selected",
        },
        { status: 201 },
      );
    }
    if (url.includes("/collaborators/")) return Response.json({ permission: "write", user: { id: 1234, login: "octocat" } });
    if (url.endsWith("/installation/token") && init?.method === "DELETE") return new Response(null, { status: 204 });
    if (
      url.includes("/applications/") &&
      url.endsWith("/token") &&
      init?.method === "DELETE"
    ) {
      return new Response(null, { status: 204 });
    }
    return Response.json({ message: "unexpected fake URL" }, { status: 500 });
  }) as typeof fetch;
}

function testApp(
  pool: pg.Pool,
  user: AuthedUser,
  dependencies: GithubRouteDependencies,
  config: GithubBackendConfig = githubConfig,
): Hono {
  const app = new Hono();
  app.route("/", createGithubPublicRoutes(pool, config, dependencies));
  app.use("/v1/*", async (c, next) => {
    c.set("user", user);
    await next();
  });
  app.route("/", createGithubRoutes(pool, config, dependencies));
  app.onError((error, c) => {
    if (error instanceof HttpError) {
      return c.json(
        { error: { code: error.code, message: error.message } },
        error.status,
      );
    }
    return c.json({ error: { code: "internal" } }, 500);
  });
  return app;
}

async function startFlow(
  app: Hono,
  nonce: string,
  installFlow = true,
  forceInstall = false,
): Promise<{
  state: string;
  authorizeUrl: string;
  flowKind: "oauth" | "install";
}> {
  const response = await app.request("/v1/github/oauth/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      nonce,
      variantKey: "github.com",
      scheme: "zeros-dev",
      installFlow,
      forceInstall,
    }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    state: string;
    authorizeUrl: string;
    flowKind: "oauth" | "install";
  };
}

async function callback(app: Hono, state: string): Promise<Response> {
  return app.request(
    `/v1/github/oauth/callback?code=temporary-code&state=${encodeURIComponent(
      state,
    )}`,
    { redirect: "manual" },
  );
}

async function connectCredential(
  app: Hono,
  nonce: string,
): Promise<Record<string, unknown>> {
  const started = await startFlow(app, nonce);
  const redirected = await callback(app, started.state);
  expect(redirected.status).toBe(302);
  const exchanged = await app.request("/v1/github/oauth/exchange", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ nonce }),
  });
  expect(exchanged.status).toBe(200);
  return (await exchanged.json()) as Record<string, unknown>;
}

describe("GitHub OAuth desktop scheme", () => {
  it("refuses the retired zeros-beta scheme before touching the database", async () => {
    const app = testApp({} as pg.Pool, { id: randomUUID() } as AuthedUser, {});
    const response = await app.request("/v1/github/oauth/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce: "n".repeat(43), variantKey: "github.com", scheme: "zeros-beta" }),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_input" } });
  });
});

dbDescribe("GitHub App OAuth handoff", () => {
  let pool: pg.Pool;
  let userA: AuthedUser;
  let userB: AuthedUser;
  let calls: FetchCall[];
  let appA: Hono;
  let appB: Hono;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 3 });
    await resetMigratedTestDatabase(pool);
    userA = await ensureUser(pool, {
      provider: "workos",
      providerSubject: randomUUID(),
      email: `github-a-${randomUUID()}@example.com`,
      displayName: "GitHub A",
    });
    userB = await ensureUser(pool, {
      provider: "workos",
      providerSubject: randomUUID(),
      email: `github-b-${randomUUID()}@example.com`,
      displayName: "GitHub B",
    });
    calls = [];
    const dependencies = { fetch: githubFetch(calls) };
    appA = testApp(pool, userA, dependencies);
    appB = testApp(pool, userB, dependencies);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("uses the install URL for the one-trip install + authorization flow", async () => {
    const nonce = "a".repeat(43);
    const started = await startFlow(appA, nonce);
    const url = new URL(started.authorizeUrl);
    expect(url.pathname).toBe("/apps/zeros-test/installations/new");
    expect(url.searchParams.get("state")).toBe(started.state);
    expect(started.state).not.toBe(nonce);
    expect(started.flowKind).toBe("install");
  });

  it("uses direct OAuth when another device already recorded this account's installation", async () => {
    const crossDeviceUser = await ensureUser(pool, {
      provider: "workos",
      providerSubject: randomUUID(),
      email: `github-cross-device-${randomUUID()}@example.com`,
      displayName: "GitHub Cross Device",
    });
    await pool.query(
      `INSERT INTO github_authorizations (
         owner_user_id, app_variant, github_login
       ) VALUES ($1, 'github.com', 'octocat')`,
      [crossDeviceUser.id],
    );
    await pool.query(
      `INSERT INTO github_installations (
         github_installation_id, app_variant, owner_user_id,
         account_login, account_type, target_type
       ) VALUES (
         246810, 'github.com', $1, 'Withso', 'Organization', 'Organization'
       )`,
      [crossDeviceUser.id],
    );
    const crossDeviceApp = testApp(pool, crossDeviceUser, {
      fetch: githubFetch([]),
    });

    // A newly installed desktop has no local credential and therefore asks for
    // an install flow. The account-level server snapshot must override that
    // stale local inference or GitHub renders "Configure" and never completes
    // the user-token callback needed by this Mac.
    const started = await startFlow(
      crossDeviceApp,
      "m".repeat(43),
      true,
    );
    const authorize = new URL(started.authorizeUrl);

    expect(authorize.pathname).toBe("/login/oauth/authorize");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(started.flowKind).toBe("oauth");
  });

  it("uses the install URL when a confirmed-empty desktop explicitly requests recovery", async () => {
    const authorizationOnlyUser = await ensureUser(pool, {
      provider: "workos",
      providerSubject: randomUUID(),
      email: `github-force-install-${randomUUID()}@example.com`,
      displayName: "GitHub Force Install",
    });
    await pool.query(
      `INSERT INTO github_authorizations (
         owner_user_id, app_variant, github_login
       ) VALUES ($1, 'github.com', 'octocat')`,
      [authorizationOnlyUser.id],
    );
    const authorizationOnlyApp = testApp(pool, authorizationOnlyUser, {
      fetch: githubFetch([]),
    });

    const started = await startFlow(
      authorizationOnlyApp,
      "f".repeat(43),
      true,
      true,
    );
    const authorize = new URL(started.authorizeUrl);

    expect(authorize.pathname).toBe("/apps/zeros-test/installations/new");
    expect(authorize.searchParams.get("state")).toBe(started.state);
    expect(started.flowKind).toBe("install");
  });

  it("consumes OAuth state and the desktop handoff exactly once", async () => {
    const nonce = "b".repeat(43);
    const started = await startFlow(appA, nonce);
    const redirected = await callback(appA, started.state);
    expect(redirected.status).toBe(302);
    const location = new URL(redirected.headers.get("location")!);
    expect(location.origin).toBe("https://app.example.test");
    expect(location.pathname).toBe("/github/connected");
    expect(location.search).toBe("");
    const fragment = new URLSearchParams(location.hash.slice(1));
    expect(fragment.get("scheme")).toBe("zeros-dev");
    expect(fragment.get("nonce")).toBe(nonce);

    const replayedState = await callback(appA, started.state);
    expect(replayedState.status).toBe(422);

    const exchange = await appA.request("/v1/github/oauth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce }),
    });
    expect(exchange.status).toBe(200);
    const body = (await exchange.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      accessToken: "initial-access-token",
      refreshToken: "initial-refresh-token",
      login: "octocat",
      variantKey: "github.com",
      installationsComplete: true,
    });
    expect(body).toHaveProperty("expiresAtMs");
    expect(body).toHaveProperty("refreshTokenExpiresAtMs");
    expect(body.refreshBinding).toMatch(
      /^zghrb_v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,
    );
    expect(body.installations).toEqual([
      expect.objectContaining({
        installationId: 987654,
        accountLogin: "acme",
        repositoryCount: 3,
        allRepositories: false,
      }),
    ]);
    expect((await pool.query("SELECT github_user_id,git_author_name FROM github_authorizations WHERE owner_user_id=$1", [userA.id])).rows)
      .toEqual([{ github_user_id: "1234", git_author_name: "Test Member" }]);

    const replayedHandoff = await appA.request("/v1/github/oauth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce }),
    });
    expect(replayedHandoff.status).toBe(404);
  });

  it("shares the desktop App with Personal cloud after Pro and renews the same credential for both", async ({ onTestFinished }) => {
    const user = await ensureUser(pool, {
      provider: "workos", providerSubject: randomUUID(),
      email: `shared-${randomUUID()}@example.test`, displayName: "Personal",
    });
    const personal = await pool.query<{ id: string }>(
      "SELECT id FROM organizations WHERE created_by=$1 AND is_personal", [user.id],
    );
    const org = personal.rows[0]!.id;
    const scope = { organizationId: org, userId: user.id };
    configureCloudPersonal(pool, true);
    onTestFinished(() => configureCloudPersonal(pool, false));
    const store = new CloudGithubConnectionStore(pool, { currentKeyVersion: 1, keys: { 1: Buffer.alloc(32, 5).toString("base64url") } });
    await expect(store.status(scope)).rejects.toMatchObject({ status: 404 });
    await grantTestPro(pool, user.id);
    const remote = githubFetch([]), service = new CloudGithubConnections(store, githubConfig, remote);
    const app = testApp(pool, user, { fetch: remote, cloudGithub: service });
    const post = (route: string, body: unknown) => app.request(`/v1/github/oauth/${route}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const nonce = "shared".repeat(8), started = await startFlow(app, nonce, false);
    expect(new URL(started.authorizeUrl).pathname).toBe("/login/oauth/authorize");
    expect((await callback(app, started.state)).status).toBe(302);
    const exchange = await post("exchange", { nonce, shared: { organizationId: org, expected: await store.fingerprint(scope) } });
    expect(exchange.status).toBe(200);
    const device = await exchange.json() as Record<string, string>;
    expect(device).toMatchObject({ shared: true, login: "octocat", accessToken: "initial-access-token" });
    expect(device.refreshToken).not.toBe("initial-refresh-token");
    expect((await service.access(scope)).material).toMatchObject({ method: "github-app", accessToken: device.accessToken });
    const proof = { refreshToken: device.refreshToken, refreshBinding: device.refreshBinding };
    const rejectedTokenHash = createHash("sha256").update("initial-access-token").digest("hex");
    const rotated = await post("refresh", { ...proof, rejectedTokenHash });
    expect(await rotated.json()).toMatchObject({ accessToken: "rotated-access-token", refreshToken: device.refreshToken });
    expect((await service.access(scope)).material.accessToken).toBe("rotated-access-token");
    await pool.query("DELETE FROM account_entitlements WHERE user_id=$1", [user.id]);
    await expect(service.access(scope)).rejects.toMatchObject({ status: 404 });
    const afterDowngrade = await post("refresh", { ...proof,
      rejectedTokenHash: createHash("sha256").update("rotated-access-token").digest("hex"),
    });
    expect(afterDowngrade.status).toBe(200);
    await expect(service.access(scope)).rejects.toMatchObject({ status: 404 });
    await grantTestPro(pool, user.id);
    await service.connectPat(scope, await store.fingerprint(scope), "synthetic-personal-access-token");
    expect(await (await post("refresh", proof)).json()).toMatchObject({ accessToken: "rotated-access-token" });
    await store.disconnect(scope, await store.fingerprint(scope), "github-app");
    expect((await post("refresh", proof)).status).not.toBe(200);
    expect((await store.status(scope)).selectedMethod).toBe("pat");
  });

  describe("a shared desktop App renewal that fails midway", () => {
    type Override = (url: string, init?: RequestInit) => Response | undefined;
    async function sharedDesktop(onTestFinished: (fn: () => void) => void) {
      const user = await ensureUser(pool, {
        provider: "workos", providerSubject: randomUUID(),
        email: `shared-${randomUUID()}@example.test`, displayName: "Personal",
      });
      const org = (await pool.query<{ id: string }>(
        "SELECT id FROM organizations WHERE created_by=$1 AND is_personal", [user.id])).rows[0]!.id;
      const scope = { organizationId: org, userId: user.id };
      configureCloudPersonal(pool, true);
      onTestFinished(() => configureCloudPersonal(pool, false));
      const store = new CloudGithubConnectionStore(pool, { currentKeyVersion: 1, keys: { 1: Buffer.alloc(32, 5).toString("base64url") } });
      await grantTestPro(pool, user.id);
      const calls: FetchCall[] = [], base = githubFetch(calls), state: { override?: Override } = {};
      const remote = (async (input: string | URL | Request, init?: RequestInit) => {
        const answer = state.override?.(String(input), init);
        if (answer) { calls.push({ url: String(input), init }); return answer; }
        return base(input, init);
      }) as typeof fetch;
      const app = testApp(pool, user, { fetch: remote, cloudGithub: new CloudGithubConnections(store, githubConfig, remote) });
      const post = (route: string, body: unknown) => app.request(`/v1/github/oauth/${route}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const nonce = "shared".repeat(8), started = await startFlow(app, nonce, false);
      expect((await callback(app, started.state)).status).toBe(302);
      const exchange = await post("exchange", { nonce, shared: { organizationId: org, expected: await store.fingerprint(scope) } });
      const device = await exchange.json() as Record<string, string>;
      expect(device).toMatchObject({ shared: true, accessToken: "initial-access-token" });
      const renew = () => post("refresh", { refreshToken: device.refreshToken, refreshBinding: device.refreshBinding,
        rejectedTokenHash: createHash("sha256").update("initial-access-token").digest("hex") });
      const row = async () => (await pool.query<{ version: number; refresh_lease: string | null }>(
        "SELECT version,refresh_lease FROM cloud_github_credentials WHERE org_id=$1 AND method='github-app'", [org])).rows;
      const exchanges = () => calls.filter(call => call.url.endsWith("/login/oauth/access_token")
        && new URLSearchParams(String(call.init?.body ?? "")).get("grant_type") === "refresh_token").length;
      return { user, store, scope, state, renew, row, exchanges };
    }
    const isRefresh = (url: string, init?: RequestInit) => url.endsWith("/login/oauth/access_token")
      && new URLSearchParams(String(init?.body ?? "")).get("grant_type") === "refresh_token";

    it("releases the lease after GitHub refuses the exchange, and the next request renews", async ({ onTestFinished }) => {
      const desktop = await sharedDesktop(onTestFinished);
      desktop.state.override = (url, init) => isRefresh(url, init) ? Response.json({ error: "incorrect_client_credentials" }) : undefined;
      const refused = await desktop.renew();
      expect(refused.status).toBe(503);
      expect(await refused.json()).toMatchObject({ error: { code: "github_oauth_failed" } });
      expect(await desktop.row()).toEqual([{ version: 1, refresh_lease: null }]);
      desktop.state.override = undefined;
      const renewed = await desktop.renew();
      expect(renewed.status).toBe(200);
      expect(await renewed.json()).toMatchObject({ accessToken: "rotated-access-token" });
      expect(await desktop.row()).toEqual([{ version: 2, refresh_lease: null }]);
      expect(desktop.exchanges()).toBe(2);
    });

    it("removes the connection when GitHub refuses its refresh token, and the next request does not wait", async ({ onTestFinished }) => {
      const desktop = await sharedDesktop(onTestFinished);
      desktop.state.override = (url, init) => isRefresh(url, init) ? Response.json({ error: "bad_refresh_token" }) : undefined;
      const refused = await desktop.renew();
      expect(refused.status).toBe(401);
      expect(await refused.json()).toMatchObject({ error: { code: "github_authorization_expired" } });
      expect(await desktop.row()).toEqual([]);
      expect((await pool.query("SELECT action FROM github_audit_log WHERE owner_user_id=$1 AND action='github.cloud_credential.expired'",
        [desktop.user.id])).rowCount).toBe(1);
      const next = await desktop.renew();
      expect(next.status).toBe(409);
      expect(await next.json()).toMatchObject({ error: { code: "github_connection_required" } });
      expect(desktop.exchanges()).toBe(1);
    });

    it("keeps the rotated pair when the account read fails, and the next request returns it", async ({ onTestFinished }) => {
      const desktop = await sharedDesktop(onTestFinished);
      let userReads = 0;
      desktop.state.override = url => url.endsWith("/user") && userReads++ === 0 ? new Response(null, { status: 503 }) : undefined;
      const failed = await desktop.renew();
      expect(failed.status).toBe(503);
      expect(await desktop.row()).toEqual([{ version: 2, refresh_lease: null }]);
      const next = await desktop.renew();
      expect(next.status).toBe(200);
      expect(await next.json()).toMatchObject({ accessToken: "rotated-access-token", expiresAtMs: expect.any(Number) });
      expect(await desktop.row()).toEqual([{ version: 2, refresh_lease: null }]);
      expect(desktop.exchanges()).toBe(1);
    });
  });

  it("keeps Cloud's selected method when a shared exchange asks to", async ({ onTestFinished }) => {
    const user = await ensureUser(pool, {
      provider: "workos", providerSubject: randomUUID(),
      email: `keep-${randomUUID()}@example.test`, displayName: "Personal",
    });
    const org = (await pool.query<{ id: string }>("SELECT id FROM organizations WHERE created_by=$1 AND is_personal", [user.id])).rows[0]!.id;
    const scope = { organizationId: org, userId: user.id };
    configureCloudPersonal(pool, true);
    onTestFinished(() => configureCloudPersonal(pool, false));
    await grantTestPro(pool, user.id);
    const store = new CloudGithubConnectionStore(pool, { currentKeyVersion: 1, keys: { 1: Buffer.alloc(32, 5).toString("base64url") } });
    const remote = githubFetch([]), service = new CloudGithubConnections(store, githubConfig, remote);
    await service.connectPat(scope, await store.fingerprint(scope), "synthetic-personal-access-token");
    const app = testApp(pool, user, { fetch: remote, cloudGithub: service });
    const nonce = "keepsel".repeat(7).slice(0, 48), started = await startFlow(app, nonce, false);
    expect((await callback(app, started.state)).status).toBe(302);
    const exchange = await app.request("/v1/github/oauth/exchange", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce, shared: { organizationId: org, expected: await store.fingerprint(scope), keepSelection: true } }),
    });
    expect(exchange.status).toBe(200);
    const status = await store.status(scope);
    expect(status.selectedMethod).toBe("pat");
    expect(status.methods["github-app"].configured).toBe(true);
  });

  it("rejects a pending shared App exchange after disconnecting an empty Cloud slot", async () => {
    const user = await ensureUser(pool, {
      provider: "workos", providerSubject: randomUUID(),
      email: `pending-${randomUUID()}@example.test`, displayName: "Owner",
    });
    const organizationId = randomUUID();
    const scope = { organizationId, userId: user.id };
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Org',$3,false,true)",
      [organizationId, `pending-${organizationId}`, user.id]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [organizationId, user.id]);
    const store = new CloudGithubConnectionStore(pool, { currentKeyVersion: 1, keys: { 1: Buffer.alloc(32, 5).toString("base64url") } });
    const provider = githubFetch([]);
    const remote = vi.fn(provider);
    const app = testApp(pool, user, { fetch: remote, cloudGithub: new CloudGithubConnections(store, githubConfig, remote) });
    const nonce = randomUUID().repeat(2);
    const started = await startFlow(app, nonce, false);
    expect((await callback(app, started.state)).status).toBe(302);
    const before = await store.status(scope);
    expect(before.methods["github-app"].configured).toBe(false);
    // Disconnect during the exchange's GitHub identity read, before the database save.
    remote.mockImplementationOnce(async (url, init) => {
      expect(String(url)).toMatch(/\/user$/);
      await store.disconnect(scope, before.generation, "github-app");
      return provider(url, init);
    });
    const result = await app.request("/v1/github/oauth/exchange", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce, shared: { organizationId, expected: before.generation } }),
    });
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ error: { code: "github_authorization_changed" } });
    const after = await store.status(scope);
    expect(after.generation).not.toBe(before.generation);
    expect(after.methods["github-app"].configured).toBe(false);
    expect(after.selectedMethod).toBeNull();
  });

  it("lets two Zeros accounts authorize the same installed GitHub account with independent access", async () => {
    const org = randomUUID(), calls: FetchCall[] = [], provider = githubFetch(calls);
    const liveRefresh = new Set<string>();
    let sequence = 0;
    const remote: typeof fetch = async (input, init) => {
      const reply = await provider(input, init);
      if (!String(input).endsWith("/login/oauth/access_token")) return reply;
      const form = new URLSearchParams(String(init?.body ?? ""));
      if (form.has("refresh_token") && !liveRefresh.delete(form.get("refresh_token")!))
        return Response.json({ error: "bad_refresh_token" });
      const suffix = ++sequence;
      liveRefresh.add(`refresh-${suffix}`);
      return Response.json({ ...await reply.json(), access_token: `access-${suffix}`, refresh_token: `refresh-${suffix}` });
    };
    const store = new CloudGithubConnectionStore(pool, { currentKeyVersion: 1, keys: { 1: Buffer.alloc(32, 7).toString("base64url") } });
    const cloudGithub = new CloudGithubConnections(store, githubConfig, remote);
    const users = await Promise.all(["owner", "member"].map(name => ensureUser(pool, {
      provider: "workos", providerSubject: randomUUID(), email: `${name}-${randomUUID()}@example.test`, displayName: name,
    })));
    const members = users.map(user => ({
      app: testApp(pool, user, { fetch: remote, cloudGithub }), scope: { organizationId: org, userId: user.id },
    }));
    const [first, second] = members as [typeof members[number], typeof members[number]];
    const post = (app: Hono, route: string, body: unknown) => app.request(`/v1/github/oauth/${route}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Org',$3,false,true)",
      [org, `same-github-${org}`, first.scope.userId]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, first.scope.userId]);
    await expect(store.status(second.scope)).rejects.toMatchObject({ status: 404 });
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [org, second.scope.userId]);
    const connect = async ({ app, scope }: typeof first) => {
      const nonce = randomUUID().repeat(2), started = await startFlow(app, nonce, false);
      expect(new URL(started.authorizeUrl).pathname).toBe("/login/oauth/authorize");
      expect((await callback(app, started.state)).status).toBe(302);
      const res = await post(app, "exchange", { nonce, shared: { organizationId: org, expected: await store.fingerprint(scope) } });
      expect(res.status).toBe(200);
      const { accessToken, refreshToken, refreshBinding } = await res.json() as Record<string, string>;
      return { accessToken, refreshToken, refreshBinding };
    };
    const grantA = await connect(first);
    expect((await store.status(second.scope)).selectedMethod).toBeNull();
    const grantB = await connect(second);
    const rotate = async (app: Hono, grant: typeof grantA) => {
      const rejectedTokenHash = createHash("sha256").update(grant.accessToken!).digest("hex");
      const reply = await post(app, "refresh", { ...grant, rejectedTokenHash });
      expect(reply.status).toBe(200);
      return await reply.json() as typeof grantA;
    };
    expect(grantA.accessToken).not.toBe(grantB.accessToken);
    expect((await rotate(first.app, grantA)).accessToken).toBe("access-3");
    expect(liveRefresh.has("refresh-2")).toBe(true);
    expect((await store.selectedIdentity(first.scope))?.identity).toEqual((await store.selectedIdentity(second.scope))?.identity);
    const installation = await pool.query("SELECT owner_user_id FROM github_installations WHERE github_installation_id=987654 AND owner_user_id=ANY($1::uuid[])", [users.map(user => user.id)]);
    expect(installation.rows).toHaveLength(2);
    expect((await post(second.app, "refresh", grantA)).status).toBe(401);
    await store.disconnect(first.scope, await store.fingerprint(first.scope), "github-app");
    expect((await post(first.app, "revoke", grantA)).status).toBe(200);
    expect(calls.some(call => call.init?.method === "DELETE")).toBe(false);
    expect((await rotate(second.app, grantB)).accessToken).toBe("access-4");
    expect(liveRefresh.has("refresh-3")).toBe(true);
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [org, second.scope.userId]);
    expect((await post(second.app, "refresh", grantB)).status).toBe(404);
  });

  it("binds the handoff to the Zeros account that started it", async () => {
    const nonce = "c".repeat(43);
    const started = await startFlow(appA, nonce);
    expect((await callback(appA, started.state)).status).toBe(302);

    const stolen = await appB.request("/v1/github/oauth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce }),
    });
    expect(stolen.status).toBe(404);

    const owner = await appA.request("/v1/github/oauth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce }),
    });
    expect(owner.status).toBe(200);
  });

  it("uses S256 PKCE for the direct authorization reconnect flow", async () => {
    calls.length = 0;
    const nonce = "d".repeat(43);
    const started = await startFlow(appA, nonce, false);
    const authorize = new URL(started.authorizeUrl);
    expect(started.flowKind).toBe("oauth");
    expect(authorize.pathname).toBe("/login/oauth/authorize");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("code_challenge")).toMatch(
      /^[A-Za-z0-9_-]{43}$/,
    );

    expect((await callback(appA, started.state)).status).toBe(302);
    const exchangeCall = calls.find((call) =>
      call.url.endsWith("/login/oauth/access_token"),
    );
    const form = new URLSearchParams(String(exchangeCall?.init?.body ?? ""));
    expect(form.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(form.get("code_verifier")).not.toBe(
      authorize.searchParams.get("code_challenge"),
    );
  });

  it("re-checks installations with the bound GitHub account only", async () => {
    const refreshed = await appA.request("/v1/github/installations/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accessToken: "current-access-token" }),
    });
    expect(refreshed.status).toBe(200);
    expect((await pool.query("SELECT github_user_id,git_author_name FROM github_authorizations WHERE owner_user_id=$1", [userA.id])).rows)
      .toEqual([{ github_user_id: "1234", git_author_name: "Test Member" }]);
    expect(await refreshed.json()).toMatchObject({
      login: "octocat",
      complete: true,
      installations: [
        {
          installationId: 987654,
          accountLogin: "acme",
          repositoryCount: 3,
        },
      ],
    });

    // A recycled login must not silently replace the connected account.
    await pool.query("UPDATE github_authorizations SET github_user_id=5678 WHERE owner_user_id=$1", [userA.id]);
    const replacedAccount = await appA.request("/v1/github/installations/refresh", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ accessToken: "current-access-token" }),
    });
    expect(replacedAccount.status).toBe(403);
    expect((await pool.query("SELECT github_user_id FROM github_authorizations WHERE owner_user_id=$1", [userA.id])).rows[0]?.github_user_id).toBe("5678");
    await pool.query("UPDATE github_authorizations SET github_user_id=1234 WHERE owner_user_id=$1", [userA.id]);

    // A Zeros account with no GitHub authorization at all is NOT a mismatch:
    // reporting it as one left the desktop's Settings row stuck on
    // "unavailable" forever, because a mismatch has no recovery path while
    // github_authorization_expired drives the reconnect flow.
    const noAuthorization = await appB.request(
      "/v1/github/installations/refresh",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accessToken: "current-access-token" }),
      },
    );
    expect(noAuthorization.status).toBe(401);
    expect(await noAuthorization.json()).toMatchObject({
      error: { code: "github_authorization_expired" },
    });

    await pool.query("UPDATE github_authorizations SET github_login='old-name' WHERE owner_user_id=$1", [userA.id]);
    const renamed = await appA.request("/v1/github/installations/refresh", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ accessToken: "current-access-token" }),
    });
    expect(renamed.status).toBe(200);
    expect((await pool.query("SELECT github_login FROM github_authorizations WHERE owner_user_id=$1", [userA.id])).rows[0]?.github_login).toBe("octocat");

    // Older rows without an ID still require login evidence before binding it.
    await pool.query(
      "UPDATE github_authorizations SET github_login='someone-else', github_user_id=NULL WHERE owner_user_id=$1",
      [userA.id],
    );
    const wrongGithubAccount = await appA.request(
      "/v1/github/installations/refresh",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accessToken: "current-access-token" }),
      },
    );
    expect(wrongGithubAccount.status).toBe(403);
    expect(await wrongGithubAccount.json()).toMatchObject({
      error: { code: "github_account_mismatch" },
    });
    await pool.query(
      `UPDATE github_authorizations SET github_login = 'octocat', github_user_id = 1234
       WHERE owner_user_id = $1`,
      [userA.id],
    );
  });

  it("mints a short-lived, repository-scoped cloud installation token for its owner only", async () => {
    const before = calls.length;
    const response = await appA.request(
      "/v1/github/installations/987654/token",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repositories: ["zeros"] }),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      method: "github-app",
      accessToken: "ghs_cloud-installation-working-copy",
      gitHost: "github.com",
      gitHttpUsername: "x-access-token",
      variantKey: "github.com",
      ownerSubjectSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const mint = calls.slice(before).find((call) =>
      call.url.endsWith("/app/installations/987654/access_tokens"),
    );
    expect(mint?.init?.headers).toMatchObject({
      accept: "application/vnd.github+json",
      "x-github-api-version": "2026-03-10",
    });
    expect(String((mint?.init?.headers as Record<string, string>).authorization)).toMatch(
      /^Bearer eyJ/,
    );
    expect(JSON.parse(String(mint?.init?.body))).toEqual({
      repositories: ["zeros"],
      permissions: { metadata: "read" },
    });
    expect(calls.slice(before).filter(call => call.url.endsWith("/access_tokens")).map(call => JSON.parse(String(call.init?.body)))).toContainEqual({
      repositories: ["zeros"], permissions: { metadata: "read", contents: "read", pull_requests: "read" },
    });

    const foreignCalls = calls.length;
    const foreign = await appB.request(
      "/v1/github/installations/987654/token",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repositories: ["zeros"] }) },
    );
    expect(foreign.status).toBe(404);
    expect(calls).toHaveLength(foreignCalls);
  });

  it("never mints installation-wide authority from an omitted repository list", async () => {
    const before = calls.length;
    const response = await appA.request("/v1/github/installations/987654/token", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    expect(response.status).toBe(422);
    expect(calls).toHaveLength(before);
  });

  it("checks the connected human before releasing installation authority", async () => {
    await connectCredential(appA, "permission".repeat(5));
    const original = githubFetch(calls);
    const app = testApp(pool, userA, { fetch: async (input, init) => {
      if (String(input).includes("/collaborators/")) return Response.json({ permission: "none", user: { id: 1234, login: "octocat" } });
      return original(input, init);
    } });
    const response = await app.request("/v1/github/installations/987654/token", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repositories: ["zeros"] }),
    });
    expect(response.status).toBe(403);
    expect(JSON.stringify(await response.json())).not.toContain("ghs_");
  });

  // Enumerating installations costs up to 60 outbound GitHub calls. Doing that
  // before confirming the token belongs to this Zeros account turned the route
  // into a token-validity oracle paid for with our IP reputation.
  it("verifies the bound account before enumerating installations", async () => {
    const before = calls.length;
    const response = await appB.request("/v1/github/installations/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accessToken: "current-access-token" }),
    });

    expect(response.status).toBe(401);
    const attempted = calls.slice(before).map((call) => call.url);
    expect(attempted.filter((url) => url.endsWith("/user"))).toHaveLength(1);
    expect(
      attempted.filter((url) => url.includes("/user/installations")),
    ).toHaveLength(0);
  });

  it("rotates refresh tokens and revokes without exposing the client secret in a response", async () => {
    const current = await connectCredential(appA, "e".repeat(43));
    const tokenCallsBeforeRejections = calls.filter((call) =>
      call.url.endsWith("/login/oauth/access_token"),
    ).length;
    const stolenBinding = await appB.request("/v1/github/oauth/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        refreshToken: current.refreshToken,
        refreshBinding: current.refreshBinding,
      }),
    });
    expect(stolenBinding.status).toBe(401);

    const mismatchedToken = await appA.request("/v1/github/oauth/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        refreshToken: "another-refresh-token",
        refreshBinding: current.refreshBinding,
      }),
    });
    expect(mismatchedToken.status).toBe(401);
    expect(
      calls.filter((call) => call.url.endsWith("/login/oauth/access_token")),
    ).toHaveLength(tokenCallsBeforeRejections);

    const refreshed = await appA.request("/v1/github/oauth/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        refreshToken: current.refreshToken,
        refreshBinding: current.refreshBinding,
      }),
    });
    expect(refreshed.status).toBe(200);
    const refreshBody = (await refreshed.json()) as Record<string, unknown>;
    expect(refreshBody).toMatchObject({
      accessToken: "rotated-access-token",
      refreshToken: "rotated-refresh-token",
      refreshBinding: expect.stringMatching(
        /^zghrb_v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,
      ),
    });
    expect(JSON.stringify(refreshBody)).not.toContain(
      githubConfig.clientSecret,
    );

    const revoked = await appA.request("/v1/github/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        accessToken: current.accessToken,
        refreshToken: current.refreshToken,
        refreshBinding: current.refreshBinding,
      }),
    });
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({
      revoked: true,
      remotelyRevoked: true,
    });

    // Idempotent: a retry must not send GitHub a second authenticated revoke or
    // append a duplicate audit row for a grant this backend no longer holds.
    const revokeCallsAfterFirst = calls.filter(
      (call) =>
        call.url.includes("/applications/") && call.url.endsWith("/token"),
    ).length;
    const replayed = await appA.request("/v1/github/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        accessToken: current.accessToken,
        refreshToken: current.refreshToken,
        refreshBinding: current.refreshBinding,
      }),
    });
    expect(replayed.status).toBe(200);
    expect(await replayed.json()).toEqual({
      revoked: true,
      remotelyRevoked: false,
    });
    expect(
      calls.filter(
        (call) =>
          call.url.includes("/applications/") && call.url.endsWith("/token"),
      ),
    ).toHaveLength(revokeCallsAfterFirst);
  });

  // Rotating either secret must not ask anyone to reconnect: a binding keeps
  // verifying under the key that signed it, and its next refresh moves it to
  // the current key. Only removing that key retires the bindings it signed.
  it("rotates the refresh-binding key and the client secret without invalidating bindings", async () => {
    const connected = await connectCredential(appA, "rotation".repeat(6));
    const payloadOf = (binding: unknown) => JSON.parse(
      Buffer.from(String(binding).split(".")[1]!, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    const sign = (payload: Record<string, unknown>, secret: string) => {
      const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
      const signature = createHmac("sha256", secret)
        .update("zeros-github-refresh-binding.v1\0", "utf8").update(encoded, "utf8").digest("base64url");
      return `zghrb_v1.${encoded}.${signature}`;
    };
    const refresh = (config: GithubBackendConfig, refreshToken: unknown, refreshBinding: unknown) =>
      testApp(pool, userA, { fetch: githubFetch(calls) }, config).request("/v1/github/oauth/refresh", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refreshToken, refreshBinding }),
      });
    expect(payloadOf(connected.refreshBinding)).toMatchObject({ k: 1 });
    // Bindings issued before the keyring carry no version.
    const { k: _version, ...unversioned } = payloadOf(connected.refreshBinding);
    const legacy = sign(unversioned, "test-binding-secret");

    const newClientSecret = { ...githubConfig, clientSecret: "rotated-client-secret" };
    expect((await refresh(newClientSecret, connected.refreshToken, connected.refreshBinding)).status).toBe(200);

    const rotated: GithubBackendConfig = {
      ...githubConfig,
      refreshBindingKeys: { 1: "test-binding-secret", 2: "rotated-binding-secret" },
      currentRefreshBindingKeyVersion: 2,
    };
    expect((await refresh(rotated, connected.refreshToken, legacy)).status).toBe(200);
    // A version selects exactly one key; it cannot borrow another's signature.
    expect((await refresh(rotated, connected.refreshToken, sign({ ...unversioned, k: 2 }, "test-binding-secret"))).status).toBe(401);
    expect((await refresh(rotated, connected.refreshToken, sign({ ...unversioned, k: 3 }, "test-binding-secret"))).status).toBe(401);
    const moved = await refresh(rotated, connected.refreshToken, connected.refreshBinding);
    expect(moved.status).toBe(200);
    const next = (await moved.json()) as Record<string, unknown>;
    expect(payloadOf(next.refreshBinding)).toMatchObject({ k: 2 });

    const retired = { ...rotated, refreshBindingKeys: { 2: "rotated-binding-secret" } };
    expect((await refresh(retired, next.refreshToken, next.refreshBinding)).status).toBe(200);
    for (const binding of [connected.refreshBinding, legacy]) {
      const stale = await refresh(retired, connected.refreshToken, binding);
      expect(stale.status).toBe(401);
      expect(await stale.json()).toMatchObject({ error: { code: "github_binding_invalid" } });
    }
  });

  // The refresh binding is stateless, so without a row check a leaked or
  // backed-up (refreshToken, refreshBinding) pair would keep minting fresh
  // access tokens for months after the user clicked Disconnect — GitHub's
  // /applications/{id}/token revocation only kills the one access token.
  it("does not revive an old refresh or disconnect binding after reconnect", async () => {
    const old = await connectCredential(appA, "old".repeat(15));
    const current = await connectCredential(appA, "new".repeat(15));
    const before = calls.length;
    const refresh = await appA.request("/v1/github/oauth/refresh", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ refreshToken: old.refreshToken, refreshBinding: old.refreshBinding }),
    });
    expect(refresh.status).toBe(401);
    const disconnect = await appA.request("/v1/github/oauth/revoke", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(old),
    });
    expect(disconnect.status).toBe(200);
    expect(calls).toHaveLength(before);
    const live = await appA.request("/v1/github/oauth/refresh", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ refreshToken: current.refreshToken, refreshBinding: current.refreshBinding }),
    });
    expect(live.status).toBe(200);
  });

  it("does not let a disconnect delayed by GitHub erase a reconnect", async () => {
    const old = await connectCredential(appA, "delay".repeat(9));
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = githubFetch(calls);
    const app = testApp(pool, userA, { fetch: async (input, init) => {
      if (String(input).endsWith("/token") && init?.method === "DELETE") { entered(); await gate; }
      return original(input, init);
    } });
    const pending = app.request("/v1/github/oauth/revoke", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(old),
    });
    await waiting;
    const current = await connectCredential(appA, "later".repeat(9));
    release();
    expect((await pending).status).toBe(200);
    const live = await appA.request("/v1/github/oauth/refresh", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ refreshToken: current.refreshToken, refreshBinding: current.refreshBinding }),
    });
    expect(live.status).toBe(200);
  });

  it("stops minting tokens for a refresh pair whose authorization was revoked", async () => {
    const current = await connectCredential(appA, "1".repeat(43));
    const revoked = await appA.request("/v1/github/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        accessToken: current.accessToken,
        refreshToken: current.refreshToken,
        refreshBinding: current.refreshBinding,
      }),
    });
    expect(revoked.status).toBe(200);

    const tokenCallsBeforeReplay = calls.filter((call) =>
      call.url.endsWith("/login/oauth/access_token"),
    ).length;
    const replayed = await appA.request("/v1/github/oauth/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        refreshToken: current.refreshToken,
        refreshBinding: current.refreshBinding,
      }),
    });

    expect(replayed.status).toBe(401);
    expect(await replayed.json()).toMatchObject({
      error: { code: "github_authorization_expired" },
    });
    // Rejected before the rotation, so no token was consumed at GitHub.
    expect(
      calls.filter((call) => call.url.endsWith("/login/oauth/access_token")),
    ).toHaveLength(tokenCallsBeforeReplay);
  });

  // The `code` is single-use and the callback has already spent it, so failing
  // the whole connect on a cosmetic listing error abandoned a live ~6-month
  // refresh token with no row, no audit entry, and nothing able to revoke it.
  it("completes a connect whose installation inventory is unavailable", async () => {
    const nonce = "i".repeat(43);
    const flaky = testApp(pool, userA, {
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : String(input);
        if (url.includes("/user/installations")) {
          return Response.json({ message: "server error" }, { status: 500 });
        }
        return githubFetch([])(input as never, init as never);
      }) as typeof fetch,
    });

    const started = await startFlow(flaky, nonce);
    const redirected = await callback(flaky, started.state);
    expect(redirected.status).toBe(302);
    // No `error=` in the fragment: the authorization really did complete.
    expect(redirected.headers.get("location")).not.toContain("error=");

    const exchanged = await flaky.request("/v1/github/oauth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce }),
    });
    expect(exchanged.status).toBe(200);
    const body = (await exchanged.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      login: "octocat",
      accessToken: "initial-access-token",
      // Honest about what is unknown, so the desktop does not report 0 apps.
      installationsComplete: false,
      installations: [],
    });

    const recorded = await pool.query(
      `SELECT github_login FROM github_authorizations WHERE owner_user_id = $1`,
      [userA.id],
    );
    expect(recorded.rows[0]?.github_login).toBe("octocat");
  });

  // Only nonce_hash is stored, so the sealed columns are undecryptable from a
  // WAL segment, a PITR restore, or the nightly off-platform dump.
  it("never writes a usable GitHub token into Postgres", async () => {
    const nonce = "s".repeat(43);
    const started = await startFlow(appA, nonce);
    expect((await callback(appA, started.state)).status).toBe(302);

    const stored = await pool.query<{
      access_token_sealed: Buffer;
      refresh_token_sealed: Buffer;
    }>(
      `SELECT access_token_sealed, refresh_token_sealed
       FROM github_oauth_handoffs WHERE owner_user_id = $1`,
      [userA.id],
    );
    const bytes = Buffer.concat(
      stored.rows.flatMap((row) => [
        row.access_token_sealed,
        row.refresh_token_sealed,
      ]),
    ).toString("latin1");
    expect(bytes).not.toContain("initial-access-token");
    expect(bytes).not.toContain("initial-refresh-token");

    // …and the desktop still gets the plaintext pair back for its nonce.
    const exchanged = await appA.request("/v1/github/oauth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce }),
    });
    expect(await exchanged.json()).toMatchObject({
      accessToken: "initial-access-token",
      refreshToken: "initial-refresh-token",
    });
  });

  it("does not classify a backend client-secret misconfiguration as a revoked user grant", async () => {
    const current = await connectCredential(appA, "f".repeat(43));
    const misconfigured = testApp(pool, userA, {
      fetch: (async () =>
        Response.json({
          error: "incorrect_client_credentials",
          error_description: "The client secret is invalid.",
        })) as typeof fetch,
    });
    const response = await misconfigured.request("/v1/github/oauth/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        refreshToken: current.refreshToken,
        refreshBinding: current.refreshBinding,
      }),
    });

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: { code: "github_oauth_failed" },
    });
  });

  it("does not log private database details when an OAuth callback cannot persist", async () => {
    const started = await startFlow(appA, "p".repeat(43));
    const sentinel = "private-callback-database-value";
    const failedPool = {
      connect: vi.fn().mockImplementationOnce(() => pool.connect())
        .mockRejectedValue(Object.assign(new Error(sentinel), { code: "23505", detail: sentinel })),
    } as unknown as pg.Pool;
    const failed = testApp(failedPool, userA, { fetch: githubFetch([]) });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await callback(failed, started.state);
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toContain("github_unavailable");
      expect(log).toHaveBeenCalledExactlyOnceWith("[github] oauth callback failed (reported as github_unavailable): internal");
      expect(JSON.stringify(log.mock.calls)).not.toContain(sentinel);
    } finally { log.mockRestore(); }
  });

  it("physically removes expired token handoffs instead of only hiding them", async () => {
    const nonceHash = Buffer.alloc(32, 7);
    await pool.query(
      `INSERT INTO github_oauth_handoffs (
         nonce_hash, owner_user_id, app_variant, access_token_sealed,
         access_token_expires_at, refresh_token_sealed,
         refresh_token_expires_at, login, installations,
         installations_complete, expires_at
       ) VALUES (
         $1, $2, 'github.com', '\\x0a'::bytea, now() + interval '1 hour',
         '\\x0b'::bytea, now() + interval '6 months', 'octocat',
         '[]'::jsonb, true, now() - interval '1 minute'
       )`,
      [nonceHash, userA.id],
    );

    await cleanupExpiredGithubOauth(pool);

    const retained = await pool.query(
      `SELECT 1 FROM github_oauth_handoffs WHERE nonce_hash = $1`,
      [nonceHash],
    );
    expect(retained.rowCount).toBe(0);
  });
});

dbDescribe("organization GitHub source authorization", () => {
  let pool: pg.Pool;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 3 });
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    await runMigrations(pool);
  });
  afterAll(async () => { await pool.end(); });

  async function fixture(options: { membership?: string; afterSource?: (user: AuthedUser) => Promise<void> } = {}) {
    const user = await ensureUser(pool, { provider: "workos", providerSubject: randomUUID(), email: `${randomUUID()}@example.test`, displayName: "Source owner" });
    const org = randomUUID(), calls: FetchCall[] = [];
    await withSystemTx(pool, async tx => {
      await tx.query("INSERT INTO organizations(id,slug,name,created_by) VALUES($1,$2,'Source organization',$3)", [org, `source-${org}`, user.id]);
      await tx.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org,user.id]);
      await tx.query("INSERT INTO github_authorizations(owner_user_id,app_variant,github_login) VALUES($1,'github.com','octocat')", [user.id]);
    });
    const repository = { id: 123, name: "example", owner: { login: "acme" }, default_branch: "main", private: true, archived: false };
    const fallback = githubFetch(calls);
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/user/memberships/orgs/")) {
        calls.push({url,init});
        return Response.json({ state: options.membership ?? "active", organization: { login: "acme" } });
      }
      if (url.includes("/user/installations/987654/repositories")) {
        calls.push({url,init});
        return Response.json({ repositories: [repository, {...repository,id:124,name:"archived",archived:true}] });
      }
      if (url.endsWith("/repos/acme/example")) {
        calls.push({url,init});
        await options.afterSource?.(user);
        return Response.json(repository);
      }
      return fallback(input,init);
    };
    const app = testApp(pool,user,{fetch:fetchImpl});
    const request = (body: Record<string,unknown>) => app.request("/v1/github/cloud", { method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({organizationId:org,accessToken:"synthetic-user-token",...body}) });
    const catalog = await request({action:"catalog"});
    expect(catalog.status).toBe(200);
    expect(catalog.headers.get("cache-control")).toBe("no-store");
    const entry = (await catalog.json()).installations[0];
    expect(entry).toMatchObject({accountLogin:"acme",connected:false});
    return {user,org,request,entry,calls};
  }

  it("withdraws immutable MCP admission when an older writer renews only its mutable name", async () => {
    const f = await fixture();
    expect((await f.request({ action: "connect", installationId: f.entry.id })).status).toBe(200);
    expect((await f.request({ action: "repositories", installationId: f.entry.id, page: 1 })).status).toBe(200);
    expect(await mcpRepositoryCatalog(pool)(f.org, f.user.id)).toMatchObject([{ repositoryId: "123" }]);
    // The preceding API version renews the name's expiry without supplying a
    // repository ID. Its new observation must not renew an earlier ID proof.
    await pool.query("UPDATE organization_mcp_repositories SET expires_at=expires_at+interval '1 second' WHERE org_id=$1 AND owner_user_id=$2", [f.org, f.user.id]);
    expect(await mcpRepositoryCatalog(pool)(f.org, f.user.id)).toEqual([{ repository: "acme/example", defaultBranch: "main", repositoryId: null }]);
  });

  it("connects only the acting member and returns repositories after checking current authority", async () => {
    const f = await fixture();
    expect((await f.request({action:"connect",installationId:f.entry.id})).status).toBe(200);
    const repos = await f.request({action:"repositories",installationId:f.entry.id,page:1});
    expect(await repos.json()).toEqual({repositories:[{id:"123",owner:"acme",name:"example",defaultBranch:"main",private:true}],nextPage:null});
    const source = await f.request({action:"source",owner:"acme",repository:"example"});
    expect(await source.json()).toMatchObject({installationId:f.entry.id,repository:{id:"123"}});
    const connection = await withSystemTx(pool, tx => tx.query("SELECT installation_id FROM cloud_github_connections WHERE org_id=$1 AND owner_user_id=$2", [f.org, f.user.id]));
    expect(connection.rows).toEqual([{ installation_id: f.entry.id }]);
    // The MCP project catalog uses the user's verified installation view,
    // independently of any Cloud Computer build or installation-wide token.
    expect(await mcpRepositoryCatalog(pool)(f.org, f.user.id)).toEqual([{ repository: "acme/example", defaultBranch: "main", repositoryId: "123" }]);
    expect(f.calls.some(call=>call.url.includes("/access_tokens"))).toBe(false);
    const before = f.calls.length;
    const denied = await f.request({action:"source",organizationId:randomUUID(),owner:"acme",repository:"example"});
    expect(denied.status).toBe(404);
    expect(f.calls).toHaveLength(before);
    expect((await f.request({action:"disconnect",installationId:f.entry.id,accessToken:undefined})).status).toBe(200);
    expect((await pool.query("SELECT 1 FROM cloud_github_connections WHERE org_id=$1",[f.org])).rowCount).toBe(0);
    expect(await mcpRepositoryCatalog(pool)(f.org, f.user.id)).toEqual([]);
    expect((await pool.query("SELECT 1 FROM organization_mcp_repositories WHERE org_id=$1",[f.org])).rowCount).toBe(0);
  });

  it("rejects an accessible GitHub installation when the person is not an active organization member", async () => {
    const f = await fixture({membership:"pending"});
    const response = await f.request({action:"connect",installationId:f.entry.id});
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({error:{code:"github_cloud_membership_required"}});
    expect((await pool.query("SELECT 1 FROM cloud_github_connections WHERE org_id=$1",[f.org])).rowCount).toBe(0);
  });

  it("rejects a source result after the account authority changes during GitHub I/O", async () => {
    const f = await fixture({afterSource: async user => {
      await pool.query("UPDATE users SET auth_revision=auth_revision+1 WHERE id=$1",[user.id]);
    }});
    const response = await f.request({action:"source",owner:"acme",repository:"example"});
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({error:{code:"github_authorization_changed"}});
    expect((await pool.query("SELECT 1 FROM cloud_github_connections WHERE org_id=$1",[f.org])).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM organization_mcp_repositories WHERE org_id=$1",[f.org])).rowCount).toBe(0);
  });

  it("withdraws MCP repository choices after proof expiry, suspension and actor revision changes", async () => {
    const f = await fixture();
    const populate = () => f.request({ action: "repositories", installationId: f.entry.id, page: 1 });
    expect((await populate()).status).toBe(200);
    await pool.query("UPDATE organization_mcp_repositories SET expires_at=clock_timestamp()-interval '1 second' WHERE org_id=$1", [f.org]);
    expect(await mcpRepositoryCatalog(pool)(f.org, f.user.id)).toEqual([]);
    expect((await populate()).status).toBe(200);
    await pool.query("UPDATE github_installations SET suspended_at=clock_timestamp() WHERE id=$1", [f.entry.id]);
    expect(await mcpRepositoryCatalog(pool)(f.org, f.user.id)).toEqual([]);
    await pool.query("UPDATE github_installations SET suspended_at=NULL WHERE id=$1", [f.entry.id]);
    await pool.query("UPDATE users SET auth_revision=auth_revision+1 WHERE id=$1", [f.user.id]);
    expect(await mcpRepositoryCatalog(pool)(f.org, f.user.id)).toEqual([]);
    expect(await mcpRepositoryCatalog(pool)(f.org, randomUUID())).toEqual([]);
  });
});

type FakeGithubPerson = { id: number; login: string };
/** GitHub with rotating refresh tokens: each refresh token works once, and every mint is distinct. */
function accountGithub() {
  const calls: FetchCall[] = [];
  const people: Record<string, FakeGithubPerson> = { octocat: { id: 1234, login: "octocat" }, hubot: { id: 5678, login: "hubot" } };
  const access = new Map<string, FakeGithubPerson>(), refresh = new Map<string, FakeGithubPerson>(), revoked = new Set<string>();
  let serial = 0, refreshFailure: string | null = null, offline = false;
  // Runs once, while GitHub is answering the next refresh or code grant.
  let during: { grant: "refresh" | "code"; run: () => Promise<unknown> } | null = null;
  const mint = (person: FakeGithubPerson) => {
    serial += 1;
    const pair = { access_token: `ghu_account_${serial}`, refresh_token: `ghr_account_${serial}` };
    access.set(pair.access_token, person);
    refresh.set(pair.refresh_token, person);
    return Response.json({ ...pair, expires_in: 28_800, refresh_token_expires_in: 15_897_600, token_type: "bearer" });
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    if (offline) throw new TypeError("fetch failed");
    if (url.endsWith("/login/oauth/access_token")) {
      const form = new URLSearchParams(String(init?.body ?? ""));
      const grant = form.get("grant_type") === "refresh_token" ? "refresh" : "code";
      if (during?.grant === grant) {
        const hook = during;
        during = null;
        await hook.run();
      }
      if (grant === "refresh") {
        if (refreshFailure) return Response.json({ error: refreshFailure });
        const person = refresh.get(form.get("refresh_token") ?? "");
        if (!person) return Response.json({ error: "bad_refresh_token" });
        refresh.delete(form.get("refresh_token")!);
        return mint(person);
      }
      return mint(people[(form.get("code") ?? "").replace(/^code-/, "")] ?? people.octocat!);
    }
    const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
    if (url.endsWith("/user")) {
      const person = revoked.has(token) ? undefined : access.get(token);
      return person ? Response.json({ ...person, name: "Test Member" }) : Response.json({ message: "Bad credentials" }, { status: 401 });
    }
    if (url.includes("/user/installations?")) return Response.json({ total_count: 0, installations: [] });
    if (url.includes("/applications/") && url.endsWith("/token") && init?.method === "DELETE") {
      revoked.add(JSON.parse(String(init.body)).access_token);
      return new Response(null, { status: 204 });
    }
    return Response.json({ message: "unexpected fake URL" }, { status: 500 });
  }) as typeof fetch;
  return {
    calls, fetch: fetchImpl, revoked, refresh,
    failRefreshWith(code: string | null) { refreshFailure = code; },
    setOffline(value: boolean) { offline = value; },
    during(grant: "refresh" | "code", run: () => Promise<unknown>) { during = { grant, run }; },
    grantCalls: () => calls.filter(call => call.url.includes("/grant")),
    refreshCalls: () => calls.filter(call => call.url.endsWith("/login/oauth/access_token")
      && new URLSearchParams(String(call.init?.body ?? "")).get("grant_type") === "refresh_token"),
    revokedTokens: () => calls.filter(call => call.url.includes("/applications/") && call.init?.method === "DELETE")
      .map(call => JSON.parse(String(call.init!.body)).access_token as string),
  };
}

/** Account-mode answers never carry a GitHub refresh token or a refresh binding. */
function expectNoRefreshMaterial(body: unknown) {
  expect(JSON.stringify(body)).not.toMatch(/ghr_|refreshToken|refreshBinding|zghrb_/);
}

dbDescribe("account GitHub App connection", () => {
  let pool: pg.Pool;
  const keys = { currentKeyVersion: 1, keys: { 1: Buffer.alloc(32, 7).toString("base64url") } };
  const accountConfig: GithubBackendConfig = { ...githubConfig, accountConnection: true };
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 5 });
    await resetMigratedTestDatabase(pool);
  });
  afterAll(async () => { await pool.end(); });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  async function withPro(userId: string, onTestFinished: (cleanup: () => void) => void) {
    configureCloudPersonal(pool, true);
    onTestFinished(() => configureCloudPersonal(pool, false));
    await grantTestPro(pool, userId);
  }
  async function fixture(enabled = true) {
    const user = await ensureUser(pool, { provider: "workos", providerSubject: randomUUID(),
      email: `account-${randomUUID()}@example.test`, displayName: "Account" });
    const personal = (await pool.query<{ id: string }>("SELECT id FROM organizations WHERE created_by=$1 AND is_personal", [user.id])).rows[0]!.id;
    const github = accountGithub();
    const store = new CloudGithubConnectionStore(pool, keys, { accountConnection: enabled });
    const config = enabled ? accountConfig : githubConfig;
    const service = new CloudGithubConnections(store, config, github.fetch);
    const app = testApp(pool, user, { fetch: github.fetch, cloudGithub: service }, config);
    const post = (path: string, body: unknown = {}) => app.request(path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const start = async (nonce: string, intent?: "connect" | "reconnect" | "switch") => {
      const response = await post("/v1/github/oauth/start", { nonce, variantKey: "github.com", scheme: "zeros-alpha",
        installFlow: false, ...(intent ? { intent } : {}) });
      expect(response.status).toBe(200);
      return ((await response.json()) as { state: string }).state;
    };
    const finish = (state: string, person = "octocat") => app.request(
      `/v1/github/oauth/callback?code=code-${person}&state=${encodeURIComponent(state)}`, { redirect: "manual" });
    const connect = async (intent: "connect" | "reconnect" | "switch", person = "octocat") => {
      const nonce = randomUUID().replaceAll("-", "");
      const redirected = await finish(await start(nonce, intent), person);
      expect(redirected.status).toBe(302);
      return new URLSearchParams(new URL(redirected.headers.get("location")!).hash.slice(1));
    };
    const legacy = async () => {
      const nonce = randomUUID().replaceAll("-", "");
      expect((await finish(await start(nonce))).status).toBe(302);
      const exchanged = await post("/v1/github/oauth/exchange", { nonce });
      expect(exchanged.status).toBe(200);
      return (await exchanged.json()) as { accessToken: string; refreshToken: string; refreshBinding: string };
    };
    const token = async (body: unknown = {}) => {
      const response = await post("/v1/github/token", body);
      const json = await response.json() as Record<string, unknown>;
      expectNoRefreshMaterial(json);
      return { status: response.status, json, cacheControl: response.headers.get("cache-control") };
    };
    const row = async () => (await pool.query<{ id: string; generation: string; version: number; github_user_id: string }>(
      "SELECT id,generation,version,github_user_id FROM cloud_github_credentials WHERE org_id=$1 AND owner_user_id=$2 AND method='github-app'",
      [personal, user.id])).rows[0];
    const grant = async () => (await pool.query<{ grant_generation: string }>(
      "SELECT grant_generation FROM github_authorizations WHERE owner_user_id=$1", [user.id])).rows[0]?.grant_generation;
    const team = async () => {
      const organizationId = randomUUID();
      await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Team',$3,false,true)",
        [organizationId, `team-${organizationId}`, user.id]);
      await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [organizationId, user.id]);
      return { organizationId, userId: user.id };
    };
    // The same account on a control plane without the flag, for rows saved before it was on.
    const legacyStore = new CloudGithubConnectionStore(pool, keys);
    const legacyApp = testApp(pool, user, { fetch: github.fetch,
      cloudGithub: new CloudGithubConnections(legacyStore, githubConfig, github.fetch) }, githubConfig);
    const share = async (organizationId: string, through = app, fingerprints = store) => {
      const request = (path: string, body: unknown) => through.request(path, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const nonce = randomUUID().replaceAll("-", "");
      const { state } = await (await request("/v1/github/oauth/start",
        { nonce, variantKey: "github.com", scheme: "zeros-alpha", installFlow: false })).json() as { state: string };
      expect((await through.request(`/v1/github/oauth/callback?code=code-octocat&state=${encodeURIComponent(state)}`,
        { redirect: "manual" })).status).toBe(302);
      const response = await request("/v1/github/oauth/exchange",
        { nonce, shared: { organizationId, expected: await fingerprints.fingerprint({ organizationId, userId: user.id }) } });
      expect(response.status).toBe(200);
      return (await response.json()) as { accessToken: string; refreshToken: string; refreshBinding: string; shared?: true };
    };
    const appRows = async () => (await pool.query<{ id: string; org_id: string; generation: string }>(
      "SELECT id,org_id,generation FROM cloud_github_credentials WHERE owner_user_id=$1 AND method='github-app' ORDER BY updated_at",
      [user.id])).rows;
    return { user, personal, github, store, service, app, post, start, finish, connect, legacy, token, row, grant,
      team, legacyStore, legacyApp, share, appRows };
  }

  it("answers every account route with 404 while the flag is off, and starts legacy flows unchanged", async () => {
    const f = await fixture(false);
    for (const [method, path] of [["POST", "/v1/github/token"], ["POST", "/v1/github/token/report-failure"],
      ["POST", "/v1/github/token/disconnect"], ["GET", "/v1/github/connection"], ["POST", "/v1/github/token/adopt"]] as const) {
      const response = await f.app.request(path, { method, headers: { "content-type": "application/json" },
        ...(method === "POST" ? { body: "{}" } : {}) });
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toMatchObject({ error: { code: "github_account_connection_unavailable" } });
    }
    // An intent from a newer desktop is ignored: the callback hands the pair to the desktop as before.
    const nonce = "flagoff".repeat(7);
    expect((await f.finish(await f.start(nonce, "connect"))).status).toBe(302);
    const exchanged = await f.post("/v1/github/oauth/exchange", { nonce });
    expect(await exchanged.json()).toMatchObject({ refreshToken: "ghr_account_1" });
    expect(await f.row()).toBeUndefined();
  });

  it("answers every account route with dev_connection_connect_once in a Dev reference environment", async () => {
    const generation = randomUUID();
    for (const [name, value] of Object.entries({ ZEROS_DEPLOY_ENV: "dev", ZEROS_DEV_ENVIRONMENT: "hosted", ZEROS_DEV_CONNECTIONS_ENABLED: "true",
      ZEROS_DEV_GENERATION: generation, DEV_CONNECTIONS_GENERATION: generation, DEV_CONNECTIONS_ORIGIN: "https://connections.example.test",
      DEV_CONNECTIONS_AUDIENCE: "zeros-dev-connections-v1", DEV_CONNECTIONS_GENERATION_CREDENTIAL: "a".repeat(43) })) vi.stubEnv(name, value);
    const f = await fixture();
    for (const path of ["/v1/github/token", "/v1/github/token/adopt"]) {
      const response = await f.post(path);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "dev_connection_connect_once" } });
    }
  });

  it("connects straight into the account row and serves its short-lived token without Pro", async () => {
    const f = await fixture();
    expect(await (await f.app.request("/v1/github/connection")).json()).toEqual({ enabled: true, connected: false, reason: "not_connected" });
    const missing = await f.token();
    expect(missing).toMatchObject({ status: 409, json: { error: { code: "github_reconnect_required", reason: "not_connected" } }, cacheControl: "no-store" });

    const fragment = await f.connect("connect");
    expect(fragment.get("error")).toBeNull();
    expect((await pool.query("SELECT 1 FROM github_oauth_handoffs WHERE owner_user_id=$1", [f.user.id])).rowCount).toBe(0);
    const saved = (await f.row())!;
    const first = await f.token();
    expect(first).toMatchObject({ status: 200, cacheControl: "no-store" });
    expect(first.json).toEqual({ accessToken: "ghu_account_1", expiresAtMs: expect.any(Number), login: "octocat",
      githubUserId: "1234", connectionId: saved.id });
    const connection = await f.app.request("/v1/github/connection");
    expect(connection.headers.get("cache-control")).toBe("no-store");
    const body = await connection.json();
    expectNoRefreshMaterial(body);
    expect(body).toEqual({ enabled: true, connected: true, login: "octocat", githubUserId: "1234", connectionId: saved.id,
      refreshExpiresAt: expect.any(Number) });
    expect(f.github.refreshCalls()).toHaveLength(0);
  });

  it("renews ten minutes ahead by default and honours a longer minRemainingMs", async () => {
    const f = await fixture();
    await f.connect("connect");
    const soon = async (minutes: number) => pool.query(
      "UPDATE cloud_github_credentials SET expires_at=now()+make_interval(mins => $2) WHERE owner_user_id=$1", [f.user.id, minutes]);
    await soon(30);
    expect((await f.token()).json.accessToken).toBe("ghu_account_1");
    expect((await f.token({ minRemainingMs: 45 * 60_000 })).json.accessToken).toBe("ghu_account_2");
    await soon(9);
    expect((await f.token()).json.accessToken).toBe("ghu_account_3");
    expect(f.github.refreshCalls()).toHaveLength(2);
    expect((await f.post("/v1/github/token", { minRemainingMs: 1 })).status).toBe(422);
  });

  it("keeps the row, its generation, the grant and other devices through a same-user reconnect", async () => {
    const f = await fixture();
    const device = await f.legacy();
    await f.connect("connect");
    const before = (await f.row())!, grant = await f.grant();
    const otherDevice = (await f.token()).json.accessToken as string;

    expect((await f.connect("reconnect")).get("error")).toBeNull();
    const after = (await f.row())!;
    expect(after).toMatchObject({ id: before.id, generation: before.generation, version: before.version + 1 });
    expect(await f.grant()).toBe(grant);
    // The replaced access token is revoked; the device holding it is answered with the current one.
    expect(f.github.revokedTokens()).toContain(otherDevice);
    const reported = await f.post("/v1/github/token/report-failure",
      { tokenSha256: createHash("sha256").update(otherDevice).digest("hex") });
    const current = await reported.json();
    expectNoRefreshMaterial(current);
    expect(current).toMatchObject({ accessToken: "ghu_account_3", connectionId: before.id });
    expect(f.github.refreshCalls()).toHaveLength(0);
    // A legacy device keeps its own pair.
    expect((await f.post("/v1/github/oauth/refresh", { refreshToken: device.refreshToken, refreshBinding: device.refreshBinding })).status).toBe(200);
  });

  it("leaves the working connection alone when a reconnect is abandoned", async () => {
    const f = await fixture();
    await f.connect("connect");
    const before = (await f.row())!, grant = await f.grant(), working = (await f.token()).json;
    await f.start(randomUUID().replaceAll("-", ""), "reconnect");
    await f.start(randomUUID().replaceAll("-", ""), "switch");
    expect(await f.row()).toEqual(before);
    expect(await f.grant()).toBe(grant);
    expect((await f.token()).json).toEqual(working);
  });

  it("refuses a reconnect as another GitHub user and revokes what it minted", async () => {
    const f = await fixture();
    await f.connect("connect");
    const before = (await f.row())!, grant = await f.grant();
    const fragment = await f.connect("reconnect", "hubot");
    expect(fragment.get("error")).toBe("github_account_mismatch");
    expect(fragment.get("scheme")).toBe("zeros-alpha");
    expect(f.github.revokedTokens()).toEqual(["ghu_account_2"]);
    expect(await f.row()).toEqual(before);
    expect(await f.grant()).toBe(grant);
    expect((await f.token()).json).toMatchObject({ login: "octocat", connectionId: before.id });
  });

  it("rotates the row, the grant and every cloud login when switching GitHub accounts", async () => {
    const f = await fixture();
    const organizationId = randomUUID(), workspaceId = randomUUID();
    await withSystemTx(pool, async tx => {
      await tx.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Team',$3,false,true)",
        [organizationId, `team-${organizationId}`, f.user.id]);
      await tx.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [organizationId, f.user.id]);
      await tx.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
        VALUES($1,$2,$3,'Team workspace','acme/example','topic','main','creating')`, [workspaceId, organizationId, f.user.id]);
    });
    const device = await f.legacy();
    await f.connect("connect");
    const before = (await f.row())!, grant = await f.grant();
    const revision = async () => (await pool.query<{ login_revision: string }>(
      "SELECT login_revision::text FROM cloud_v2_workspaces WHERE id=$1", [workspaceId])).rows[0]!.login_revision;
    const revisionBefore = await revision();
    const listener = await pool.connect();
    const notified: string[] = [];
    listener.on("notification", message => notified.push(JSON.parse(message.payload!).organizationId));
    await listener.query("LISTEN zeros_cloud_v2_logins");
    try {
      expect((await f.connect("switch", "hubot")).get("error")).toBeNull();
      await vi.waitFor(() => expect(new Set(notified)).toEqual(new Set([f.personal, organizationId])));
    } finally {
      await listener.query("UNLISTEN zeros_cloud_v2_logins");
      listener.release();
    }
    const after = (await f.row())!;
    expect(after.id).not.toBe(before.id);
    expect(after.generation).not.toBe(before.generation);
    expect(after.github_user_id).toBe("5678");
    expect(await f.grant()).not.toBe(grant);
    expect(BigInt(await revision())).toBeGreaterThan(BigInt(revisionBefore));
    expect((await f.token()).json).toMatchObject({ login: "hubot", connectionId: after.id });
    expect((await f.post("/v1/github/oauth/refresh", { refreshToken: device.refreshToken, refreshBinding: device.refreshBinding })).status).toBe(401);
  });

  it("disconnects everywhere in one commit and never revives an old binding on reconnect", async () => {
    const f = await fixture();
    const device = await f.legacy();
    await f.connect("connect");
    const stored = (await f.token()).json.accessToken as string;
    const response = await f.post("/v1/github/token/disconnect", { scope: "everywhere" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ disconnected: true, remotelyRevoked: true });
    expect(await f.row()).toBeUndefined();
    expect(await f.grant()).toBeUndefined();
    // The stored refresh token was spent once and both access tokens revoked.
    expect(f.github.refreshCalls()).toHaveLength(1);
    expect(f.github.revokedTokens()).toEqual(expect.arrayContaining([stored, "ghu_account_3"]));
    expect(await f.token()).toMatchObject({ status: 409, json: { error: { code: "github_reconnect_required", reason: "revoked" } } });
    expect(await (await f.app.request("/v1/github/connection")).json()).toEqual({ enabled: true, connected: false, reason: "revoked" });
    expect((await f.post("/v1/github/oauth/refresh", { refreshToken: device.refreshToken, refreshBinding: device.refreshBinding })).status).toBe(401);

    await f.connect("connect");
    expect((await f.token()).status).toBe(200);
    expect((await f.post("/v1/github/oauth/refresh", { refreshToken: device.refreshToken, refreshBinding: device.refreshBinding })).status).toBe(401);
    expect((await f.post("/v1/github/token/disconnect", { scope: "this-mac" })).status).toBe(422);
    expect(f.github.grantCalls()).toEqual([]);
  });

  it("adopts a standalone pair once, and discards one when the account is already connected", async () => {
    const f = await fixture();
    const first = await f.legacy(), second = await f.legacy();
    const adopted = await f.post("/v1/github/token/adopt", { refreshToken: first.refreshToken, refreshBinding: first.refreshBinding });
    expect(adopted.status).toBe(200);
    const adoptedBody = await adopted.json() as { outcome: string; token: Record<string, unknown> };
    expectNoRefreshMaterial(adoptedBody);
    const row = (await f.row())!;
    expect(adoptedBody).toEqual({ outcome: "adopted", token: { accessToken: "ghu_account_3", expiresAtMs: expect.any(Number),
      login: "octocat", githubUserId: "1234", connectionId: row.id } });
    // The pair was spent by the adopt, so a retry cannot reuse it.
    const replay = await f.post("/v1/github/token/adopt", { refreshToken: first.refreshToken, refreshBinding: first.refreshBinding });
    expect(replay.status).toBe(401);
    expect(await replay.json()).toMatchObject({ error: { code: "github_authorization_expired" } });

    const discarded = await f.post("/v1/github/token/adopt", { refreshToken: second.refreshToken, refreshBinding: second.refreshBinding });
    const discardedBody = await discarded.json();
    expectNoRefreshMaterial(discardedBody);
    expect(discardedBody).toMatchObject({ outcome: "discarded", token: { accessToken: "ghu_account_3", connectionId: row.id } });
    // The discarded pair is spent at GitHub, not only revoked.
    expect(f.github.revokedTokens().sort()).toEqual(["ghu_account_4", "ghu_account_5"]);
    expect(f.github.refresh.has("ghr_account_4")).toBe(false);
    expect(await f.row()).toEqual(row);
    const forged = await f.post("/v1/github/token/adopt", { refreshToken: second.refreshToken, refreshBinding: first.refreshBinding });
    expect(forged.status).toBe(401);
    expect(await forged.json()).toMatchObject({ error: { code: "github_authorization_expired" } });
    expect(f.github.grantCalls()).toEqual([]);
  });

  it("lets only one of two concurrent adopts become the connection", async () => {
    const f = await fixture();
    const first = await f.legacy(), second = await f.legacy();
    const results = await Promise.all([first, second].map(async pair =>
      (await f.post("/v1/github/token/adopt", { refreshToken: pair.refreshToken, refreshBinding: pair.refreshBinding })).json()));
    expect(results.map(result => (result as { outcome: string }).outcome).sort()).toEqual(["adopted", "discarded"]);
    const row = (await f.row())!;
    for (const result of results) expect(result).toMatchObject({ token: { connectionId: row.id } });
    expect((await pool.query("SELECT 1 FROM cloud_github_credentials WHERE owner_user_id=$1", [f.user.id])).rowCount).toBe(1);
    expect(f.github.revokedTokens()).toHaveLength(2);
  });

  it("adopts a shared slot from Personal or another organization as the account row", async ({ onTestFinished }) => {
    const f = await fixture();
    await withPro(f.user.id, onTestFinished);
    const nonce = randomUUID().replaceAll("-", "");
    expect((await f.finish(await f.start(nonce))).status).toBe(302);
    const shared = await (await f.post("/v1/github/oauth/exchange",
      { nonce, shared: { organizationId: f.personal, expected: await f.store.fingerprint({ organizationId: f.personal, userId: f.user.id }) } })).json();
    expect(shared).toMatchObject({ shared: true });
    const row = (await f.row())!;
    const adopted = await (await f.post("/v1/github/token/adopt", { refreshToken: shared.refreshToken, refreshBinding: shared.refreshBinding })).json();
    expect(adopted).toMatchObject({ outcome: "adopted", token: { connectionId: row.id, accessToken: shared.accessToken } });
    expectNoRefreshMaterial(adopted);

    // Another organization's legacy exchange saves into the same account row, in place.
    const other = await f.team();
    const team = await f.share(other.organizationId);
    expect(team).toMatchObject({ shared: true });
    expect(await f.appRows()).toEqual([expect.objectContaining({ id: row.id, org_id: f.personal, generation: row.generation })]);
    expect(await (await f.post("/v1/github/token/adopt", { refreshToken: team.refreshToken, refreshBinding: team.refreshBinding })).json())
      .toMatchObject({ outcome: "adopted", token: { connectionId: row.id, accessToken: team.accessToken } });
    expect((await f.store.status(other)).selectedMethod).toBe("github-app");
  });

  it("moves another organization's shared slot into the account connection, and its binding keeps renewing", async ({ onTestFinished }) => {
    const f = await fixture();
    await withPro(f.user.id, onTestFinished);
    const team = await f.team();
    const slot = await f.share(team.organizationId, f.legacyApp, f.legacyStore);
    const [saved] = await f.appRows();
    expect(saved).toMatchObject({ org_id: team.organizationId });
    const adopted = await (await f.post("/v1/github/token/adopt", { refreshToken: slot.refreshToken, refreshBinding: slot.refreshBinding })).json();
    expectNoRefreshMaterial(adopted);
    expect(adopted).toMatchObject({ outcome: "adopted", token: { connectionId: saved!.id, accessToken: slot.accessToken } });
    expect(await f.appRows()).toEqual([{ id: saved!.id, org_id: f.personal, generation: saved!.generation }]);
    const renewed = await f.post("/v1/github/oauth/refresh", { refreshToken: slot.refreshToken, refreshBinding: slot.refreshBinding });
    expect(renewed.status).toBe(200);
    expect(await renewed.json()).toMatchObject({ accessToken: slot.accessToken });
    expect(await f.token()).toMatchObject({ status: 200, json: { connectionId: saved!.id } });

    // With the account already connected, another organization's slot gives way to the account's token.
    const second = await f.team();
    const other = await f.share(second.organizationId, f.legacyApp, f.legacyStore);
    expect(await (await f.post("/v1/github/token/adopt", { refreshToken: other.refreshToken, refreshBinding: other.refreshBinding })).json())
      .toMatchObject({ outcome: "discarded", token: { connectionId: saved!.id } });
    // The organization's own pair is spent at GitHub and its row removed, as a discarded standalone pair is.
    expect(await f.appRows()).toEqual([{ id: saved!.id, org_id: f.personal, generation: saved!.generation }]);
    expect(f.github.revokedTokens()).toContain(other.accessToken);
  });

  it("saves another organization's browser connection into the account row and reports it as the account's", async ({ onTestFinished }) => {
    const f = await fixture();
    await withPro(f.user.id, onTestFinished);
    const team = await f.team();
    const state = async () => new URL((await f.service.begin(team, await f.store.fingerprint(team))).url).searchParams.get("state")!;
    expect(await f.service.callback(await state(), "code-octocat", false)).toBe("connected");
    const row = (await f.row())!;
    expect(await f.appRows()).toEqual([expect.objectContaining({ id: row.id, org_id: f.personal })]);
    expect(await f.service.status(team)).toMatchObject({ accountConnection: true, selectedMethod: "github-app",
      methods: { "github-app": { configured: true, login: "octocat" } } });
    expect(await f.token()).toMatchObject({ status: 200, json: { connectionId: row.id, login: "octocat" } });
    await expect(f.service.callback(await state(), "code-hubot", false)).rejects.toMatchObject({ code: "github_account_mismatch" });
    expect(await f.appRows()).toEqual([expect.objectContaining({ id: row.id, org_id: f.personal })]);

    const off = await fixture(false);
    await grantTestPro(pool, off.user.id);
    expect(await off.service.status(await off.team())).not.toHaveProperty("accountConnection");
  });

  it("rotates on report-failure only for the current token's hash, within a rate limit", async () => {
    const f = await fixture();
    await f.connect("connect");
    const current = (await f.token()).json.accessToken as string;
    const report = (token: string) => f.post("/v1/github/token/report-failure", { tokenSha256: createHash("sha256").update(token).digest("hex") });
    const stale = await (await report("ghu_not_current")).json();
    expect(stale).toMatchObject({ accessToken: current });
    expect(f.github.refreshCalls()).toHaveLength(0);
    const rotated = await (await report(current)).json();
    expectNoRefreshMaterial(rotated);
    expect(rotated.accessToken).not.toBe(current);
    expect(f.github.refreshCalls()).toHaveLength(1);
    // A second device reporting the same old token gets the replacement without another rotation.
    expect((await (await report(current)).json()).accessToken).toBe(rotated.accessToken);
    expect(f.github.refreshCalls()).toHaveLength(1);
    expect((await f.post("/v1/github/token/report-failure", { tokenSha256: "ghu_raw_token" })).status).toBe(422);
    let limited: Response | undefined;
    for (let attempt = 0; attempt < 10 && !limited; attempt++) {
      const response = await report("ghu_not_current");
      if (response.status === 429) limited = response;
    }
    expect(limited?.status).toBe(429);
  });

  it("asks for a reconnect only when GitHub refuses the refresh token, and keeps transient failures transient", async () => {
    const f = await fixture();
    await f.connect("connect");
    await pool.query("UPDATE cloud_github_credentials SET refresh_lease=gen_random_uuid(),refresh_lease_until=now()-interval '1 second' WHERE owner_user_id=$1", [f.user.id]);
    const lapsed = await f.token();
    expect(lapsed).toMatchObject({ status: 409, json: { error: { code: "github_reconnect_required", reason: "expired" } }, cacheControl: "no-store" });
    expect(await (await f.app.request("/v1/github/connection")).json())
      .toEqual({ enabled: true, connected: false, reason: "expired", login: "octocat", githubUserId: "1234" });
    expect(f.github.refreshCalls()).toHaveLength(0);
    // A reconnect replaces the lapsed row and serves again.
    expect((await f.connect("reconnect")).get("error")).toBeNull();
    expect(await f.token()).toMatchObject({ status: 200, json: { accessToken: "ghu_account_2" } });
    expect(await (await f.app.request("/v1/github/connection")).json()).toMatchObject({ connected: true });
    // A finished short-lived cool-down leaves refresh_lease_until without a lease; that is not a lapse.
    await pool.query("UPDATE cloud_github_credentials SET refresh_lease_until=now()-interval '1 second' WHERE owner_user_id=$1", [f.user.id]);
    expect(await (await f.app.request("/v1/github/connection")).json()).toMatchObject({ connected: true });
    expect(await f.token()).toMatchObject({ status: 200, json: { accessToken: "ghu_account_2" } });
    await pool.query("UPDATE cloud_github_credentials SET expires_at=now() WHERE owner_user_id=$1", [f.user.id]);
    f.github.failRefreshWith("incorrect_client_credentials");
    expect(await f.token()).toMatchObject({ status: 503, json: { error: { code: "github_oauth_failed" } } });
    expect(await f.row()).toBeDefined();
    f.github.failRefreshWith("bad_refresh_token");
    expect(await f.token()).toMatchObject({ status: 409, json: { error: { code: "github_reconnect_required", reason: "expired" } } });
    expect(await f.row()).toBeUndefined();
    expect(await (await f.app.request("/v1/github/connection")).json()).toEqual({ enabled: true, connected: false, reason: "expired" });
  });

  it("does not adopt a pair whose authorization is disconnected while GitHub renews it", async () => {
    const f = await fixture();
    const pair = await f.legacy();
    f.github.during("refresh", () => f.post("/v1/github/token/disconnect", { scope: "everywhere" }));
    const adopted = await f.post("/v1/github/token/adopt", { refreshToken: pair.refreshToken, refreshBinding: pair.refreshBinding });
    expect(adopted.status).toBe(401);
    expect(await adopted.json()).toMatchObject({ error: { code: "github_authorization_expired" } });
    expect(await f.row()).toBeUndefined();
    expect(await f.grant()).toBeUndefined();
    // What GitHub minted for the abandoned adopt is spent and revoked.
    expect(f.github.revokedTokens()).toEqual(expect.arrayContaining(["ghu_account_2", "ghu_account_3"]));
    expect(f.github.refresh.has("ghr_account_2")).toBe(false);
    expect(await f.token()).toMatchObject({ status: 409, json: { error: { code: "github_reconnect_required", reason: "revoked" } } });
  });

  it("ends pending connect attempts when disconnecting everywhere", async ({ onTestFinished }) => {
    const f = await fixture();
    await withPro(f.user.id, onTestFinished);
    const desktop = await f.start(randomUUID().replaceAll("-", ""), "connect");
    const scope = { organizationId: f.personal, userId: f.user.id };
    const browser = new URL((await f.service.begin(scope, await f.store.fingerprint(scope))).url).searchParams.get("state")!;
    expect((await f.post("/v1/github/token/disconnect", { scope: "everywhere" })).status).toBe(200);
    expect((await pool.query("SELECT 1 FROM github_oauth_states WHERE owner_user_id=$1", [f.user.id])).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM cloud_github_oauth_states WHERE owner_user_id=$1", [f.user.id])).rowCount).toBe(0);
    expect((await f.finish(desktop)).status).toBe(422);
    await expect(f.service.callback(browser, "code-octocat", false)).rejects.toBeDefined();
    expect(await f.row()).toBeUndefined();

    // A disconnect landing while GitHub answers an already-consumed attempt also wins.
    const nonce = randomUUID().replaceAll("-", "");
    const state = await f.start(nonce, "connect");
    f.github.during("code", () => f.post("/v1/github/token/disconnect", { scope: "everywhere" }));
    const redirected = await f.finish(state);
    expect(redirected.status).toBe(302);
    expect(new URLSearchParams(new URL(redirected.headers.get("location")!).hash.slice(1)).get("error")).toBe("authorization_expired");
    expect(await f.row()).toBeUndefined();
    expect(f.github.revokedTokens()).toContain("ghu_account_1");
  });

  it("removes this account's App connection from every organization when disconnecting everywhere", async ({ onTestFinished }) => {
    const f = await fixture();
    await withPro(f.user.id, onTestFinished);
    await f.connect("connect");
    const organizationId = randomUUID();
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Team',$3,false,true)",
      [organizationId, `team-${organizationId}`, f.user.id]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [organizationId, f.user.id]);
    const team = { organizationId, userId: f.user.id };
    const nonce = randomUUID().replaceAll("-", "");
    expect((await f.finish(await f.start(nonce))).status).toBe(302);
    const shared = await (await f.post("/v1/github/oauth/exchange", { nonce, shared: { organizationId, expected: await f.store.fingerprint(team) } })).json();
    expect(shared).toMatchObject({ shared: true });
    const selected = async () => (await pool.query<{ selected_method: string | null }>(
      "SELECT selected_method FROM cloud_github_selections WHERE org_id=$1 AND owner_user_id=$2", [organizationId, f.user.id])).rows[0]?.selected_method ?? null;
    expect(await selected()).toBe("github-app");

    const response = await f.post("/v1/github/token/disconnect", { scope: "everywhere" });
    expect(await response.json()).toEqual({ disconnected: true, remotelyRevoked: true });
    expect((await pool.query("SELECT 1 FROM cloud_github_credentials WHERE owner_user_id=$1 AND method='github-app'", [f.user.id])).rowCount).toBe(0);
    expect(await selected()).toBeNull();
    expect(f.github.revokedTokens()).toEqual(expect.arrayContaining(["ghu_account_1", shared.accessToken]));
    expect((await f.post("/v1/github/oauth/refresh", { refreshToken: shared.refreshToken, refreshBinding: shared.refreshBinding })).status).toBe(401);
    expect(f.github.grantCalls()).toEqual([]);
  });

  it("changes the connected GitHub user only through a switch", async () => {
    const f = await fixture();
    // An earlier connect attempt is still open when another device connects.
    const stale = await f.start(randomUUID().replaceAll("-", ""), "connect");
    await f.connect("connect");
    const before = (await f.row())!, grant = await f.grant(), working = (await f.token()).json;
    const redirected = await f.finish(stale, "hubot");
    expect(new URLSearchParams(new URL(redirected.headers.get("location")!).hash.slice(1)).get("error")).toBe("github_account_mismatch");
    expect(f.github.revokedTokens()).toEqual(["ghu_account_2"]);
    expect(await f.row()).toEqual(before);
    expect(await f.grant()).toBe(grant);
    expect((await f.token()).json).toEqual(working);
    expect((await f.connect("connect", "hubot")).get("error")).toBe("github_account_mismatch");
    expect((await f.connect("switch", "hubot")).get("error")).toBeNull();
    expect((await f.token()).json).toMatchObject({ login: "hubot" });
  });

  it("limits account request bodies and keeps the renewal margin when a failure report races a rotation", async () => {
    const f = await fixture();
    for (const path of ["/v1/github/token", "/v1/github/token/report-failure", "/v1/github/token/disconnect", "/v1/github/token/adopt"])
      expect(await f.post(path, { padding: "x".repeat(32_768) })).toMatchObject({ status: 413 });
    await f.connect("connect");
    const current = (await f.token()).json.accessToken as string;
    await pool.query("UPDATE cloud_github_credentials SET expires_at=now()+interval '30 minutes' WHERE owner_user_id=$1", [f.user.id]);
    // Another device rotates between the report's read and its mark, leaving a token with
    // five minutes left: inside the account margin, outside the default one.
    const store = f.store as unknown as { read: (...args: unknown[]) => Promise<unknown> };
    const read = store.read.bind(f.store);
    vi.spyOn(store, "read").mockImplementationOnce(async (...args: unknown[]) => {
      const value = await read(...args);
      expect((await f.service.accountToken(f.user.id, { minRemainingMs: 45 * 60_000 })).accessToken).toBe("ghu_account_2");
      await pool.query("UPDATE cloud_github_credentials SET expires_at=now()+interval '5 minutes' WHERE owner_user_id=$1", [f.user.id]);
      return value;
    });
    const reported = await (await f.post("/v1/github/token/report-failure",
      { tokenSha256: createHash("sha256").update(current).digest("hex") })).json();
    expect(reported).toMatchObject({ accessToken: "ghu_account_3" });
    expect(f.github.refreshCalls()).toHaveLength(2);
  });

  it("ends a legacy desktop's binding on its disconnect before asking GitHub, while the account stays", async () => {
    const f = await fixture();
    const pair = await f.legacy();
    await f.connect("connect");
    const grant = await f.grant(), account = (await f.token()).json.accessToken as string;
    f.github.setOffline(true);
    const revoke = await f.post("/v1/github/oauth/revoke", { accessToken: pair.accessToken, refreshToken: pair.refreshToken, refreshBinding: pair.refreshBinding });
    expect(await revoke.json()).toEqual({ revoked: true, remotelyRevoked: false });
    f.github.setOffline(false);
    // GitHub never spent the pair, yet the server no longer renews or adopts it.
    expect(f.github.refresh.has(pair.refreshToken)).toBe(true);
    const renewed = await f.post("/v1/github/oauth/refresh", { refreshToken: pair.refreshToken, refreshBinding: pair.refreshBinding });
    expect(renewed.status).toBe(401);
    expect(await renewed.json()).toMatchObject({ error: { code: "github_authorization_expired" } });
    expect((await f.post("/v1/github/token/adopt", { refreshToken: pair.refreshToken, refreshBinding: pair.refreshBinding })).status).toBe(401);
    expect(f.github.refresh.has(pair.refreshToken)).toBe(true);
    // The account row, its token and the user's GitHub grant stay.
    expect(await f.grant()).toBeDefined();
    expect(await f.grant()).not.toBe(grant);
    expect(await f.token()).toMatchObject({ status: 200, json: { accessToken: account } });
    expect(f.github.grantCalls()).toEqual([]);
  });

  it("ends a shared binding on its legacy disconnect without touching the account connection", async ({ onTestFinished }) => {
    const f = await fixture();
    await withPro(f.user.id, onTestFinished);
    await f.connect("connect");
    const scope = { organizationId: f.personal, userId: f.user.id };
    const nonce = randomUUID().replaceAll("-", "");
    expect((await f.finish(await f.start(nonce))).status).toBe(302);
    const shared = await (await f.post("/v1/github/oauth/exchange",
      { nonce, shared: { organizationId: f.personal, expected: await f.store.fingerprint(scope) } })).json() as
      { accessToken: string; refreshToken: string; refreshBinding: string };
    const row = (await f.row())!;
    const revokedBefore = f.github.revokedTokens().length;
    const revoke = await f.post("/v1/github/oauth/revoke", { accessToken: shared.accessToken, refreshToken: shared.refreshToken, refreshBinding: shared.refreshBinding });
    expect(await revoke.json()).toEqual({ revoked: true, remotelyRevoked: false });
    const renewed = await f.post("/v1/github/oauth/refresh", { refreshToken: shared.refreshToken, refreshBinding: shared.refreshBinding });
    expect(renewed.status).toBe(401);
    expect(await renewed.json()).toMatchObject({ error: { code: "github_authorization_expired" } });
    // The shared pair is the account connection's: it is neither spent nor revoked.
    expect(f.github.revokedTokens()).toHaveLength(revokedBefore);
    expect(await f.row()).toMatchObject({ id: row.id, generation: row.generation, version: row.version });
    expect(await f.token()).toMatchObject({ status: 200, json: { accessToken: shared.accessToken, connectionId: row.id } });
  });

  it("does not let an organization's browser connect save after a disconnect everywhere", async ({ onTestFinished }) => {
    const f = await fixture();
    await withPro(f.user.id, onTestFinished);
    const organizationId = randomUUID();
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Team',$3,false,true)",
      [organizationId, `team-${organizationId}`, f.user.id]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [organizationId, f.user.id]);
    const team = { organizationId, userId: f.user.id };
    const state = new URL((await f.service.begin(team, await f.store.fingerprint(team))).url).searchParams.get("state")!;
    f.github.during("code", () => f.post("/v1/github/token/disconnect", { scope: "everywhere" }));
    await expect(f.service.callback(state, "code-octocat", false)).rejects.toMatchObject({ code: "github_authorization_changed" });
    expect((await pool.query("SELECT 1 FROM cloud_github_credentials WHERE owner_user_id=$1", [f.user.id])).rowCount).toBe(0);
  });

  it("keeps legacy desktops working while the flag is on", async () => {
    const f = await fixture();
    type Pair = { accessToken: string; refreshToken: string; refreshBinding: string };
    const renew = async (pair: Pair) => {
      const response = await f.post("/v1/github/oauth/refresh", { refreshToken: pair.refreshToken, refreshBinding: pair.refreshBinding });
      return { status: response.status, pair: response.status === 200 ? await response.json() as Pair : pair };
    };
    // A same-user legacy reconnect keeps the grant, so the earlier device still renews.
    const renewed = [];
    for (const pair of [await f.legacy(), await f.legacy()]) {
      const result = await renew(pair);
      expect(result.status).toBe(200);
      renewed.push(result.pair);
    }
    const [old, current] = renewed as [Pair, Pair];
    await f.connect("connect");
    const account = (await f.token()).json.accessToken as string;
    // One desktop's legacy disconnect ends that desktop's own pair and leaves the account connection and its liveness row.
    const refreshesBefore = f.github.refreshCalls().length;
    const revoke = await f.post("/v1/github/oauth/revoke", { accessToken: old.accessToken, refreshToken: old.refreshToken, refreshBinding: old.refreshBinding });
    expect(await revoke.json()).toEqual({ revoked: true, remotelyRevoked: true });
    expect(f.github.refreshCalls()).toHaveLength(refreshesBefore + 1);
    // The spent pair's replacement (the sixth token minted here) is revoked with the presented one.
    expect(f.github.revokedTokens()).toEqual(expect.arrayContaining([old.accessToken, "ghu_account_6"]));
    expect(f.github.revokedTokens()).not.toContain(account);
    expect(f.github.grantCalls()).toEqual([]);
    expect((await renew(old)).status).toBe(401);
    expect(await f.grant()).toBeDefined();
    expect(await f.token()).toMatchObject({ status: 200, json: { accessToken: account } });
    // As before the account connection, a legacy disconnect ends every legacy binding of this grant.
    expect((await renew(current)).status).toBe(401);
  });

  it("shares a legacy exchange into the account row in place, and ends bindings to a removed row", async ({ onTestFinished }) => {
    const f = await fixture();
    await withPro(f.user.id, onTestFinished);
    await f.connect("connect");
    const row = (await f.row())!;
    const scope = { organizationId: f.personal, userId: f.user.id };
    const share = async () => {
      const nonce = randomUUID().replaceAll("-", "");
      expect((await f.finish(await f.start(nonce))).status).toBe(302);
      const response = await f.post("/v1/github/oauth/exchange", { nonce, shared: { organizationId: f.personal, expected: await f.store.fingerprint(scope) } });
      expect(response.status).toBe(200);
      return (await response.json()) as { refreshToken: string; refreshBinding: string; accessToken: string };
    };
    const earlier = await share(), later = await share();
    expect(await f.row()).toMatchObject({ id: row.id, generation: row.generation });
    for (const device of [earlier, later])
      expect((await f.post("/v1/github/oauth/refresh", { refreshToken: device.refreshToken, refreshBinding: device.refreshBinding })).status).toBe(200);
    expect(f.github.revokedTokens()).toEqual(["ghu_account_1", "ghu_account_2"]);
    // Removing the row in Personal Cloud keeps the grant; a binding to the row still ends for good.
    await f.store.disconnect(scope, await f.store.fingerprint(scope), "github-app");
    expect(await f.grant()).toBeDefined();
    const ended = await f.post("/v1/github/oauth/refresh", { refreshToken: later.refreshToken, refreshBinding: later.refreshBinding });
    expect(ended.status).toBe(401);
    expect(await ended.json()).toMatchObject({ error: { code: "github_authorization_expired" } });
  });

  it("saves Personal Cloud's browser connection into the account row with the same rules", async ({ onTestFinished }) => {
    const f = await fixture();
    await withPro(f.user.id, onTestFinished);
    await f.connect("connect");
    const row = (await f.row())!;
    const scope = { organizationId: f.personal, userId: f.user.id };
    const cloudState = async () => new URL((await f.service.begin(scope, await f.store.fingerprint(scope))).url).searchParams.get("state")!;
    expect(await f.service.callback(await cloudState(), "code-octocat", false)).toBe("connected");
    expect(await f.row()).toMatchObject({ id: row.id, generation: row.generation, version: row.version + 1 });
    await expect(f.service.callback(await cloudState(), "code-hubot", false)).rejects.toMatchObject({ code: "github_account_mismatch" });
    expect(await f.row()).toMatchObject({ id: row.id, github_user_id: "1234" });
    expect(f.github.revokedTokens()).toEqual(["ghu_account_1", "ghu_account_3"]);
  });
});
