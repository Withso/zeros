import { createHmac } from "node:crypto";
import { Hono } from "hono";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type pg from "pg";
import { z } from "zod";
import { authTokenVerifyOptions, validateAuthTokenClaims } from "./auth-token-contract.js";
import type { Config } from "./config.js";
import { withSystemTx } from "./db.js";
import { bearerToken, boundedJson } from "./workos-desktop-revocation.js";

const REVOKE_URL = "https://internal.zeros.build/dev-workos/v1/desktop-revoke";
const input = z.strictObject({ scope: z.enum(["current", "all"]) });
const providerSession = z.string().max(512).regex(/^session_[A-Za-z0-9]+$/);
const prepared = z.strictObject({ plan_id: z.uuid(), session_ids: z.array(providerSession).min(1).max(1_000) });
const completed = z.strictObject({ revoked: z.number().int().min(1).max(1_000) });

export function verifyPreviewDesktopBearer(auth: Config["auth"]) {
  const keys = createRemoteJWKSet(new URL(auth.jwksUrl), { timeoutDuration: 2_000 });
  return async (token: string) => {
    const { payload } = await jwtVerify(token, keys, authTokenVerifyOptions(auth));
    const claims = validateAuthTokenClaims(payload, auth);
    if (claims.clientKind !== "desktop" || !providerSession.safeParse(claims.sessionId).success)
      throw Error("A preview desktop session is required");
    return { subject: claims.providerSubject, sessionId: claims.sessionId };
  };
}

export async function blockPreviewDesktopSessions(pool: pg.Pool, subject: string, sessions: string[]) {
  await withSystemTx(pool, async tx => {
    // Relay admission, established sockets and SSE already consult auth_sessions.
    // Store a tombstone even when a targeted session has never used this preview.
    await tx.query(
      `WITH denied AS (
         INSERT INTO auth_sessions (provider_session_id, provider_sub, status, revoked_at, revocation_reason)
         SELECT id, $1, 'revoked', clock_timestamp(), 'preview_desktop_signout'
         FROM unnest($2::text[]) AS target(id) ORDER BY id
         ON CONFLICT (provider, provider_session_id) DO UPDATE SET
           status='revoked', revoked_at=EXCLUDED.revoked_at, revocation_reason=EXCLUDED.revocation_reason
         WHERE auth_sessions.provider_sub=EXCLUDED.provider_sub AND auth_sessions.status<>'revoked'
         RETURNING provider_session_id, user_id
       )
       INSERT INTO security_events (kind, user_id, provider_session_id)
       SELECT 'session.revoked', user_id, provider_session_id FROM denied WHERE user_id IS NOT NULL`,
      [subject, sessions],
    );
    const result = await tx.query(
      `SELECT 1 FROM auth_sessions WHERE provider='workos' AND provider_session_id=ANY($2::text[])
       AND provider_sub=$1 AND status='revoked'`,
      [subject, sessions],
    );
    if (result.rowCount !== sessions.length) throw Error("Preview session identity mismatch");
  });
}

export function createPreviewDesktopRevocationRoutes(
  preview: NonNullable<Config["previewWorkOS"]>,
  verify: ReturnType<typeof verifyPreviewDesktopBearer>,
  block: (subject: string, sessions: string[]) => Promise<void>,
  fetcher: typeof fetch,
) {
  const app = new Hono();
  app.post("/auth/desktop-revoke", async c => {
    c.header("cache-control", "no-store");
    const token = bearerToken(c.req.raw);
    const body = input.safeParse(await boundedJson(c.req.raw).catch(() => null));
    if (!token || !body.success) return c.json({ error: "bad_request" }, 400);
    const claims = await verify(token).catch(() => null);
    if (!claims) return c.json({ error: "unauthorized" }, 401);
    const { scope } = body.data;
    // The private prepare response carries session IDs solely for this database.
    const call = (step: { phase: "prepare" } | { phase: "complete"; product_commit: string }) => fetcher(REVOKE_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-zeros-preview-id": preview.id,
        "x-zeros-preview-workos-proof": preview.proof,
      },
      // Older Internal handlers deny at prepare. Their strict schema rejects version 2.
      body: JSON.stringify({ version: 2, scope, ...step }),
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
    });
    try {
      const plan = await call({ phase: "prepare" });
      if (plan.status !== 200) {
        await plan.body?.cancel();
        return plan.status === 403 ? c.json({ error: "unauthorized" }, 401) : c.json({ error: "unavailable" }, 503);
      }
      const { plan_id: planId, session_ids: sessions } = prepared.parse(await plan.json());
      if (new Set(sessions).size !== sessions.length || !sessions.includes(claims.sessionId) ||
          (scope === "current" && sessions.length !== 1))
        return c.json({ error: "unavailable" }, 503);
      await block(claims.subject, sessions);
      const productCommit = createHmac("sha256", Buffer.from(preview.proof, "hex"))
        .update(JSON.stringify(["workos-desktop-revoke.v2", preview.id, claims.subject, claims.sessionId, scope, planId, sessions.toSorted()]))
        .digest("hex");
      const result = await call({ phase: "complete", product_commit: productCommit });
      if (result.status !== 200) {
        await result.body?.cancel();
        return c.json({ error: "unavailable" }, 503);
      }
      const receipt = completed.parse(await result.json());
      if (receipt.revoked !== sessions.length) return c.json({ error: "unavailable" }, 503);
      return c.json(receipt);
    } catch {
      return c.json({ error: "unavailable" }, 503);
    }
  });
  return app;
}
