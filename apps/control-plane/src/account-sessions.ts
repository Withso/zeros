import { Hono } from "hono";
import type pg from "pg";
import { z } from "zod";
import type { AuthedUser } from "./auth.js";
import { HttpError } from "./authz.js";
import { withSystemTx } from "./db.js";
import { rateLimit } from "./ratelimit.js";
import {
  SECURITY_STREAM_AUTHORITY,
  securityStreamAuthority,
  securityStreamParameters,
} from "./security-events.js";
import {
  activeWorkOSSessions,
  revokeInBatches,
  type WorkOSSessionProvider,
} from "./workos-desktop-revocation.js";

const path = "/v1/auth/sessions";
const genericNames = {
  web: "Web browser",
  desktop: "Mac app",
  ios: "iPhone or iPad",
  android: "Android device",
  windows: "Windows app",
  linux: "Linux app",
  unknown: "Unknown device",
};
type SessionRow = {
  id: string;
  kind: keyof typeof genericNames;
  name: string | null;
  signed_in_at: Date;
  last_seen_at: Date;
  is_current: boolean;
};
const inactive = () =>
  new HttpError(
    401,
    "session_inactive",
    "Sign in again to manage your sessions.",
  );

const listSql = `SELECT s.id, s.client_kind AS kind,
    COALESCE(device.name, CASE WHEN s.client_kind='web' THEN created.client_label END) AS name,
    COALESCE(created.event_created_at,s.created_at) AS signed_in_at, s.last_seen_at,
    s.provider_session_id=$5 AS is_current
  FROM auth_sessions s
  LEFT JOIN LATERAL (
    SELECT d.name FROM local_command_devices d
    WHERE d.user_id=s.user_id AND d.provider_session_id=s.provider_session_id AND d.revoked_at IS NULL
    ORDER BY d.updated_at DESC,d.device_id LIMIT 1
  ) device ON true
  LEFT JOIN LATERAL (
    SELECT e.event_created_at,e.data->>'clientLabel' AS client_label FROM workos_event_inbox e
    WHERE e.event_type='session.created' AND e.object_id=s.provider_session_id
      AND e.workos_user_id=s.provider_sub AND e.state='applied'
    ORDER BY e.event_created_at DESC LIMIT 1
  ) created ON true
  WHERE s.user_id=$1 AND s.provider=$2 AND s.provider_sub=$3 AND s.status='active'
    AND (s.provider_session_expires_at IS NULL OR s.provider_session_expires_at>now())
    AND ${SECURITY_STREAM_AUTHORITY}
  ORDER BY is_current DESC,s.last_seen_at DESC,s.id`;

async function listSessions(pool: pg.Pool, user: AuthedUser) {
  if (!user.authentication.sessionId) throw inactive();
  const { rows } = await withSystemTx(
    pool,
    (tx) => tx.query<SessionRow>(listSql, securityStreamParameters(user)),
    { consistentRead: true },
  );
  if (!rows.length) throw inactive();
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    name: row.name ?? genericNames[row.kind],
    signedInAt: row.signed_in_at.toISOString(),
    lastSeenAt: row.last_seen_at.toISOString(),
    isCurrent: row.is_current,
  }));
}

