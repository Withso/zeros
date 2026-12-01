// Negative-path tests for createAuthMiddleware — the single most
// security-critical function in the service. Every case here is a token the
// middleware MUST reject; the last case proves a fully-valid token gets past
// the checks (it reaches the DB layer, which is stubbed to throw a sentinel —
// the success path itself is covered by integration.test.ts with a real DB).
//
// No network: a throwaway RSA key pair is served from a local HTTP JWKS
// endpoint, and tokens are signed here with jose — same library, real
// signatures, real verification.

import http from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { Hono } from "hono";
import type pg from "pg";
import { createAuthMiddleware } from "./auth.js";
import type { Config } from "./config.js";
import { verifyPreviewDesktopBearer } from "./preview-workos-revocation.js";

const AUDIENCE = "https://api.zeros.build";
const ISSUER = "https://identity.test/user_management/client_web";
const WEB_CLIENT_ID = "client_web";
const DESKTOP_CLIENT_ID = "client_desktop";
const NS = "https://zeros.build/";

let privateKey: CryptoKey;
let wrongKey: CryptoKey;
let jwksServer: http.Server;
let app: Hono;
let config: Config;

/** A pool stub whose first touch throws a sentinel — reaching it proves the
 *  token cleared every auth check. */
const REACHED_DB = "REACHED_DB_SENTINEL";
const poolStub = {
  query: () => {
    throw new Error(REACHED_DB);
  },
  connect: () => {
    throw new Error(REACHED_DB);
  },
} as unknown as pg.Pool;

function b64url(input: string): string {
  return Buffer.from(input).toString("base64url");
}

/** Base claims for a token that would be fully valid. */
function validClaims(): Record<string, unknown> {
  return {
    sid: "session_example",
    client_id: WEB_CLIENT_ID,
    [`${NS}email`]: "user@example.com",
    [`${NS}email_verified`]: true,
    [`${NS}name`]: "Test User",
  };
}

async function sign(
  claims: Record<string, unknown>,
  opts: {
    key?: CryptoKey;
    issuer?: string;
    audience?: string;
    expiresIn?: string | false;
  } = {},
): Promise<string> {
  let jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(opts.issuer ?? ISSUER)
    .setAudience(opts.audience ?? AUDIENCE)
    .setSubject("user_example")
    .setJti("token_example")
    .setIssuedAt();
  if (opts.expiresIn !== false) jwt = jwt.setExpirationTime(opts.expiresIn ?? "1h");
  return jwt.sign(opts.key ?? privateKey);
}

