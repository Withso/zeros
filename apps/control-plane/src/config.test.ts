import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, randomBytes } from "node:crypto";

import { loadConfig } from "./config.js";
import { cloudAgentCredentialKeys } from "./agent-credentials/agent-credentials.js";
import { openCloudAgentCredential, sealCloudAgentCredential } from "./agent-credentials/agent-credential-envelope.js";

function baseEnv(): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: "postgres://user:pass@localhost:5432/zeros",
    APP_ORIGIN: "https://app.zeros.build",
    AUTH_ISSUER: "https://identity.example.com/user_management/client_web",
    AUTH_JWKS_URL: "https://identity.example.com/sso/jwks/client_web",
    AUTH_AUDIENCE: "https://api.zeros.build",
    AUTH_WEB_CLIENT_ID: "client_web",
    AUTH_DESKTOP_CLIENT_ID: "client_desktop",
    WORKOS_API_KEY: "workos-api-key-for-tests",
    WORKOS_COOKIE_PASSWORD: "cookie-password-for-tests".repeat(2),
    WORKOS_WEBHOOK_SECRET: "webhook-secret-for-tests",
  };
}

describe("offline configuration diagnostics", () => {
  it("lets an in-memory validator suppress every diagnostic without changing boot defaults", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      loadConfig({
        ...baseEnv(),
        GITHUB_APP_ID: "private-diagnostic-sentinel",
        INTERCOM_TOKEN: "synthetic-intercom-token",
        INTERCOM_REGION: "private-diagnostic-sentinel",
        LINEAR_API_KEY: "synthetic-linear-key",
        OPERATIONS_ALERT_EMAIL: "not-an-address",
      }, { error: () => {}, warn: () => {} });
      expect(error.mock.calls.length).toBe(0);
      expect(warn.mock.calls.length).toBe(0);
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
  });
});

describe("chat title credentials", () => {
  it("uses only the dedicated server key, and is optional", () => {
    expect(loadConfig(baseEnv()).chatTitleApiKey).toBeNull();
    expect(loadConfig({ ...baseEnv(), OPENAI_API_KEY: "unrelated-provider-key" }).chatTitleApiKey).toBeNull();
    expect(loadConfig({ ...baseEnv(), CHAT_TITLE_OPENAI_API_KEY: " synthetic-title-key " }).chatTitleApiKey).toBe("synthetic-title-key");
  });
});

