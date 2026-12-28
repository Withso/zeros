import type pg from "pg";
import type { AuthedUser } from "./auth.js";
import { withSystemTx, type Tx } from "./db.js";

function computerName(value: unknown): string {
  if (typeof value !== "string") return "";
  return [...value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/gu, " ").trim()].slice(0, 100).join("").trim();
}

/** The CLI marks its first /me after login. Only the verified session supplies the recipient and the outbox id. */
export async function queueCliSignIn(pool: pg.Pool, user: AuthedUser, enabled: boolean, header?: string): Promise<void> {
  const { sessionId, clientKind } = user.authentication;
  if (!enabled || !sessionId || clientKind !== "desktop" || !header || header.length > 2048) return;
  let input;
  try { input = JSON.parse(Buffer.from(header, "base64url").toString("utf8")); } catch { return; }
  if (typeof input?.name !== "string") return;
  const name = computerName(input.name);
  const origin = typeof input.origin === "string" && /^[a-f0-9-]{36}:[a-f0-9]{64}$/.test(input.origin) ? input.origin : undefined;
  await withSystemTx(pool, async tx => {
    await tx.query(
      `INSERT INTO security_notification_outbox (id, user_id, destination_email, template, payload, next_attempt_at)
       SELECT s.id, u.id, u.email, 'cli_signed_in', $3::jsonb || jsonb_build_object('at',s.created_at),
          now() + CASE WHEN $4 THEN interval '0' ELSE interval '55 seconds' END
       FROM auth_sessions s JOIN users u ON u.id=s.user_id
       WHERE s.provider='workos' AND s.provider_session_id=$1 AND s.user_id=$2 AND s.client_kind='desktop' AND s.status='active'
       ON CONFLICT (id) DO NOTHING`,
      [sessionId, user.id, JSON.stringify({ name, origin }), !!name]);
  });
}

export function cliSignInWords(payload: Record<string, unknown>) {
  const name = computerName(payload.name);
  const date = new Date(String(payload.at));
  const time = Number.isFinite(date.getTime()) ? ", " + date.toUTCString() : "";
  const where = name ? "of " + name : "on a computer";
  return { title: "Zeros was signed in on the command line",
    body: `Zeros was signed in on the command line ${where}${time}. Wasn’t that you? Sign it out in Settings under “Sessions and devices”.` };
}

/** The first claim and the account event commit together. Mail retries use the same name and time. */
export async function publishCliSignIn(tx: Tx, id: string, payload: Record<string, unknown>): Promise<void> {
  if (!payload.name) {
    const found = await tx.query<{ name: string }>(
      `SELECT d.name FROM auth_sessions s JOIN local_command_devices d
         ON d.user_id=s.user_id AND d.provider_session_id=s.provider_session_id
       WHERE s.id=$1 AND d.revoked_at IS NULL ORDER BY d.updated_at DESC,d.device_id LIMIT 1`, [id]);
    payload.name = computerName(found.rows[0]?.name);
    await tx.query("UPDATE security_notification_outbox SET payload=$2 WHERE id=$1", [id, payload]);
  }
  await tx.query(
    `INSERT INTO security_events (user_id, kind, payload)
     SELECT user_id, 'account.cli_signed_in', $2 FROM security_notification_outbox WHERE id=$1 AND user_id IS NOT NULL`,
    [id, { ...cliSignInWords(payload), origin: payload.origin }]);
}
