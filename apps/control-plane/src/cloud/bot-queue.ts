import { createHash, randomUUID } from "node:crypto";
import type { AuthedUser } from "../auth.js";
import { HttpError } from "../authz.js";
import type { Tx } from "../db.js";
import { securityStreamAuthority } from "../security-events.js";
import { botStaff } from "./bot-access.js";
import { botChoice, type BotChoice, type CloudBot } from "./bots.js";
import { CLOUD_V2_PROMPT_LIMITS } from "./prompt-outbox.js";

export type BotQueueItem = { id: string; text: string; revision: number; editing: boolean; choice: BotChoice | null; blockedReason: "model_unavailable" | null };
export type Pending = BotQueueItem & { request_id: string };
export type Receipt = { id: string; ordinal: number; sent_at: Date };
export type BotEdit = { expectedRevision: number; text?: string | undefined; editing?: boolean | undefined; choice?: BotChoice | undefined };
export function requestHash(text: string, choice?: BotChoice) {
  // Old receipts hash just the text. An omitted choice must replay even after the model changes.
  return createHash("sha256").update(choice
    ? "\0" + JSON.stringify([text, choice.agent, choice.model, choice.effort, choice.fast]) : text).digest("hex");
}
export const receipt = (row: Receipt) => ({ id: row.id, ordinal: row.ordinal, sentAt: row.sent_at.toISOString() });
export const conflict = () => new HttpError(409, "bot_queue_conflict", "This queue changed. Refresh it before continuing.");
export const sessionLost = () => new HttpError(401, "session_revoked", "Sign in again to continue.");

// History and its queue share a 4 MiB response budget. Count escaped JSON
// in UTF-8, including the array and the largest possible future item metadata.
export function checkQueueSize(queue: BotQueueItem[]) {
  const wire = queue.map(({ id, text, choice }) => ({ id, text, choice, blockedReason: "model_unavailable", revision: 2_147_483_647, editing: false }));
  if (wire.length > CLOUD_V2_PROMPT_LIMITS.pending || Buffer.byteLength(JSON.stringify(wire)) >= 2 * 1024 * 1024)
    throw new HttpError(409, "bot_queue_full", "Shorten or remove a queued message before continuing.");
}

export async function checkUser(tx: Tx, user: AuthedUser) {
  if (!await securityStreamAuthority(tx, user)) throw sessionLost();
}

export async function pending(tx: Tx, id: string): Promise<Pending[]> {
  return (await tx.query<Pending>(`SELECT id,message AS text,revision,editing,choice,blocked_reason AS "blockedReason",request_id FROM cloud_v2_bot_queue
    WHERE bot_id=$1 AND message IS NOT NULL ORDER BY position`, [id])).rows;
}

export async function replay(tx: Tx, id: string, key: string, text: string, choice?: BotChoice) {
  const original = (await tx.query<BotQueueItem & { request_hash: string }>(`SELECT id,request_hash,message AS text,revision,editing,choice,blocked_reason AS "blockedReason"
    FROM cloud_v2_bot_queue WHERE bot_id=$1 AND request_id=$2`, [id, key])).rows[0];
  const turn = (await tx.query<Receipt & { message: string; request_hash: string | null }>(`SELECT id,ordinal,sent_at,message,request_hash
    FROM cloud_v2_bot_turns WHERE bot_id=$1 AND request_id=$2`, [id, key])).rows[0];
  const saved = original?.request_hash ?? turn?.request_hash;
  if (saved ? saved !== requestHash(text, choice) : turn && (turn.message !== text || choice))
    throw new HttpError(409, "idempotency_conflict", "This key was used for a different message.");
  if (turn) return { receipt: receipt(turn) };
  if (!original) return;
  if (original.text === null) throw conflict();
  const { request_hash: _hash, ...queued } = original;
  return { queued };
}

export async function append(tx: Tx, bot: CloudBot, user: AuthedUser, key: string, text: string, choice?: BotChoice) {
  const row = (await tx.query<BotQueueItem>(`INSERT INTO cloud_v2_bot_queue
    (bot_id,id,request_id,request_hash,message,session_id,account_revision,member_revision,member_created_at,token_expires_at,choice)
    SELECT $1,$2,$3,$4,$5,s.id,$6,m.authorization_revision,m.created_at,$7,$11
    FROM organization_members m LEFT JOIN auth_sessions s ON s.user_id=m.user_id AND s.provider='workos' AND s.provider_session_id=$8
    WHERE m.org_id=$9 AND m.user_id=$10 RETURNING id,message AS text,revision,editing,choice,blocked_reason AS "blockedReason"`,
  [bot.id, randomUUID(), key, requestHash(text, choice), text, user.accountRevision, user.authentication.tokenExpiresAt,
    user.authentication.sessionId, bot.organizationId, user.id, choice ?? botChoice(bot)])).rows[0];
  if (!row) throw sessionLost();
  return { queued: row };
}

// No bearer or provider token is retained. A new membership, a fresh login or
// an expired original request cannot silently authorize an old follow-up.
export async function queuedOwner(tx: Tx, bot: CloudBot, item: Pending, previewBotHomes = false): Promise<AuthedUser> {
  const row = (await tx.query<{ provider_session_id: string; provider_sub: string; client_kind: AuthedUser["authentication"]["clientKind"];
    staff_role: AuthedUser["staffRole"]; account_revision: string; token_expires_at: string | null; email: string }>(`
    SELECT s.provider_session_id,s.provider_sub,s.client_kind,u.email,u.staff_role,q.account_revision,q.token_expires_at
    FROM cloud_v2_bot_queue q JOIN auth_sessions s ON s.id=q.session_id AND s.provider='workos'
    JOIN users u ON u.id=s.user_id AND u.auth_revision=q.account_revision AND ${botStaff(previewBotHomes).text}
    JOIN organization_members m ON m.user_id=u.id AND m.org_id=$3 AND m.created_at=q.member_created_at
      AND m.authorization_revision=q.member_revision
    WHERE q.id=$1 AND q.bot_id=$2 AND u.id=$4 AND q.message IS NOT NULL AND s.status='active' AND s.revoked_at IS NULL
    FOR SHARE OF s`, [item.id, bot.id, bot.organizationId, bot.ownerUserId])).rows[0];
  if (!row) throw sessionLost();
  return { id: bot.ownerUserId, identity: { provider: "workos", subject: row.provider_sub },
    accountStatus: "active", accountRevision: Number(row.account_revision), staffRole: row.staff_role,
    email: row.email, displayName: null, avatarUrl: null, authentication: { sessionId: row.provider_session_id,
      clientKind: row.client_kind, authTime: null, tokenExpiresAt: row.token_expires_at === null ? null : Number(row.token_expires_at) } };
}

export async function retire(tx: Tx, botId: string, item: Pending) {
  const result = await tx.query(`UPDATE cloud_v2_bot_queue SET message=NULL,editing=false,session_id=NULL,
    account_revision=NULL,member_revision=NULL,member_created_at=NULL,token_expires_at=NULL
    WHERE bot_id=$1 AND id=$2 AND revision=$3 AND message IS NOT NULL`, [botId, item.id, item.revision]);
  if (!result.rowCount) throw conflict();
}