describe("database authority configuration", () => {
  it.each(["development", "alpha", "production"])("controls plan operations independently of plan enforcement in %s", channel => {
    const env = { ...baseEnv(), RAILWAY_ENVIRONMENT_NAME: channel };
    expect(loadConfig(env).organizationPlanOps).toBe(channel !== "production");
    expect(loadConfig({ ...env, ORGANIZATION_PLAN_OPS_ENABLED: "true" })).toMatchObject({
      organizationPlanOps: true, organizationPlans: false,
    });
    expect(loadConfig({ ...env, ORGANIZATION_PLAN_OPS_ENABLED: "false", ORGANIZATION_PLANS_ENABLED: "true" }))
      .toMatchObject({ organizationPlanOps: false, organizationPlans: true });
    for (const word of ["", "yes", "1", "TRUE", " true "]) {
      expect(() => loadConfig({ ...env, ORGANIZATION_PLAN_OPS_ENABLED: word })).toThrow(/ORGANIZATION_PLAN_OPS_ENABLED/);
    }
  });

  it("requires explicit opt-in for organization plans", () => {
    expect(loadConfig(baseEnv()).organizationPlans).toBe(false);
    expect(loadConfig({ ...baseEnv(), ORGANIZATION_PLANS_ENABLED: "true" }).organizationPlans).toBe(true);
    expect(() => loadConfig({ ...baseEnv(), ORGANIZATION_PLANS_ENABLED: "maybe" })).toThrow(/ORGANIZATION_PLANS_ENABLED/);
  });

  it("leaves the limits off, and can note but not refuse", () => {
    expect(loadConfig(baseEnv()).organizationLimits).toBe("off");
    expect(loadConfig({ ...baseEnv(), ORGANIZATION_LIMITS: "" }).organizationLimits).toBe("off");
    expect(loadConfig({ ...baseEnv(), ORGANIZATION_LIMITS: " Note " }).organizationLimits).toBe("note");
    for (const value of ["refuse", "on", "true"]) {
      expect(() => loadConfig({ ...baseEnv(), ORGANIZATION_LIMITS: value })).toThrow(/ORGANIZATION_LIMITS/);
    }
  });

  it("supports a dedicated direct event listener using runtime privileges", () => {
    const config = loadConfig({...baseEnv(), DATABASE_URL: "postgres://app@primary.test:5432/zeros",
      DATABASE_LISTEN_URL: "postgres://app@primary.test:5432/zeros"});
    expect(config.databaseListenUrl).toBe("postgres://app@primary.test:5432/zeros");
    expect(config.databaseUrl).toBe("postgres://app@primary.test:5432/zeros");
  });
  it("preserves legacy boot while allowing a separate migration connection", () => {
    expect(loadConfig(baseEnv())).toMatchObject({
      databaseMigrationUrl: baseEnv().DATABASE_URL,
      databaseMigrationsOnBoot: true,
      databasePoolMax: 6,
      processRole: "combined",
      shutdownDrainMs: 0,
    });
    expect(loadConfig({ ...baseEnv(), DATABASE_MIGRATION_URL: "postgres://migrator@database.test/zeros", DATABASE_MIGRATIONS_ON_BOOT: "false", DATABASE_POOL_MAX: "6" })).toMatchObject({
      databaseMigrationUrl: "postgres://migrator@database.test:5432/zeros",
      databaseMigrationsOnBoot: false,
      databasePoolMax: 6,
    });
  });

  it.each(["0", "-1", "2.5", "101", "bad"])("rejects unbounded or invalid pool size %s", (max) => {
    expect(() => loadConfig({ ...baseEnv(), DATABASE_POOL_MAX: max })).toThrow();
  });

  it("logs slow requests from one second by default and accepts a bounded override", () => {
    expect(loadConfig(baseEnv()).slowRequestLogMs).toBe(1000);
    expect(loadConfig({ ...baseEnv(), SLOW_REQUEST_LOG_MS: "150" }).slowRequestLogMs).toBe(150);
  });



  it("sends sign-in messages only when enabled", () => {
    expect(loadConfig(baseEnv()).signInNotices).toBe(false);
    expect(loadConfig({ ...baseEnv(), SIGN_IN_NOTICES: "on" }).signInNotices).toBe(true);
    expect(() => loadConfig({ ...baseEnv(), SIGN_IN_NOTICES: "true" })).toThrow();
  });

  it("keeps session verdicts off unless AUTH_SESSION_VERDICTS is off, shadow or on", () => {
    expect(loadConfig(baseEnv()).sessionVerdicts).toBe("off");
    expect(loadConfig({ ...baseEnv(), AUTH_SESSION_VERDICTS: " Shadow " }).sessionVerdicts).toBe("shadow");
    expect(loadConfig({ ...baseEnv(), AUTH_SESSION_VERDICTS: "on" }).sessionVerdicts).toBe("on");
    expect(() => loadConfig({ ...baseEnv(), AUTH_SESSION_VERDICTS: "true" })).toThrow();
  });
  it("keeps in-memory sign-in verdicts off unless AUTH_SIGN_IN_CACHE is off, shadow or on", () => {
    expect(loadConfig(baseEnv()).signInCache).toBe("off");
    expect(loadConfig({ ...baseEnv(), AUTH_SIGN_IN_CACHE: " Shadow " }).signInCache).toBe("shadow");
    expect(loadConfig({ ...baseEnv(), AUTH_SIGN_IN_CACHE: "on" }).signInCache).toBe("on");
    expect(() => loadConfig({ ...baseEnv(), AUTH_SIGN_IN_CACHE: "true" })).toThrow();
  });

  it("keeps auth event pushes off unless AUTH_EVENTS_PUSH is on, and refuses other values", () => {
    expect(loadConfig(baseEnv()).authEventsPush).toBe(false);
    expect(loadConfig({ ...baseEnv(), AUTH_EVENTS_PUSH: " On " }).authEventsPush).toBe(true);
    expect(loadConfig({ ...baseEnv(), AUTH_EVENTS_PUSH: "off" }).authEventsPush).toBe(false);
    expect(() => loadConfig({ ...baseEnv(), AUTH_EVENTS_PUSH: "1" })).toThrow();
  });

  it("keeps the security topic off unless AUTH_EVENTS_TOPIC is on, and refuses other values", () => {
    expect(loadConfig(baseEnv()).authEventsTopic).toBe(false);
    expect(loadConfig({ ...baseEnv(), AUTH_EVENTS_TOPIC: " On " }).authEventsTopic).toBe(true);
    expect(loadConfig({ ...baseEnv(), AUTH_EVENTS_TOPIC: "off" }).authEventsTopic).toBe(false);
    expect(() => loadConfig({ ...baseEnv(), AUTH_EVENTS_TOPIC: "1" })).toThrow();
  });

  it("keeps the quiet renewal off unless AUTH_EVENTS_TOPIC_QUIET_RENEWAL is on, and refuses other values", () => {
    expect(loadConfig(baseEnv()).authEventsTopicQuietRenewal).toBe(false);
    expect(loadConfig({ ...baseEnv(), AUTH_EVENTS_TOPIC_QUIET_RENEWAL: " On " }).authEventsTopicQuietRenewal).toBe(true);
    expect(() => loadConfig({ ...baseEnv(), AUTH_EVENTS_TOPIC_QUIET_RENEWAL: "true" })).toThrow();
  });

  it("keeps catalog hint scope off unless AUTH_EVENTS_CATALOG_SCOPE is on, and refuses other values", () => {
    expect(loadConfig(baseEnv()).authEventsCatalogScope).toBe(false);
    expect(loadConfig({ ...baseEnv(), AUTH_EVENTS_CATALOG_SCOPE: " On " }).authEventsCatalogScope).toBe(true);
    expect(loadConfig({ ...baseEnv(), AUTH_EVENTS_CATALOG_SCOPE: "off" }).authEventsCatalogScope).toBe(false);
    expect(() => loadConfig({ ...baseEnv(), AUTH_EVENTS_CATALOG_SCOPE: "1" })).toThrow();
  });

  it("keeps auth event resumes off unless AUTH_EVENTS_RESUME is on, and refuses other values", () => {
    expect(loadConfig(baseEnv()).authEventsResume).toBe(false);
    expect(loadConfig({ ...baseEnv(), AUTH_EVENTS_RESUME: " On " }).authEventsResume).toBe(true);
    expect(loadConfig({ ...baseEnv(), AUTH_EVENTS_RESUME: "off" }).authEventsResume).toBe(false);
    expect(() => loadConfig({ ...baseEnv(), AUTH_EVENTS_RESUME: "1" })).toThrow();
  });

  it("keeps catalog delivery statements off unless AUTH_EVENTS_CATALOG_DELIVERY is on, and refuses other values", () => {
    expect(loadConfig(baseEnv()).authEventsCatalogDelivery).toBe(false);
    expect(loadConfig({ ...baseEnv(), AUTH_EVENTS_CATALOG_DELIVERY: " On " }).authEventsCatalogDelivery).toBe(true);
    expect(loadConfig({ ...baseEnv(), AUTH_EVENTS_CATALOG_DELIVERY: "off" }).authEventsCatalogDelivery).toBe(false);
    expect(() => loadConfig({ ...baseEnv(), AUTH_EVENTS_CATALOG_DELIVERY: "1" })).toThrow();
  });

  it("keeps scoped security event wakes off unless SECURITY_EVENT_SCOPED_WAKES is on, and refuses other values", () => {
    expect(loadConfig(baseEnv()).securityEventScopedWakes).toBe(false);
    expect(loadConfig({ ...baseEnv(), SECURITY_EVENT_SCOPED_WAKES: " On " }).securityEventScopedWakes).toBe(true);
    expect(loadConfig({ ...baseEnv(), SECURITY_EVENT_SCOPED_WAKES: "off" }).securityEventScopedWakes).toBe(false);
    expect(() => loadConfig({ ...baseEnv(), SECURITY_EVENT_SCOPED_WAKES: "true" })).toThrow();
  });

  it("keeps MCP both-run off unless MCP_BOTH_RUN is on, and refuses other values", () => {
    expect(loadConfig(baseEnv()).mcpBothRun).toBe(false);
    expect(loadConfig({ ...baseEnv(), MCP_BOTH_RUN: " On " }).mcpBothRun).toBe(true);
    expect(loadConfig({ ...baseEnv(), MCP_BOTH_RUN: "off" }).mcpBothRun).toBe(false);
    expect(() => loadConfig({ ...baseEnv(), MCP_BOTH_RUN: "true" })).toThrow();
  });

  it.each(["49", "60001", "2.5", "bad"])("rejects an unbounded slow-request threshold %s", (value) => {
    expect(() => loadConfig({ ...baseEnv(), SLOW_REQUEST_LOG_MS: value })).toThrow();
  });

  it.each(["1"])("reserves both lock and callback capacity (max %s)", max => {
    expect(() => loadConfig({ ...baseEnv(), DATABASE_POOL_MAX: max })).toThrow(/DATABASE_POOL_MAX/);
  });
  it("permits two runtime connections when the listener has its own pool", () => {
    expect(loadConfig({ ...baseEnv(), DATABASE_POOL_MAX: "2", DATABASE_LISTEN_URL: baseEnv().DATABASE_URL }).databasePoolMax).toBe(2);
    expect(loadConfig({ ...baseEnv(), DATABASE_POOL_MAX: "2" }).databasePoolMax).toBe(2);
  });
  it("separates API replica and worker roles without changing placement gates", () => {
    for (const role of ["api", "worker", "realtime", "combined"]) {
      expect(loadConfig({ ...baseEnv(), CONTROL_PLANE_PROCESS_ROLE: role }).processRole).toBe(role);
    }
    expect(() => loadConfig({ ...baseEnv(), CONTROL_PLANE_PROCESS_ROLE: "all" })).toThrow(/CONTROL_PLANE_PROCESS_ROLE/);
  });
  it("keeps the immediate shutdown unless a bounded drain window is configured", () => {
    expect(loadConfig({ ...baseEnv(), CONTROL_PLANE_DRAIN_SECONDS: "30" }).shutdownDrainMs).toBe(30_000);
    for (const value of ["-1", "121", "2.5", "bad"])
      expect(() => loadConfig({ ...baseEnv(), CONTROL_PLANE_DRAIN_SECONDS: value })).toThrow(/CONTROL_PLANE_DRAIN_SECONDS/);
  });
  const psFixture = new URL("postgres://region.horizon.psdb.cloud:5432/zeros?sslmode=verify-full");
  psFixture.username = "app.branchtest";
  psFixture.password = "private-pass";
  const ps = psFixture.href;
  it.each([
    ps.replace(":5432", ":6432"), ps.replace("app.branchtest", "app.branchtest%7Creplica"),
    ps.replace("?sslmode=verify-full", ""), ps.replace("verify-full", "no-verify"),
    ps + "&sslrootcert=system", ps + "&host=other.test", ps + "&sslmode=disable", ps + "&ssl=false",
    "https://database.test/zeros", "not-a-database-url",
  ])("rejects unsafe database connection profile %# without exposing credentials", databaseUrl => {
    let error: unknown;
    try { loadConfig({ ...baseEnv(), DATABASE_URL: databaseUrl }); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("DATABASE_URL");
    expect(String(error)).not.toContain("private-pass");
  });
  it.each(["DATABASE_LISTEN_URL", "DATABASE_MIGRATION_URL"])("requires %s to target the same PlanetScale branch and database", key => {
    const env = { ...baseEnv(), DATABASE_URL: ps };
    expect(() => loadConfig({ ...env, [key]: ps.replace("app.branchtest", "migrator.otherbranch") })).toThrow(new RegExp(key));
    expect(() => loadConfig({ ...env, [key]: ps.replace("/zeros?", "/other?") })).toThrow(new RegExp(key));
    expect(loadConfig({ ...env, [key]: ps.replace("app.branchtest", "migrator.branchtest") }).databaseUrl).toBe(ps);
  });
});

describe("trace export configuration", () => {
  it("disables tracing unless an endpoint is configured", () => {
    const config = loadConfig(baseEnv());
    expect(config.tracesUrl).toBeUndefined();
    expect(config.traceSampleRatio).toBe(0);
    for (const value of ["", "   "])
      expect(loadConfig({ ...baseEnv(), OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: value }).tracesUrl).toBeUndefined();
  });

  it("accepts https endpoints and plain http only on private hosts", () => {
    expect(loadConfig({ ...baseEnv(), OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://tempo.example.com/v1/traces" }).tracesUrl)
      .toBe("https://tempo.example.com/v1/traces");
    for (const value of ["http://tempo.railway.internal:4318/v1/traces", "http://localhost:4318/v1/traces"])
      expect(loadConfig({ ...baseEnv(), OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: value }).tracesUrl).toBe(value);
  });

  it.each([
    "http://tempo.example.com/v1/traces",
    "https://user:pass@tempo.example.com/v1/traces",
    "https://tempo.example.com/v1/traces?x=1",
    "not a url",
  ])("rejects trace endpoint %s", value => {
    expect(() => loadConfig({ ...baseEnv(), OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: value }))
      .toThrow(/OTEL_EXPORTER_OTLP_TRACES_ENDPOINT/);
  });

  it("bounds the trace sample ratio to 0 through 1", () => {
    expect(loadConfig({ ...baseEnv(), CONTROL_PLANE_TRACE_SAMPLE_RATIO: "0.25" }).traceSampleRatio).toBe(0.25);
    for (const value of ["1.5", "-0.1"])
      expect(() => loadConfig({ ...baseEnv(), CONTROL_PLANE_TRACE_SAMPLE_RATIO: value })).toThrow();
  });
});

function validEnv(): NodeJS.ProcessEnv {
  return {
    ...baseEnv(),
    GITHUB_APP_ID: "123456",
    GITHUB_APP_CLIENT_ID: "Iv1.test",
    GITHUB_APP_CLIENT_SECRET: "client-secret-for-tests",
    GITHUB_APP_SLUG: "zeros-test",
    GITHUB_OAUTH_CALLBACK_URL:
      "https://api.example.com/v1/github/oauth/callback",
  };
}

describe("WorkOS authentication configuration", () => {
  it("loads the explicit WorkOS resource-server contract", () => {
    const config = loadConfig(baseEnv());
    expect(config.auth).toEqual({
      provider: "workos",
      issuer: "https://identity.example.com/user_management/client_web",
      jwksUrl: "https://identity.example.com/sso/jwks/client_web",
      audience: "https://api.zeros.build",
      webClientId: "client_web",
      desktopClientId: "client_desktop",
    });
    expect(config.workos).toEqual({
      appOrigin: "https://app.zeros.build",
      opsOrigin: null,
      apiKey: "workos-api-key-for-tests",
      cookiePassword: "cookie-password-for-testscookie-password-for-tests",
      webhookSecret: "webhook-secret-for-tests",
    });
    expect(config.inviteLinkBase).toBe("https://app.zeros.build/invite");
  });

  it("validates a separate Ops origin without making it an identity authority", () => {
    const config = loadConfig({
      ...baseEnv(),
      OPS_ORIGIN: "https://ops.zeros.build",
    });
    expect(config.workos?.opsOrigin).toBe("https://ops.zeros.build");
    expect(() =>
      loadConfig({
        ...baseEnv(),
        OPS_ORIGIN: "https://app.zeros.build",
      }),
    ).toThrow(/separate origins/);
  });

  it("refuses to send WorkOS invitations through another app origin", () => {
    expect(() =>
      loadConfig({
        ...baseEnv(),
        INVITE_LINK_BASE: "https://app-alpha.zeros.build/invite",
      }),
    ).toThrow(/INVITE_LINK_BASE.*APP_ORIGIN/);
  });

  it.each([
    "http://app.zeros.build/invite",
    "https://user:secret@app.zeros.build/invite",
    "https://app.zeros.build/invite/redirect",
    "https://app.zeros.build/invite?next=elsewhere",
    "https://app.zeros.build/invite#fragment",
  ])("rejects a non-canonical invitation endpoint: %s", (inviteLinkBase) => {
    expect(() =>
      loadConfig({
        ...baseEnv(),
        INVITE_LINK_BASE: inviteLinkBase,
      }),
    ).toThrow(/INVITE_LINK_BASE/);
  });

  it("fails closed when WorkOS client IDs are missing or shared", () => {
    const missingDesktop = baseEnv();
    delete missingDesktop.AUTH_DESKTOP_CLIENT_ID;
    expect(() => loadConfig(missingDesktop)).toThrow(/AUTH_DESKTOP_CLIENT_ID/);

    expect(() =>
      loadConfig({
        ...baseEnv(),
        AUTH_DESKTOP_CLIENT_ID: "client_web",
      }),
    ).toThrow(/must be different/);
  });

  it.each([["alpha", "zeros-ios-alpha"], ["production", "zeros-ios"]] as const)(
    "enables the optional %s iOS application and its scheme together", (channel, scheme) => {
      const env = { ...baseEnv(), RAILWAY_ENVIRONMENT_NAME: channel };
      const enabled = loadConfig({ ...env, AUTH_IOS_CLIENT_ID: "client_phone" });
      expect([enabled.auth.iosClientId, enabled.auth.iosScheme]).toEqual(["client_phone", scheme]);
      const disabled = loadConfig({ ...env, AUTH_IOS_CLIENT_ID: " " });
      expect([disabled.auth.iosClientId, disabled.auth.iosScheme]).toEqual([undefined, undefined]);
      for (const value of ["client_web", "client_desktop", "invalid"]) {
        expect(() => loadConfig({ ...env, AUTH_IOS_CLIENT_ID: value })).toThrow(/AUTH_IOS_CLIENT_ID/);
      }
    },
  );

  it.each([["alpha", "zeros-android-alpha"], ["production", "zeros-android"]] as const)(
    "enables the optional %s Android application beside iOS, with an ID of its own", (channel, scheme) => {
      const env = { ...baseEnv(), RAILWAY_ENVIRONMENT_NAME: channel, AUTH_IOS_CLIENT_ID: "client_phone" };
      const enabled = loadConfig({ ...env, AUTH_ANDROID_CLIENT_ID: "client_android" });
      expect([enabled.auth.androidClientId, enabled.auth.androidScheme, enabled.auth.iosClientId]).toEqual(["client_android", scheme, "client_phone"]);
      const disabled = loadConfig({ ...env, AUTH_ANDROID_CLIENT_ID: " " });
      expect([disabled.auth.androidClientId, disabled.auth.androidScheme]).toEqual([undefined, undefined]);
      for (const value of ["client_web", "client_desktop", "client_phone", "invalid"]) {
        expect(() => loadConfig({ ...env, AUTH_ANDROID_CLIENT_ID: value })).toThrow(/AUTH_ANDROID_CLIENT_ID/);
      }
    },
  );

  it("ignores even a malformed iOS ID in Development without logging its value, and stays quiet when blank", () => {
    const warn = vi.fn(), diagnostics = { warn, error: vi.fn() };
    const ignored = loadConfig({ ...baseEnv(), AUTH_IOS_CLIENT_ID: "invalid-value" }, diagnostics);
    expect([ignored.auth.iosClientId, ignored.auth.iosScheme]).toEqual([undefined, undefined]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0]).includes("invalid-value")).toBe(false);
    loadConfig({ ...baseEnv(), AUTH_IOS_CLIENT_ID: "  " }, diagnostics);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("requires Railway-owned browser credentials", () => {
    for (const name of [
      "APP_ORIGIN",
      "WORKOS_API_KEY",
      "WORKOS_COOKIE_PASSWORD",
      "WORKOS_WEBHOOK_SECRET",
    ] as const) {
      const missing = baseEnv();
      delete missing[name];
      expect(() => loadConfig(missing)).toThrow(new RegExp(name));
    }
  });

  it("checks WorkOS secret lengths after trimming environment whitespace", () => {
    expect(() =>
      loadConfig({
        ...baseEnv(),
        WORKOS_COOKIE_PASSWORD: ` ${"x".repeat(30)} `,
      }),
    ).toThrow(/WORKOS_COOKIE_PASSWORD/);
    expect(() =>
      loadConfig({
        ...baseEnv(),
        WORKOS_WEBHOOK_SECRET: ` ${"x".repeat(14)} `,
      }),
    ).toThrow(/WORKOS_WEBHOOK_SECRET/);
  });

  it("rejects an unsafe or path-bearing WorkOS app origin", () => {
    expect(() =>
      loadConfig({ ...baseEnv(), APP_ORIGIN: "http://app.zeros.build" }),
    ).toThrow(/APP_ORIGIN/);
    expect(() =>
      loadConfig({
        ...baseEnv(),
        APP_ORIGIN: "https://app.zeros.build/path",
      }),
    ).toThrow(/APP_ORIGIN/);
  });

  it("accepts only WorkOS as the authentication provider", () => {
    expect(loadConfig(baseEnv()).auth.provider).toBe("workos");
    for (const value of ["", "workos", " WorkOS "]) {
      expect(loadConfig({ ...baseEnv(), AUTH_PROVIDER: value }).auth.provider).toBe("workos");
    }
    expect(() => loadConfig({ ...baseEnv(), AUTH_PROVIDER: "auth0" })).toThrow(/AUTH_PROVIDER/);
  });
});

describe("GitHub backend configuration", () => {
  it("reads the confidential App configuration as one block", () => {
    const config = loadConfig(validEnv());
    expect(config.github).toMatchObject({
      appId: 123456,
      clientId: "Iv1.test",
      appSlug: "zeros-test",
      variantKey: "github.com",
      webBaseUrl: "https://github.com",
      apiBaseUrl: "https://api.github.com",
      completionPageUrl: "https://app.zeros.build/github/connected",
    });
  });

  it("allows each control-plane environment to select its completion page", () => {
    expect(
      loadConfig({
        ...validEnv(),
        GITHUB_COMPLETION_PAGE_URL:
          "https://preview.example.com/github/connected",
      }).github?.completionPageUrl,
    ).toBe("https://preview.example.com/github/connected");
  });

  it("accepts an optional backend-only RSA key for cloud installation tokens", () => {
    const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    expect(
      loadConfig({
        ...validEnv(),
        GITHUB_APP_PRIVATE_KEY: privateKey.replaceAll("\n", "\\n"),
      }).github?.privateKey,
    ).toBe(privateKey.trim());
  });

  // The regression this guards is a whole-service outage: loadConfig() runs at
  // module scope in index.ts, so a throw here took teams, invitations, settings
  // and /healthz down with GitHub — and on Railway that is a crash loop.
  it("boots without any GitHub App configuration and disables only GitHub", () => {
    const config = loadConfig(baseEnv());

    expect(config.github).toBeNull();
    expect(config.auth.audience).toBe("https://api.zeros.build");
    expect(config.databaseUrl).toContain("postgres://");
  });

  it("keeps booting — loudly — when the GitHub block is incomplete", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const env = validEnv();
    delete env.GITHUB_APP_CLIENT_SECRET;

    const config = loadConfig(env);

    expect(config.github).toBeNull();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("GITHUB_APP_CLIENT_SECRET"),
    );
    error.mockRestore();
  });

  it("disables GitHub rather than the service for a non-HTTPS callback in production", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const config = loadConfig({
      ...validEnv(),
      NODE_ENV: "production",
      GITHUB_OAUTH_CALLBACK_URL:
        "http://127.0.0.1:8080/v1/github/oauth/callback",
    });

    expect(config.github).toBeNull();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("HTTPS"));
    error.mockRestore();
  });

  it("allows a dev loopback callback outside production", () => {
    expect(
      loadConfig({
        ...validEnv(),
        GITHUB_OAUTH_CALLBACK_URL:
          "http://127.0.0.1:8080/v1/github/oauth/callback",
      }).github?.oauthCallbackUrl,
    ).toBe("http://127.0.0.1:8080/v1/github/oauth/callback");
  });

  it("allows a dev loopback completion page outside production", () => {
    expect(
      loadConfig({
        ...validEnv(),
        GITHUB_COMPLETION_PAGE_URL: "http://127.0.0.1:8788/github/connected",
      }).github?.completionPageUrl,
    ).toBe("http://127.0.0.1:8788/github/connected");
  });

  it("disables GitHub for a non-HTTPS completion page in production", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const config = loadConfig({
      ...validEnv(),
      NODE_ENV: "production",
      GITHUB_COMPLETION_PAGE_URL: "http://127.0.0.1:8788/github/connected",
    });

    expect(config.github).toBeNull();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("GITHUB_COMPLETION_PAGE_URL"),
    );
    error.mockRestore();
  });

  it("rejects credential-bearing or ambiguous GitHub service URLs", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      loadConfig({
        ...validEnv(),
        GITHUB_WEB_BASE_URL: "https://user:pass@github.example/",
      }).github,
    ).toBeNull();
    expect(
      loadConfig({
        ...validEnv(),
        GITHUB_API_BASE_URL: "https://api.github.example/v3?target=other",
      }).github,
    ).toBeNull();
    expect(
      loadConfig({
        ...validEnv(),
        GITHUB_COMPLETION_PAGE_URL:
          "https://preview.example/github/connected#stale-handoff",
      }).github,
    ).toBeNull();
    error.mockRestore();
    expect(
      loadConfig({
        ...validEnv(),
        GITHUB_API_BASE_URL: "https://github.example/api/v3/",
      }).github?.apiBaseUrl,
    ).toBe("https://github.example/api/v3");
  });

  // Rotating the OAuth client secret is routine. When it doubles as the
  // refresh-binding key, every outstanding binding stops verifying at once and
  // the desktop prompts the whole fleet to reconnect.
  it("lets the refresh-binding key be set independently of the client secret", () => {
    expect(loadConfig(validEnv()).github).toMatchObject({
      refreshBindingKeys: { 1: "client-secret-for-tests" },
      currentRefreshBindingKeyVersion: 1,
      refreshBindingKeysDedicated: false,
    });
    expect(
      loadConfig({
        ...validEnv(),
        GITHUB_REFRESH_BINDING_SECRET: "a-separate-binding-key-value",
      }).github,
    ).toMatchObject({
      refreshBindingKeys: { 1: "a-separate-binding-key-value" },
      currentRefreshBindingKeyVersion: 1,
      refreshBindingKeysDedicated: true,
    });
  });

  it("keeps the account GitHub connection off unless it is enabled", () => {
    expect(loadConfig(validEnv()).github?.accountConnection).toBe(false);
    expect(loadConfig({ ...validEnv(), GITHUB_ACCOUNT_CONNECTION_ENABLED: "false" }).github?.accountConnection).toBe(false);
    expect(loadConfig({ ...validEnv(), GITHUB_ACCOUNT_CONNECTION_ENABLED: "true" }).github?.accountConnection).toBe(true);
  });

  it("signs with the current keyring version and keeps earlier versions for verification", () => {
    const github = loadConfig({
      ...validEnv(),
      GITHUB_REFRESH_BINDING_SECRET: "today-binding-key-value",
      GITHUB_REFRESH_BINDING_KEYS_JSON: JSON.stringify({ 2: "next-binding-key-value" }),
      GITHUB_REFRESH_BINDING_CURRENT_KEY_VERSION: "2",
    }).github;
    expect(github).toMatchObject({
      refreshBindingKeys: { 1: "today-binding-key-value", 2: "next-binding-key-value" },
      currentRefreshBindingKeyVersion: 2,
    });
    expect(Object.values(github!.refreshBindingKeys)).not.toContain("client-secret-for-tests");
  });

  it.each([
    [{ GITHUB_REFRESH_BINDING_KEYS_JSON: JSON.stringify({ 1: "first-binding-key", 2: "second-binding-key" }) }, /CURRENT_KEY_VERSION is required/],
    [{ GITHUB_REFRESH_BINDING_KEYS_JSON: JSON.stringify({ 1: "first-binding-key" }), GITHUB_REFRESH_BINDING_CURRENT_KEY_VERSION: "2" }, /not present in the keyring/],
    [{ GITHUB_REFRESH_BINDING_KEYS_JSON: JSON.stringify({ 1: "first-binding-key" }), GITHUB_REFRESH_BINDING_SECRET: "a-different-binding-key" }, /conflicting refresh-binding key version 1/],
    [{ GITHUB_REFRESH_BINDING_KEYS_JSON: "[]" }, /1-32 key versions/],
    [{ GITHUB_REFRESH_BINDING_KEYS_JSON: JSON.stringify({ 0: "first-binding-key" }) }, /integers from 1 through 65535/],
    [{ GITHUB_REFRESH_BINDING_KEYS_JSON: JSON.stringify({ 1: "short" }) }, /at least 16 characters/],
    [{ GITHUB_REFRESH_BINDING_KEYS_JSON: JSON.stringify({ 1: 12345678901234567 }) }, /at least 16 characters/],
  ])("disables GitHub outside official deployments for an invalid keyring %#", (patch, reason) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(loadConfig({ ...validEnv(), ...patch }).github).toBeNull();
    expect(error).toHaveBeenCalledWith(expect.stringMatching(reason));
    error.mockRestore();
  });
});

