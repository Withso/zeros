import type { AuthClientKind } from "./auth-token-contract.js";
import type { Tx } from "./db.js";

const announced = new Set<AuthClientKind>(["desktop"]);

export function computerName(value: unknown): string {
  if (typeof value !== "string") return "";
  return [...value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu, " ").replace(/\s+/gu, " ").trim()].slice(0, 100).join("").trim();
}

function suggestedName(header?: string): string {
  if (!header || header.length > 1024 || !/^[\w-]+$/.test(header)) return "";
  const data = Buffer.from(header, "base64url");
  if (data.toString("base64url") !== header) return "";
  try { return computerName(new TextDecoder("utf-8", { fatal: true }).decode(data)); }
  catch { return ""; }
}

/** Neither sign-in nor a mail claim depends on the optional notification. */
async function withNoticeSavepoint(tx: Tx, action: "queue" | "publish", write: () => Promise<void>): Promise<void> {
  await tx.query("SAVEPOINT sign_in_notice");
  try {
    await write();
  } catch {
    await tx.query("ROLLBACK TO SAVEPOINT sign_in_notice");
    console.warn(`[notifications] Could not ${action} a sign-in message.`);
  }
  await tx.query("RELEASE SAVEPOINT sign_in_notice");
}

/** One outbox id per session. Delivery gives the device time to register its name. */
export async function queueSignIn(tx: Tx, userId: string, session: { id: string; clientKind: AuthClientKind }, header?: string) {
  if (!announced.has(session.clientKind)) return;
  await withNoticeSavepoint(tx, "queue", async () => {
    await tx.query(
      `INSERT INTO security_notification_outbox (id, user_id, destination_email, template, payload, next_attempt_at)
       SELECT s.id, u.id, u.email, 'signed_in',
         jsonb_build_object('at', s.created_at, 'name', $3::text, 'sessionId', s.provider_session_id),
         now() + interval '55 seconds'
       FROM auth_sessions s JOIN users u ON u.id=s.user_id
       WHERE s.provider='workos' AND s.provider_session_id=$1 AND s.user_id=$2
       ON CONFLICT (id) DO NOTHING`,
      [session.id, userId, suggestedName(header)]);
  });
}

const date = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
export function signInWords(payload: Record<string, unknown>) {
  const name = computerName(payload.name) || "a computer";
  const at = new Date(String(payload.at)), hour = at.getUTCHours();
  const time = Number.isFinite(at.getTime())
    ? `, on ${date.format(at)} at ${hour % 12 || 12}:${String(at.getUTCMinutes()).padStart(2, "0")} ${hour < 12 ? "am" : "pm"} UTC` : "";
  return {
    title: `Zeros was signed in on ${name}`,
    body: "Wasn't you? Sign it out in Settings.",
    email: `Your Zeros account was signed in on ${name}${time}. If this was you, there's nothing to do. If it wasn't, open Zeros, go to Settings, Sessions and devices, and sign it out there.`,
  };
}

/** Offer the account event only on the first mail claim. A failed event leaves the claim intact. */
export async function publishSignIn(tx: Tx, id: string, payload: Record<string, unknown>): Promise<void> {
  await withNoticeSavepoint(tx, "publish", async () => {
    const found = await tx.query<{ name: string }>(
      `SELECT d.name FROM security_notification_outbox n JOIN local_command_devices d
         ON d.user_id=n.user_id AND d.provider_session_id=n.payload->>'sessionId'
       WHERE n.id=$1 ORDER BY d.updated_at DESC,d.device_id LIMIT 1`, [id]);
    const name = computerName(found.rows[0]?.name);
    if (name) {
      payload.name = name;
      await tx.query("UPDATE security_notification_outbox SET payload=$2 WHERE id=$1", [id, payload]);
    }
    const { title, body } = signInWords(payload);
    await tx.query(
      `INSERT INTO security_events (user_id, kind, payload)
       SELECT user_id, 'account.signed_in', $2 FROM security_notification_outbox WHERE id=$1 AND user_id IS NOT NULL`,
      [id, { title, body, sessionId: payload.sessionId }]);
  });
}
