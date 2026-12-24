import { HttpError } from "../authz.js";
import type { Tx } from "../db.js";

/** As Local has it (desktop's local-orchestration/hand-ons.ts). */
const PER_HOUR = 300;
const allowed = (minutes: number) => Math.min(500, 20 + minutes);
const times = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const within = (minutes: number) => minutes ? `in ${times(minutes, "minute")}` : "within a minute";
const stopped = (why: string, next: string) => new HttpError(409, "agents_without_person", `Zeros stopped this message: ${why}. Say what is open and end your turn. ${next}`);

/** `personAt`: as the database writes it, since two of them are compared and a Date would cut it. */
export type AgentHandOn = { count: number; personAt: string };
export type AgentSender = { userId: string; workspaceId?: string | undefined; contextId?: string | undefined; chatId?: string | null | undefined };

/**
 * What an agent's message carries: how often agents have handed work on since a person wrote, and when that was. Refuses
 * one too many in a row, or within an hour for one person. The turn's own credential names the sending chat. A workspace's
 * shared one can only claim it: without a claim its busiest chat counts.
 */
export async function nextAgentHandOn(tx: Tx, sender: AgentSender): Promise<AgentHandOn> {
  const row = (await tx.query<{ count: number; person_at: string; minutes: number; sent: number; next_minutes: number | null }>(`WITH source AS (
      SELECT c.agent_hand_ons,c.person_wrote_at FROM cloud_v2_prompt_chats c
      WHERE CASE WHEN $3::uuid IS NOT NULL THEN (c.workspace_id,c.chat_id)=(SELECT x.workspace_id,x.chat_id FROM cloud_v2_execution_contexts x WHERE x.id=$3)
        ELSE c.workspace_id=$2::uuid AND ($4::text IS NULL OR c.chat_id=$4) END
      ORDER BY c.agent_hand_ons DESC LIMIT 1),
    recent AS (SELECT created_at FROM cloud_v2_prompt_outbox WHERE creator_user_id=$1 AND sender_credential_kind='workspace_token'
      AND created_at>statement_timestamp()-interval '1 hour' ORDER BY created_at DESC LIMIT $5)
    SELECT coalesce((SELECT agent_hand_ons FROM source),0) AS count,
      coalesce((SELECT person_wrote_at FROM source),statement_timestamp())::text AS person_at,
      coalesce((SELECT floor(extract(epoch FROM statement_timestamp()-person_wrote_at)/60) FROM source),0)::int AS minutes,
      (SELECT count(*) FROM recent)::int AS sent,
      (SELECT ceil(extract(epoch FROM min(created_at)+interval '1 hour'-statement_timestamp())/60) FROM recent)::int AS next_minutes`,
  [sender.userId, sender.workspaceId ?? null, sender.contextId ?? null, sender.chatId ?? null, PER_HOUR])).rows[0]!;
  if (row.count + 1 > allowed(row.minutes))
    throw stopped(`agents have handed work on ${times(row.count, "time")} ${within(row.minutes)} without a person`, "It goes on when the person writes.");
  if (row.sent >= PER_HOUR)
    throw stopped(`this person's agents have sent ${PER_HOUR} messages within an hour`, `The next one can go out in ${times(Math.max(1, row.next_minutes ?? 1), "minute")}.`);
  return { count: row.count + 1, personAt: row.person_at };
}