describe("refresh-binding keys in official Railway deployments", () => {
  const official = (name: "alpha" | "production") => {
    const host = name === "production" ? "" : `-${name}`;
    return {
      ...validEnv(),
      AUTH_AUDIENCE: `https://api${host}.zeros.build`,
      APP_ORIGIN: `https://app${host}.zeros.build`,
      INVITE_LINK_BASE: `https://app${host}.zeros.build/invite`,
      OPS_ORIGIN: `https://ops${host}.zeros.build`,
      RAILWAY_PROJECT_ID: "project-1",
      RAILWAY_ENVIRONMENT_NAME: name,
      RAILWAY_GIT_BRANCH: name === "alpha" ? "main" : "release/1.2.3",
    };
  };

  // Disabling GitHub here would strand every connected desktop; a failed boot
  // keeps the previous deployment serving behind /healthz instead.
  it.each(["alpha", "production"] as const)("refuses to boot %s without a dedicated binding key", (name) => {
    expect(() => loadConfig(official(name))).toThrow(
      new RegExp(`Railway ${name} GitHub App: GITHUB_REFRESH_BINDING_SECRET or GITHUB_REFRESH_BINDING_KEYS_JSON is required`),
    );
    expect(loadConfig({ ...official(name), GITHUB_REFRESH_BINDING_SECRET: "client-secret-for-tests" }).github)
      .toMatchObject({ refreshBindingKeys: { 1: "client-secret-for-tests" }, refreshBindingKeysDedicated: true });
  });

  it("refuses to boot with an invalid keyring instead of disabling GitHub", () => {
    expect(() => loadConfig({ ...official("production"), GITHUB_REFRESH_BINDING_KEYS_JSON: "not json" }))
      .toThrow(/Railway production GitHub App: GITHUB_REFRESH_BINDING_KEYS_JSON must be a JSON object/);
    expect(() => loadConfig({ ...official("alpha"), GITHUB_REFRESH_BINDING_SECRET: "short" }))
      .toThrow(/Railway alpha GitHub App: GITHUB_REFRESH_BINDING_SECRET/);
  });

  it("keeps an absent GitHub App block optional", () => {
    const { GITHUB_APP_ID: _id, GITHUB_APP_CLIENT_ID: _client, GITHUB_APP_CLIENT_SECRET: _secret,
      GITHUB_APP_SLUG: _slug, GITHUB_OAUTH_CALLBACK_URL: _callback, ...withoutGithub } = official("alpha");
    expect(loadConfig(withoutGithub).github).toBeNull();
  });

  it("lets a self-hosted Railway template keep the client-secret fallback with a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(loadConfig({ ...validEnv(), RAILWAY_PROJECT_ID: "project-1", ZEROS_SELF_HOSTED: "true" }).github)
      .toMatchObject({ refreshBindingKeysDedicated: false });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Set GITHUB_REFRESH_BINDING_SECRET"));
    warn.mockRestore();
  });
});