async function revokeSessions(
  pool: pg.Pool,
  provider: WorkOSSessionProvider | undefined,
  user: AuthedUser,
  target?: string,
) {
  const caller = user.authentication.sessionId;
  if (!caller) throw inactive();
  const local = await withSystemTx(
    pool,
    async (tx) => {
      if (!(await securityStreamAuthority(tx, user))) throw inactive();
      if (target !== undefined && !z.string().uuid().safeParse(target).success)
        throw new HttpError(404, "not_found", "Session not found.");
      const { rows } = await tx.query<{ provider_session_id: string }>(
        `SELECT provider_session_id FROM auth_sessions WHERE user_id=$1 AND provider='workos' AND provider_sub=$2
       AND ${target === undefined ? "status='active' AND provider_session_id<>$3" : "id=$3::uuid"}`,
        [user.id, user.identity.subject, target ?? caller],
      );
      if (target !== undefined && !rows.length)
        throw new HttpError(404, "not_found", "Session not found.");
      if (target !== undefined && rows[0]!.provider_session_id === caller)
        throw new HttpError(
          409,
          "current_session",
          "Use Sign out on this device.",
        );
      return rows.map((row) => row.provider_session_id);
    },
    { consistentRead: true },
  );

  if (!provider)
    throw new HttpError(
      503,
      "sessions_unavailable",
      "Session management is unavailable.",
    );
  try {
    const active = await activeWorkOSSessions(
      provider,
      user.identity.subject,
      caller,
    );
    active.delete(caller);
    const targets =
      target === undefined ? [...active] : local.filter((id) => active.has(id));
    const fence = (ids: string[]) => fenceRevokedSessions(pool, user, ids);
    // The local snapshot predates the provider listing. A retry can finish local teardown
    // after a lost response without sweeping sign-ins created during pagination.
    const alreadyEnded = local.filter((id) => !active.has(id));
    if (alreadyEnded.length) await fence(alreadyEnded);
    await revokeInBatches(provider, targets, fence);
    return { revoked: targets.length };
  } catch (error) {
    if ((error as { code?: string })?.code === "session_inactive")
      throw inactive();
    throw new HttpError(
      503,
      "session_revocation_incomplete",
      "Could not finish signing out. Try again.",
    );
  }
}

async function fenceRevokedSessions(
  pool: pg.Pool,
  user: AuthedUser,
  ids: string[],
) {
  await withSystemTx(pool, async (tx) => {
    // Serialize new tombstones with account erasure. Provider revocation can complete
    // while the account or its identity is being removed.
    const owner = await tx.query(
      `SELECT 1 FROM users u JOIN user_identities i ON i.user_id=u.id
       WHERE u.id=$1 AND u.auth_status='active' AND u.deleted_at IS NULL
         AND i.provider='workos' AND i.provider_sub=$2 AND i.status='active' FOR SHARE OF u,i`,
      [user.id, user.identity.subject],
    );
    if (!owner.rowCount) return;
    await tx.query(
      `WITH ended AS (
        INSERT INTO auth_sessions (user_id,provider_sub,provider_session_id,status,revoked_at,revocation_reason)
        SELECT $1,$2,id,'revoked',now(),'user_requested_signout' FROM unnest($3::text[]) id ORDER BY id
        ON CONFLICT (provider,provider_session_id) DO UPDATE SET user_id=EXCLUDED.user_id,
          status='revoked',revoked_at=EXCLUDED.revoked_at,revocation_reason=EXCLUDED.revocation_reason
        WHERE auth_sessions.status='active' AND auth_sessions.provider_sub=EXCLUDED.provider_sub
          AND (auth_sessions.user_id IS NULL OR auth_sessions.user_id=EXCLUDED.user_id)
        RETURNING user_id,provider_session_id
      ) INSERT INTO security_events (kind,user_id,provider_session_id,payload)
        SELECT 'session.revoked',user_id,provider_session_id,'{"reason":"user_requested_signout"}'::jsonb FROM ended`,
      [user.id, user.identity.subject, ids],
    );
    await tx.query(
      `DELETE FROM workos_browser_sessions WHERE kind='session' AND provider_sub=$2
       AND (account_user_id IS NULL OR account_user_id=$1) AND provider_session_id=ANY($3::text[])`,
      [user.id, user.identity.subject, ids],
    );
  });
}

export function createAccountSessionRoutes(
  pool: pg.Pool,
  provider?: WorkOSSessionProvider,
): Hono {
  const app = new Hono();
  app.use(`${path}/*`, async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  const limit = rateLimit("account-session-revocation", 10, 60_000);
  app.get(path, async (c) =>
    c.json({ sessions: await listSessions(pool, c.get("user")) }),
  );
  app.post(`${path}/revoke-others`, limit, async (c) =>
    c.json(await revokeSessions(pool, provider, c.get("user"))),
  );
  app.delete(`${path}/:id`, limit, async (c) =>
    c.json(
      await revokeSessions(pool, provider, c.get("user"), c.req.param("id")),
    ),
  );
  return app;
}