async function request(token?: string): Promise<Response> {
  return app.request("/v1/me", {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

beforeAll(async () => {
  const real = await generateKeyPair("RS256");
  const imposter = await generateKeyPair("RS256");
  privateKey = real.privateKey;
  wrongKey = imposter.privateKey;

  const jwk = { ...(await exportJWK(real.publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
  jwksServer = http.createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
  const address = jwksServer.address();
  const port = typeof address === "object" && address ? address.port : 0;

  config = {
    databaseUrl: "postgres://unused",
    auth: {
      provider: "workos",
      issuer: ISSUER,
      jwksUrl: `http://127.0.0.1:${port}/jwks.json`,
      audience: AUDIENCE,
      webClientId: WEB_CLIENT_ID,
      desktopClientId: DESKTOP_CLIENT_ID,
    },
    workos: null,
    port: 0,
    isProduction: false,
    feedback: null,
    github: {
      appId: 123,
      clientId: "Iv1.test",
      clientSecret: "test-client-secret",
      appSlug: "zeros-test",
      oauthCallbackUrl: "http://127.0.0.1/github/callback",
      webBaseUrl: "https://github.test",
      apiBaseUrl: "https://api.github.test",
      variantKey: "github.com",
      desktopSchemes: [
        "zeros",
        "zeros-alpha",
        "zeros-dev",
      ],
    },
  };

  app = new Hono();
  app.use("/v1/*", createAuthMiddleware(config, poolStub));
  app.get("/v1/me", (c) => c.json({ ok: true }));
  // Surface the sentinel so the "valid token reaches the DB" case is assertable.
  app.onError((err, c) => c.json({ error: { message: err.message } }, 500));
});

afterAll(async () => {
  await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
});

it("verifies the exact desktop session for preview revocation", async () => {
  const verify = verifyPreviewDesktopBearer(config.auth);
  const desktop = { ...validClaims(), client_id: DESKTOP_CLIENT_ID };
  await expect(verify(await sign(desktop))).resolves.toEqual({ subject: "user_example", sessionId: "session_example" });
  await expect(verify(await sign(validClaims()))).rejects.toThrow();
  await expect(verify(await sign(desktop, { key: wrongKey }))).rejects.toThrow();
  await expect(verify(await sign(desktop, { expiresIn: "-1h" }))).rejects.toThrow();
});

it("authenticates a preview fixture through Internal before resolving its product account", async () => {
  const previewWorkOS = { id: "leaseabc", proof: "a".repeat(64), appOrigin: "https://dev-app.zeros.build" };
  const previewApp = new Hono();
  previewApp.use("/v1/*", createAuthMiddleware({ ...config, previewWorkOS }, poolStub));
  previewApp.get("/v1/me", (c) => c.json({ ok: true }));
  previewApp.onError((err, c) => c.json({ error: { message: err.message } }, 500));
  const requestPreview = (token: string) => previewApp.request("/v1/me", {
    headers: { authorization: `Bearer ${token}` },
  });
  const desktop = await sign({ ...validClaims(), client_id: DESKTOP_CLIENT_ID, [`${NS}email`]: "zd-test-101@zeros.build" });
  const fetchLocal = globalThis.fetch;
  const ownership = vi.fn<() => Promise<Response>>();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === config.auth.jwksUrl) return fetchLocal(input, init);
    expect(String(input)).toBe("https://internal.zeros.build/dev-workos/v1/identity");
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.redirect).toBe("error");
    expect(init?.body).toBeUndefined();
    expect(Object.fromEntries(new Headers(init?.headers))).toEqual({
      authorization: `Bearer ${desktop}`,
      "x-zeros-preview-id": previewWorkOS.id,
      "x-zeros-preview-workos-proof": previewWorkOS.proof,
    });
    return ownership();
  });
  try {
    expect((await requestPreview(await sign(validClaims()))).status).toBe(403);
    expect((await requestPreview("invalid-token")).status).toBe(401);
    expect(ownership).not.toHaveBeenCalled();
    ownership.mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect((await requestPreview(desktop)).status).toBe(403);
    ownership.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await requestPreview(desktop)).status).toBe(503);
    ownership.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await (await requestPreview(desktop)).json()).toEqual({ error: { message: REACHED_DB } });
    expect(ownership).toHaveBeenCalledTimes(3);
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("createAuthMiddleware — rejects", () => {
  it("a request with no bearer token", async () => {
    const res = await request();
    expect(res.status).toBe(401);
  });

  it("garbage that isn't a JWT", async () => {
    const res = await request("not-a-jwt");
    expect(res.status).toBe(401);
  });

  it("an expired token", async () => {
    const token = await sign(validClaims(), { expiresIn: "-1h" });
    const res = await request(token);
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain("ERR_JWT_EXPIRED");
  });

  it("a token with NO exp at all (requiredClaims)", async () => {
    const token = await sign(validClaims(), { expiresIn: false });
    const res = await request(token);
    expect(res.status).toBe(401);
  });

  it("a token for the wrong audience", async () => {
    const token = await sign(validClaims(), { audience: "https://someone-elses-api" });
    const res = await request(token);
    expect(res.status).toBe(401);
  });

  it("a token from the wrong issuer", async () => {
    const token = await sign(validClaims(), {
      issuer: "https://identity.test/user_management/client_other",
    });
    const res = await request(token);
    expect(res.status).toBe(401);
  });

  it("a token signed by a key outside the JWKS", async () => {
    const token = await sign(validClaims(), { key: wrongKey });
    const res = await request(token);
    expect(res.status).toBe(401);
  });

  it("an unsigned alg=none token", async () => {
    const header = b64url(JSON.stringify({ alg: "none" }));
    const payload = b64url(
      JSON.stringify({
        ...validClaims(),
        iss: ISSUER,
        aud: AUDIENCE,
        sub: "user_example",
        jti: "token_example",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    );
    const res = await request(`${header}.${payload}.`);
    expect(res.status).toBe(401);
  });

  it("a valid token MISSING the email claim", async () => {
    const claims = validClaims();
    delete claims[`${NS}email`];
    const res = await request(await sign(claims));
    expect(res.status).toBe(401);
  });

  it("a valid token with email_verified ABSENT (fail closed)", async () => {
    const claims = validClaims();
    delete claims[`${NS}email_verified`];
    const res = await request(await sign(claims));
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("email_unverified");
  });

  it("a valid token with email_verified: false", async () => {
    const claims = { ...validClaims(), [`${NS}email_verified`]: false };
    const res = await request(await sign(claims));
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("email_unverified");
  });
});

describe("createAuthMiddleware — WorkOS contract", () => {
  it.each([WEB_CLIENT_ID, DESKTOP_CLIENT_ID])(
    "accepts a fully verified token from the allowed Application %s",
    async (clientId) => {
      const res = await request(await sign({ ...validClaims(), client_id: clientId }));
      // The pool stub throws the sentinel — a 500 carrying it means every auth
      // check passed and the middleware moved on to user provisioning.
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: { message: string } };
      expect(body.error.message).toContain(REACHED_DB);
    },
  );

  it("rejects a correctly signed token from another Application", async () => {
    const res = await request(
      await sign({ ...validClaims(), client_id: "client_untrusted" }),
    );
    expect(res.status).toBe(401);
  });

  it("requires the WorkOS session and token identifiers", async () => {
    const res = await request(await sign({ ...validClaims(), sid: undefined }));
    expect(res.status).toBe(401);
  });

  it("does not accept top-level profile claims in place of the saved JWT template", async () => {
    const res = await request(
      await sign({
        ...validClaims(),
        [`${NS}email`]: undefined,
        [`${NS}email_verified`]: undefined,
        [`${NS}name`]: undefined,
        email: "user@example.com",
        email_verified: true,
      }),
    );
    expect(res.status).toBe(401);
  });
});
