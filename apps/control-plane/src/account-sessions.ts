import { Hono } from "hono";
import type pg from "pg";
import { z } from "zod";
import type { AuthedUser } from "./auth.js";
import { WorkOSIdentifier } from "./auth-token-contract.js";
import { HttpError } from "./authz.js";
import { withSystemStatement, withSystemTx } from "./db.js";
import { rateLimit } from "./ratelimit.js";
import { securityStreamAuthoritySql } from "./security-events.js";
import { computerName } from "./sign-in-notice.js";
import { sql, SqlFragment } from "./sql-fragment.js";
import {
  revocableWorkOSSessions,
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
  notice_name: string | null;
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

function liveCaller(user: AuthedUser, sessionId: string) {
  const account = SqlFragment.uuid(user.id);
  const provider = SqlFragment.text(user.identity.provider, WorkOSIdentifier);
  const subject = SqlFragment.text(user.identity.subject, WorkOSIdentifier);
  const session = SqlFragment.text(sessionId, WorkOSIdentifier);
  const revision = SqlFragment.integer(user.accountRevision, 0, Number.MAX_SAFE_INTEGER);
  const expiresAt = user.authentication.tokenExpiresAt;
  const expiry = expiresAt === null
    ? sql`NULL`
    : SqlFragment.integer(expiresAt, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  return sql`SELECT ${account} AS user_id,${provider} AS provider,${subject} AS subject,${session} AS session_id
    WHERE ${securityStreamAuthoritySql(account, provider, subject, revision, session, expiry)}`;
}

async function listSessions(pool: pg.Pool, user: AuthedUser) {
  const caller = user.authentication.sessionId;
  if (!caller) throw inactive();
  const { rows } = await withSystemStatement<SessionRow>(pool, sql`
  WITH caller AS (${liveCaller(user, caller)})
  SELECT s.id, s.client_kind AS kind,
    COALESCE(device.name, CASE WHEN s.client_kind='web' THEN created.client_label END) AS name,
    notice.payload->>'name' AS notice_name,
    COALESCE(created.event_created_at,s.created_at) AS signed_in_at, s.last_seen_at,
    s.provider_session_id=caller.session_id AS is_current
  FROM caller JOIN auth_sessions s
    ON s.user_id=caller.user_id AND s.provider=caller.provider AND s.provider_sub=caller.subject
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
  LEFT JOIN security_notification_outbox notice
    ON notice.id=s.id AND notice.user_id=s.user_id AND notice.template='signed_in' AND s.client_kind='desktop'
  WHERE s.status='active'
    AND (s.provider_session_expires_at IS NULL OR s.provider_session_expires_at>now())
  ORDER BY is_current DESC,s.last_seen_at DESC,s.id`);
  if (!rows.length) throw inactive();
  return rows.map((row) => {
    const computer = row.name === null ? computerName(row.notice_name) : "";
    return {
      id: row.id,
      kind: row.kind,
      name: row.name ?? (computer || genericNames[row.kind]),
      // It may not be a Mac. Older apps ignore this and read the kind.
      ...(computer && { computer: true }),
      signedInAt: row.signed_in_at.toISOString(),
      lastSeenAt: row.last_seen_at.toISOString(),
      isCurrent: row.is_current,
    };
  });
}

async function revokeSessions(
  pool: pg.Pool,
  provider: WorkOSSessionProvider | undefined,
  user: AuthedUser,
  target?: string,
) {
  const caller = user.authentication.sessionId;
  if (!caller) throw inactive();
  let match = sql`s.status='active' AND s.provider_session_id<>caller.session_id`;
  if (target !== undefined) {
    match = z.string().uuid().safeParse(target).success
      ? sql`s.id=${SqlFragment.uuid(target.toLowerCase())}`
      : sql`FALSE`;
  }
  // An authorized caller gets a row even when no target matches.
  const { rows } = await withSystemStatement<{ provider_session_id: string | null }>(pool, sql`
    WITH caller AS (${liveCaller(user, caller)})
    SELECT s.provider_session_id FROM caller LEFT JOIN auth_sessions s
      ON s.user_id=caller.user_id AND s.provider=caller.provider AND s.provider_sub=caller.subject AND ${match}`);
  if (!rows.length) throw inactive();
  const local = rows.map((row) => row.provider_session_id).filter((id) => id !== null);
  if (target !== undefined && !local.length)
    throw new HttpError(404, "not_found", "Session not found.");
  if (target !== undefined && local[0] === caller)
    throw new HttpError(409, "current_session", "Use Sign out on this device.");

  if (!provider)
    throw new HttpError(
      503,
      "sessions_unavailable",
      "Session management is unavailable.",
    );
  try {
    const revocable = await revocableWorkOSSessions(
      provider,
      user.identity.subject,
      caller,
    );
    revocable.delete(caller);
    if (target === undefined) await takeOtherDevicesOff(pool, user.identity.subject, caller);
    const targets =
      target === undefined ? [...revocable] : local.filter((id) => revocable.has(id));
    const fence = async (ids: string[]) => {
      await fenceRevokedSessions(pool, user, ids);
      // Signed out from elsewhere, as a lost device is: it no longer opens the person's computers either.
      await withSystemTx(pool, tx => tx.query("DELETE FROM remote_machine_devices WHERE user_id=$1 AND provider_session_id=ANY($2::text[])", [user.id, ids]));
    };
    // The local snapshot predates the provider listing. A retry can finish local teardown
    // after a lost response without sweeping sign-ins created during pagination.
    const alreadyEnded = local.filter((id) => !revocable.has(id));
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

async function endAtProvider(provider: WorkOSSessionProvider | undefined, sessionId: string) {
  if (!provider)
    throw new HttpError(503, "sessions_unavailable", "Session management is unavailable.");
  try {
    await provider.revokeSession(sessionId);
  } catch (error) {
    // Already over there, as after an answer that was lost.
    if ((error as { status?: number }).status !== 404)
      throw new HttpError(503, "session_revocation_incomplete", "Could not finish signing out. Try again.");
  }
}

/** Signed out everywhere else: no other device opens the person's computers any more. */
export async function takeOtherDevicesOff(pool: pg.Pool, subject: string, sessionId: string): Promise<void> {
  await withSystemStatement(pool, sql`DELETE FROM remote_machine_devices d USING user_identities i
    WHERE i.provider='workos' AND i.provider_sub=${SqlFragment.text(subject, WorkOSIdentifier)} AND i.status='active'
      AND d.user_id=i.user_id AND d.provider_session_id IS DISTINCT FROM ${SqlFragment.text(sessionId, WorkOSIdentifier)}`);
}

/** What the sign-in of a device says once that device signs itself out. */
export const DEVICE_SIGNED_OUT = "device_signed_out";

/**
 * WorkOS reports every end of a sign-in with the same event, and a device that signs itself out stays on the person's computers.
 * So the sign-in says it before WorkOS hears of it. Returns how to take that back while the sign-in lives on: a repeated request
 * that finds it said already takes nothing back.
 */
export async function deviceSignsOut(pool: pg.Pool, subject: string, sessionId: string): Promise<() => Promise<void>> {
  const own = sql`provider='workos' AND provider_session_id=${SqlFragment.text(sessionId, WorkOSIdentifier)}
    AND provider_sub=${SqlFragment.text(subject, WorkOSIdentifier)} AND status='active'`;
  const said = SqlFragment.text(DEVICE_SIGNED_OUT, WorkOSIdentifier);
  const { rowCount } = await withSystemStatement(pool, sql`UPDATE auth_sessions SET revocation_reason=${said} WHERE ${own} AND revocation_reason IS NULL`);
  return async () => {
    if (rowCount) await withSystemStatement(pool, sql`UPDATE auth_sessions SET revocation_reason=NULL WHERE ${own} AND revocation_reason=${said}`);
  };
}

export async function fenceRevokedSessions(
  pool: pg.Pool,
  user: { id: string; identity: { subject: string } },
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
  preview = false,
): Hono {
  const app = new Hono();
  app.use(`${path}/*`, async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  const limit = rateLimit("account-session-revocation", 10, 60_000);
  // `zeros logout`: exactly the caller's own sign-in.
  app.post(`${path}/end-current`, limit, async c => {
    const user = c.get("user");
    const { sessionId, clientKind } = user.authentication;
    if (!sessionId || clientKind !== "desktop" || user.identity.provider !== "workos")
      return c.body(null, 403);
    // Dev previews have no provider management key. There it ends in this
    // preview only, including any later refresh of that SID.
    if (!preview) await endAtProvider(provider, sessionId);
    await fenceRevokedSessions(pool, user, [sessionId]);
    return c.body(null, 204);
  });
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
