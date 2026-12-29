import { hostedTestEnv } from "./test-hosted-env.js";
// A WorkOS signing-key outage must not read as "your token is invalid": the
// desktop ends its session on a 401. Keys fetched earlier keep verifying for a
// bounded time, and with none to use the request is retryable (503).

import http from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { Hono } from "hono";
import type pg from "pg";
import { createAuthMiddleware } from "./auth.js";
import { loadConfig } from "./config.js";
import { workosTestEnv } from "./test-workos-env.js";

const AUDIENCE = "https://api.zeros.build";
const ISSUER = "https://identity.test/user_management/client_web";
const REACHED_DB = "REACHED_DB_SENTINEL";
const poolStub = {
  query: () => { throw new Error(REACHED_DB); },
  connect: () => { throw new Error(REACHED_DB); },
} as unknown as pg.Pool;

type Mode = "ok" | "error" | "reset";
let mode: Mode = "ok";
let fetches = 0;
let server: http.Server;
let url: string;
let key: CryptoKey;
let imposter: CryptoKey;

beforeAll(async () => {
  const real = await generateKeyPair("RS256");
  key = real.privateKey;
  imposter = (await generateKeyPair("RS256")).privateKey;
  const jwk = { ...(await exportJWK(real.publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
  server = http.createServer((_req, res) => {
    fetches += 1;
    if (mode === "reset") return res.socket?.destroy();
    if (mode === "error") { res.statusCode = 500; return res.end(); }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/jwks.json`;
});

afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  mode = "ok";
});

function app() {
  const config = loadConfig({
    ...workosTestEnv(), DATABASE_URL: "postgresql://fixture@localhost/unused", NODE_ENV: "test", ...hostedTestEnv(), RAILWAY_ENVIRONMENT_NAME: "alpha",
    AUTH_AUDIENCE: AUDIENCE, AUTH_ISSUER: ISSUER, AUTH_JWKS_URL: url,
  });
  const hono = new Hono();
  hono.use("/v1/*", createAuthMiddleware(config, poolStub));
  hono.get("/v1/me", c => c.json({ ok: true }));
  hono.onError((err, c) => c.json({ error: { message: err.message } }, 500));
  return hono;
}

function sign(signingKey = key, kid = "test-key") {
  return new SignJWT({
    sid: "session_example", client_id: "client_web",
    "https://zeros.build/email": "user@example.com", "https://zeros.build/email_verified": true,
  })
    .setProtectedHeader({ alg: "RS256", kid })
    .setIssuer(ISSUER).setAudience(AUDIENCE).setSubject("user_example").setJti("token_example")
    .setIssuedAt().setExpirationTime("48h")
    .sign(signingKey);
}

async function call(hono: Hono, token: string) {
  const response = await hono.request("/v1/me", { headers: { authorization: `Bearer ${token}` } });
  return { status: response.status, retryAfter: response.headers.get("retry-after"), body: await response.json() as { error?: { code?: string; message?: string } } };
}

/** Moves only Date forward: the JWKS server, sockets and fetch timeouts keep real time. */
function advance(ms: number) {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
}

describe("a signing-key fetch failure", () => {
  it.each<[string, Mode]>([["an error status", "error"], ["a reset connection", "reset"]])(
    "keeps verifying with the keys fetched earlier through %s once their cache is stale", async (_label, failure) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const hono = app();
      const token = await sign();
      expect((await call(hono, token)).body.error?.message).toBe(REACHED_DB);
      advance(11 * 60_000);
      mode = failure;
      const before = fetches;
      expect((await call(hono, token)).body.error?.message).toBe(REACHED_DB);
      await vi.waitFor(() => expect(fetches).toBeGreaterThan(before));
      // A signature the earlier keys don't verify is still refused as invalid.
      const forged = await call(hono, await sign(imposter));
      expect(forged).toMatchObject({ status: 401, body: { error: { code: "unauthorized" } } });
    });

  it("is retryable, not invalid, when no keys were ever fetched", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mode = "error";
    const result = await call(app(), await sign());
    expect(result.status).toBe(503);
    expect(result.body.error?.code).toBe("authentication_temporarily_unavailable");
    expect(Number(result.retryAfter)).toBeGreaterThan(0);
  });

  it("is retryable once the keys fetched earlier are a day old", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const hono = app();
    const token = await sign();
    expect((await call(hono, token)).body.error?.message).toBe(REACHED_DB);
    advance(24 * 60 * 60_000 + 1);
    mode = "error";
    const result = await call(hono, token);
    expect(result.status).toBe(503);
    expect(result.body.error?.code).toBe("authentication_temporarily_unavailable");
  });

  it("leaves an unknown key id invalid after the keys reloaded", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const hono = app();
    expect((await call(hono, await sign())).body.error?.message).toBe(REACHED_DB);
    advance(60_000);
    const result = await call(hono, await sign(key, "rotated-away"));
    expect(result).toMatchObject({ status: 401, body: { error: { code: "unauthorized" } } });
    expect(warn.mock.calls.flat().join(" ")).toContain("ERR_JWKS_NO_MATCHING_KEY");
  });
});