describe("feedback backend configuration", () => {
  it("keeps feedback optional when no destination is configured", () => {
    expect(loadConfig(baseEnv()).feedback).toBeNull();
  });

  it("loads Intercom and Linear credentials only on the backend", () => {
    const feedback = loadConfig({
      ...baseEnv(),
      INTERCOM_TOKEN: "test-intercom-token",
      INTERCOM_REGION: "eu",
      INTERCOM_ADMIN_ID: "admin-1",
      INTERCOM_TAG_IDS: '{"bug":"tag-1"}',
      INTERCOM_APP_ID: "workspace-1",
      LINEAR_API_KEY: "test-linear-key",
      LINEAR_TEAM_ID: "team-1",
      LINEAR_LABEL_IDS: '{"feature":"label-1"}',
      POSTHOG_PROJECT_URL: "https://eu.posthog.com/project/123/",
    }).feedback;

    expect(feedback).toEqual({
      intercom: {
        token: "test-intercom-token",
        region: "eu",
        adminId: "admin-1",
        tagIds: { bug: "tag-1" },
        appId: "workspace-1",
      },
      linear: {
        apiKey: "test-linear-key",
        teamId: "team-1",
        labelIds: { feature: "label-1" },
      },
      posthogProjectUrl: "https://eu.posthog.com/project/123",
    });
  });

  it("normalizes legacy issue maps into the canonical bug mapping", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const feedback = loadConfig({
      ...baseEnv(),
      INTERCOM_TOKEN: "test-intercom-token",
      INTERCOM_ADMIN_ID: "admin-1",
      INTERCOM_TAG_IDS: '{"issue":"legacy-issue-tag"}',
      LINEAR_API_KEY: "test-linear-key",
      LINEAR_TEAM_ID: "team-1",
      LINEAR_LABEL_IDS:
        '{"issue":"legacy-issue-label","bug":"canonical-bug-label"}',
    }).feedback;

    expect(feedback?.intercom?.tagIds).toEqual({
      bug: "legacy-issue-tag",
    });
    expect(feedback?.linear?.labelIds).toEqual({
      bug: "canonical-bug-label",
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('legacy "issue"'),
    );
    warn.mockRestore();
  });

  it("disables only an incomplete destination and keeps the service bootable", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const feedback = loadConfig({
      ...baseEnv(),
      INTERCOM_REGION: "au",
      LINEAR_API_KEY: "test-linear-key",
      LINEAR_TEAM_ID: "team-1",
    }).feedback;

    expect(feedback?.intercom).toBeNull();
    expect(feedback?.linear?.teamId).toBe("team-1");
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("INTERCOM_TOKEN is missing"),
    );
    error.mockRestore();
  });

  it("does not send to the wrong Intercom region when the region is invalid", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const feedback = loadConfig({
      ...baseEnv(),
      INTERCOM_TOKEN: "test-intercom-token",
      INTERCOM_REGION: "mars",
    }).feedback;

    expect(feedback).toBeNull();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("DISABLED"));
    error.mockRestore();
  });

  it("ignores malformed optional maps without disabling delivery", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const feedback = loadConfig({
      ...baseEnv(),
      INTERCOM_TOKEN: "test-intercom-token",
      INTERCOM_TAG_IDS: "not-json",
      LINEAR_API_KEY: "test-linear-key",
      LINEAR_TEAM_ID: "team-1",
      LINEAR_LABEL_IDS: '{"unknown":"label"}',
      POSTHOG_PROJECT_URL: "http://not-secure.example/project/1",
    }).feedback;

    expect(feedback?.intercom?.tagIds).toEqual({});
    expect(feedback?.linear?.labelIds).toEqual({});
    expect(feedback?.posthogProjectUrl).toBeNull();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

describe("Railway deployment environment isolation", () => {
  it("accepts the matching Alpha and release-branch Production wiring", () => {
    for (const [name, audience, appOrigin, opsOrigin, branch] of [
      ["alpha", "https://api-alpha.zeros.build", "https://app-alpha.zeros.build", "https://ops-alpha.zeros.build", "main"],
      ["production", "https://api.zeros.build", "https://app.zeros.build", "https://ops.zeros.build", "release/1.2.3"],
    ] as const) {
      expect(() =>
        loadConfig({
          ...baseEnv(),
          AUTH_AUDIENCE: audience,
          APP_ORIGIN: appOrigin,
          OPS_ORIGIN: opsOrigin,
          INVITE_LINK_BASE: `${appOrigin}/invite`,
          RAILWAY_PROJECT_ID: "project-1",
          RAILWAY_ENVIRONMENT_NAME: name,
          RAILWAY_GIT_BRANCH: branch,
        }),
      ).not.toThrow();
    }
  });

  it("refuses the retired Beta Railway environment even with its former wiring", () => {
    expect(() =>
      loadConfig({
        ...baseEnv(),
        AUTH_AUDIENCE: "https://api-beta.zeros.build",
        APP_ORIGIN: "https://app-beta.zeros.build",
        INVITE_LINK_BASE: "https://app-beta.zeros.build/invite",
        RAILWAY_PROJECT_ID: "project-1",
        RAILWAY_ENVIRONMENT_NAME: "beta",
        RAILWAY_GIT_BRANCH: "release/1.2.3",
      }),
    ).toThrow(/retired/);
  });

  it("refuses an explicitly retired environment name without a project id or when self-hosted", () => {
    for (const extra of [{}, { RAILWAY_PROJECT_ID: "project-1", ZEROS_SELF_HOSTED: "true" }])
      for (const name of ["beta", " Beta "])
        expect(() => loadConfig({ ...baseEnv(), ...extra, RAILWAY_ENVIRONMENT_NAME: name, OPS_ORIGIN: "https://ops.example.test" }))
          .toThrow(/retired/);
  });

  it("rejects an unknown Railway environment or cross-environment audience", () => {
    expect(() =>
      loadConfig({
        ...baseEnv(),
        RAILWAY_PROJECT_ID: "project-1",
        RAILWAY_ENVIRONMENT_NAME: "staging",
      }),
    ).toThrow(/must be named alpha or production/);
    expect(() =>
      loadConfig({
        ...baseEnv(),
        RAILWAY_PROJECT_ID: "project-1",
        RAILWAY_ENVIRONMENT_NAME: "alpha",
        RAILWAY_GIT_BRANCH: "main",
      }),
    ).toThrow(/api-alpha/);
  });

  it("rejects a WorkOS browser origin from another Railway channel", () => {
    expect(() =>
      loadConfig({
        ...baseEnv(),
        AUTH_AUDIENCE: "https://api-alpha.zeros.build",
        APP_ORIGIN: "https://app.zeros.build",
        RAILWAY_PROJECT_ID: "project-1",
        RAILWAY_ENVIRONMENT_NAME: "alpha",
        RAILWAY_GIT_BRANCH: "main",
      }),
    ).toThrow(/APP_ORIGIN must be https:\/\/app-alpha\.zeros\.build/);
  });

  it("requires the isolated Ops origin in WorkOS Alpha and Production", () => {
    const alpha = {
      ...baseEnv(),
      AUTH_AUDIENCE: "https://api-alpha.zeros.build",
      APP_ORIGIN: "https://app-alpha.zeros.build",
      INVITE_LINK_BASE: "https://app-alpha.zeros.build/invite",
      RAILWAY_PROJECT_ID: "project-1",
      RAILWAY_ENVIRONMENT_NAME: "alpha",
      RAILWAY_GIT_BRANCH: "main",
    };
    expect(() => loadConfig(alpha)).toThrow(
      /OPS_ORIGIN must be https:\/\/ops-alpha\.zeros\.build/,
    );
    expect(() =>
      loadConfig({ ...alpha, OPS_ORIGIN: "https://ops-alpha.zeros.build" }),
    ).not.toThrow();
  });

  it("refuses a Git-connected production deployment directly from main", () => {
    expect(() =>
      loadConfig({
        ...baseEnv(),
        OPS_ORIGIN: "https://ops.zeros.build",
        RAILWAY_PROJECT_ID: "project-1",
        RAILWAY_ENVIRONMENT_NAME: "production",
        RAILWAY_GIT_BRANCH: "main",
      }),
    ).toThrow(/expected release\/X\.Y\.Z/);
  });

  it("refuses hosted deployments whose source branch cannot be proven", () => {
    expect(() =>
      loadConfig({
        ...baseEnv(),
        OPS_ORIGIN: "https://ops.zeros.build",
        RAILWAY_PROJECT_ID: "project-1",
        RAILWAY_ENVIRONMENT_NAME: "production",
      }),
    ).toThrow(/requires a Git-connected deployment/);
  });

  it("allows an explicit self-hosted Railway template to use provided domains", () => {
    expect(() =>
      loadConfig({
        ...baseEnv(),
        AUTH_AUDIENCE: "https://zeros-api-template.up.railway.app",
        APP_ORIGIN: "https://zeros-app-template.up.railway.app",
        RAILWAY_PROJECT_ID: "customer-project",
        RAILWAY_ENVIRONMENT_NAME: "production",
        RAILWAY_GIT_BRANCH: "main",
        ZEROS_SELF_HOSTED: "true",
      }),
    ).not.toThrow();
    expect(() =>
      loadConfig({ ...baseEnv(), ZEROS_SELF_HOSTED: "yes" }),
    ).toThrow(/ZEROS_SELF_HOSTED/);
  });

  it("keeps the WorkOS browser and public API on separate origins", () => {
    expect(() =>
      loadConfig({
        ...baseEnv(),
        AUTH_AUDIENCE: "https://zeros-template.up.railway.app",
        APP_ORIGIN: "https://zeros-template.up.railway.app",
        ZEROS_SELF_HOSTED: "true",
      }),
    ).toThrow(/separate origins/);
  });
});

describe("enrolled hosts", () => {
  const secret = "ab".repeat(32), dev = { ...baseEnv(), REMOTE_MACHINES_ENABLED: "on", REMOTE_DIRECTORY_SECRETS: `1:${secret}, 2:${"cd".repeat(32)}` };

  it("keeps personal enrollment at its original limit until many devices are enabled", () => {
    expect(loadConfig(dev).remoteMachines).not.toHaveProperty("manyDevices");
    expect(loadConfig({ ...dev, MANY_DEVICES: "1" }).remoteMachines).not.toHaveProperty("manyDevices");
    expect(loadConfig({ ...dev, REMOTE_MANY_DEVICES: "1" }).remoteMachines).toHaveProperty("manyDevices", true);
    expect(loadConfig({ ...dev, REMOTE_MANY_DEVICES: "0" }).remoteMachines).not.toHaveProperty("manyDevices");
  });

  it("are off unless turned on, with a signing secret", () => {
    expect(loadConfig(baseEnv()).remoteMachines).toBeUndefined();
    expect(loadConfig({ ...baseEnv(), REMOTE_DIRECTORY_SECRETS: `1:${secret}` }).remoteMachines).toBeUndefined();
    expect(loadConfig(dev).remoteMachines?.secrets.map(row => [row.sequence, row.secret.length])).toEqual([[1, 32], [2, 32]]);
    expect(() => loadConfig({ ...dev, REMOTE_MACHINES_ENABLED: "yes" })).toThrow("REMOTE_MACHINES_ENABLED must be off, on or paused");
    expect(loadConfig(dev).remoteMachines).not.toHaveProperty("paused");
    expect(loadConfig({ ...dev, REMOTE_MACHINES_ENABLED: "Paused" }).remoteMachines).toEqual({ ...loadConfig(dev).remoteMachines, paused: true });
  });

  it("are for staff until the server says for everyone", () => {
    for (const REMOTE_MACHINES_FOR of [undefined, "", " ", "staff"]) expect(loadConfig({ ...dev, REMOTE_MACHINES_FOR }).remoteMachines).not.toHaveProperty("everyone");
    expect(loadConfig({ ...dev, REMOTE_MACHINES_FOR: " Everyone " }).remoteMachines).toEqual({ ...loadConfig(dev).remoteMachines, everyone: true });
    for (const REMOTE_MACHINES_FOR of ["on", "all", "true"]) expect(() => loadConfig({ ...dev, REMOTE_MACHINES_FOR })).toThrow("REMOTE_MACHINES_FOR must be staff or everyone");
    expect(loadConfig({ ...baseEnv(), REMOTE_MACHINES_FOR: "everyone" }).remoteMachines).toBeUndefined();
  });

  it.each(["alpha", "production"])("have a Relay secret of their own in %s", channel => {
    const alpha = { ...dev, RAILWAY_ENVIRONMENT_NAME: channel }, next = "ef".repeat(32);
    const relay = (REMOTE_RELAY_SECRET: string) => loadConfig({ ...alpha, REMOTE_RELAY_SECRET }).remoteMachines?.relaySecrets?.map(row => [row.sequence, row.secret.toString("hex")]);
    expect(loadConfig({ ...alpha, REMOTE_RELAY_SECRET: secret }).remoteMachines?.secrets).toHaveLength(2);
    expect(loadConfig({ ...alpha, REMOTE_RELAY_SECRET: secret }).remoteMachines).not.toHaveProperty("countUsage");
    const counting = { ...alpha, REMOTE_RELAY_SECRET: secret, REMOTE_USAGE_ENABLED: "on" };
    expect(loadConfig(counting).remoteMachines).not.toHaveProperty("slowUsage");
    expect(loadConfig({ ...counting, REMOTE_USAGE_SLOW: "on" }).remoteMachines).toHaveProperty("slowUsage", true);
    expect(loadConfig({ ...counting, REMOTE_USAGE_ENABLED: "off", REMOTE_USAGE_SLOW: "on" }).remoteMachines).not.toHaveProperty("slowUsage");
    expect(loadConfig({ ...alpha, REMOTE_RELAY_SECRET: secret, REMOTE_USAGE_ENABLED: "on" }).remoteMachines).toHaveProperty("countUsage", true);
    expect(relay(secret)).toEqual([[1, secret]]);
    expect(relay(`1:${secret}`)).toEqual([[1, secret]]);
    // A secret taken out of use may go, the first one never: it names every account to the Relay.
    expect(relay(`1:${secret}, 3:${next}`)).toEqual([[1, secret], [3, next]]);
    for (const wrong of [`2:${next}`, `2:${next},1:${secret}`, `1:${secret},1:${next}`])
      expect(() => relay(wrong)).toThrow("REMOTE_RELAY_SECRET must begin with number 1");
    for (const value of [undefined, "", secret.slice(2), secret.toUpperCase(), `1:${secret},${next}`, `1:${secret},`]) {
      let message = "";
      try { loadConfig({ ...alpha, REMOTE_RELAY_SECRET: value }); } catch (error) { message = String(error); }
      expect(message).toContain("REMOTE_RELAY_SECRET must be 64 hex characters");
      expect(message).not.toContain(secret.slice(2));
    }
    expect(() => loadConfig({ ...dev, REMOTE_RELAY_SECRET: secret })).toThrow("is for Alpha and Production only");
    // Set before the switch, neither secret does anything.
    const without = loadConfig({ ...baseEnv(), RAILWAY_ENVIRONMENT_NAME: channel });
    for (const REMOTE_MACHINES_ENABLED of [undefined, "", "off"])
      expect(loadConfig({ ...alpha, REMOTE_MACHINES_ENABLED, REMOTE_RELAY_SECRET: secret })).toEqual(without);
  });

  it("refuse a Dev preview's GitHub proof everywhere but in one", () => {
    for (const channel of [undefined, "alpha", "production"]) for (const value of [secret, ""])
      expect(() => loadConfig({ ...baseEnv(), ...(channel && { RAILWAY_ENVIRONMENT_NAME: channel }), ZEROS_PREVIEW_GITHUB_PROOF: value }))
        .toThrow("ZEROS_PREVIEW_GITHUB_PROOF is for Zeros Dev previews only");
  });

  it.each(["", secret, `0:${secret}`, `1:${secret.slice(2)}`, `1:${secret},`])("refuse a secret that is not one, without repeating it: %#", value => {
    let message = "";
    try { loadConfig({ ...dev, REMOTE_DIRECTORY_SECRETS: value }); } catch (error) { message = String(error); }
    expect(message).toContain("REMOTE_DIRECTORY_SECRETS must be");
    expect(message).not.toContain(secret.slice(2));
  });
});
