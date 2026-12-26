import { HttpError } from "../authz.js";
import type { Tx } from "../db.js";

/** As Local has it (desktop's local-orchestration/hand-ons.ts). */
const PER_HOUR = 300;
export const AGENT_MESSAGES_PER_HOUR = PER_HOUR;
export const agentHandOnsAllowed = (minutes: number) => Math.min(500, 20 + minutes);
/** As the shared rules have them (packages/protocol, WORKSPACE_CHAIN_LIMITS). */
export const AGENT_CHAIN_LIMITS = { depth: 3, running: 8 } as const;
const times = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const within = (minutes: number) => minutes ? `in ${times(minutes, "minute")}` : "within a minute";
const stopped = (why: string, next: string) => new HttpError(409, "agents_without_person", `Zeros stopped this message: ${why}. Say what is open and end your turn. ${next}`);

type AgentChat = { workspaceId: string; chatId: string };
/** The chat in which the person wrote: here, or on one of their computers (`agentChainId`, and whose it is). */
export type AgentChain = AgentChat | { computer: string };
/** `personAt`: as the database writes it, since two of them are compared and a Date would cut it. `chain`: the chat in which
 * that person wrote. `from`: the sending chat. `depth`: how far below the person's a chat is that this message makes. */
export type AgentHandOn = { count: number; personAt: string; chain: AgentChain | null; from: AgentChat | null; depth: number };
export type AgentSender = { userId: string; workspaceId?: string | undefined; contextId?: string | undefined; chatId?: string | null | undefined };

/** As a session's status has it. */
export const working = (workspace: string, chat: string) => `EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox p JOIN cloud_v2_prompt_chats q USING(workspace_id,chat_id)
  WHERE p.workspace_id=${workspace} AND p.chat_id=${chat} AND p.epoch=q.epoch AND p.state IN ('queued','inboxed','dispatching','accepted'))`;

/**
 * What an agent's message carries: how often agents have handed work on since a person wrote, when that was, and in which
 * chat. Refuses one too many in a row, or within an hour for one person, a new chat too far below the person's, and one
 * chat too many at work for the same person's message. The turn's own credential names the sending chat. A workspace's
 * shared one can only claim it: without a claim its busiest chat counts, and the deepest that works now. If none does, a
 * person is at its terminal.
 */
export async function nextAgentHandOn(tx: Tx, sender: AgentSender, to: AgentChat): Promise<AgentHandOn> {
  const row = (await tx.query<{ count: number; person_at: string; minutes: number; sent: number; next_minutes: number | null;
    chain: (AgentChat & { computer: string | null; depth: number; from: AgentChat; answers: boolean }) | null; made: boolean; working: boolean }>(`WITH named AS (
      SELECT workspace_id,chat_id FROM cloud_v2_execution_contexts WHERE id=$3 AND chat_id IS NOT NULL
      UNION ALL SELECT $2::uuid,$4::text WHERE $3::uuid IS NULL AND $4::text IS NOT NULL),
    source AS (SELECT c.* FROM named JOIN cloud_v2_prompt_chats c USING(workspace_id,chat_id)
      UNION ALL SELECT c.* FROM cloud_v2_prompt_chats c WHERE $3::uuid IS NULL AND $4::text IS NULL AND c.workspace_id=$2::uuid),
    busiest AS (SELECT agent_hand_ons,person_wrote_at FROM source ORDER BY agent_hand_ons DESC LIMIT 1),
    maker AS (SELECT coalesce(s.agent_depth,0) AS depth,coalesce(s.chain_workspace_id,workspace_id) AS "workspaceId",coalesce(s.chain_chat_id,chat_id) AS "chatId",s.chain_computer AS computer,
        jsonb_build_object('workspaceId',workspace_id,'chatId',chat_id) AS "from",(s.maker_workspace_id,s.maker_chat_id) IS NOT DISTINCT FROM ($6::uuid,$7::text) AS answers
      FROM named n FULL JOIN source s USING(workspace_id,chat_id) WHERE n.chat_id IS NOT NULL OR ${working("s.workspace_id", "s.chat_id")} ORDER BY 1 DESC LIMIT 1),
    -- One read for each kind: each has an index of its own, and both kinds in one condition would use neither.
    recent AS (SELECT created_at FROM (${["workspace_token", "agent_handover"].map(kind => `(SELECT created_at FROM cloud_v2_prompt_outbox WHERE creator_user_id=$1
      AND sender_credential_kind='${kind}' AND created_at>statement_timestamp()-interval '1 hour' ORDER BY created_at DESC LIMIT $5)`).join(" UNION ALL ")}) sent ORDER BY created_at DESC LIMIT $5)
    SELECT coalesce((SELECT agent_hand_ons FROM busiest),0) AS count,
      coalesce((SELECT person_wrote_at FROM busiest),statement_timestamp())::text AS person_at,
      coalesce((SELECT floor(extract(epoch FROM statement_timestamp()-person_wrote_at)/60) FROM busiest),0)::int AS minutes,
      (SELECT count(*) FROM recent)::int AS sent,
      (SELECT ceil(extract(epoch FROM min(created_at)+interval '1 hour'-statement_timestamp())/60) FROM recent)::int AS next_minutes,
      (SELECT to_jsonb(maker) FROM maker) AS chain,
      EXISTS (SELECT 1 FROM cloud_v2_chats WHERE workspace_id=$6 AND chat_id=$7) AS made,
      ${working("$6", "$7")} AS working`,
  [sender.userId, sender.workspaceId ?? null, sender.contextId ?? null, sender.chatId ?? null, PER_HOUR, to.workspaceId, to.chatId])).rows[0]!;
  const { chain } = row;
  if (!row.made && chain && chain.depth >= AGENT_CHAIN_LIMITS.depth)
    throw new HttpError(409, "agent_chain_too_deep", "Zeros didn't make this chat: agents may make chats three below the one where a person wrote, and this chat is the third. " +
      "Do the work here, or say what is open and end your turn.");
  if (row.count + 1 > agentHandOnsAllowed(row.minutes))
    throw stopped(`agents have handed work on ${times(row.count, "time")} ${within(row.minutes)} without a person`, "It goes on when the person writes.");
  if (row.sent >= PER_HOUR)
    throw stopped(`this person's agents have sent ${PER_HOUR} messages within an hour`, `The next one can go out in ${times(Math.max(1, row.next_minutes ?? 1), "minute")}.`);
  // What works already only hears more. The person's own chat always hears from its agents, and so does the chat that made
  // this one: eight whose lead waits for them could never answer it.
  const begun: AgentChain | null = chain && (chain.computer !== null ? { computer: chain.computer } : { workspaceId: chain.workspaceId, chatId: chain.chatId });
  if (begun && !row.working && !chain!.answers && !("chatId" in begun && begun.workspaceId === to.workspaceId && begun.chatId === to.chatId)) await assertRoom(tx, begun);
  return { count: row.count + 1, personAt: row.person_at, chain: begun, from: chain?.from ?? null, depth: chain ? chain.depth + 1 : 0 };
}

/** The chats of one chain that work here now, without the person's own. Sends of one chain follow each other from here to their commit, so that the last free place is given once. */
export async function chainWorking(tx: Tx, chain: AgentChain): Promise<number> {
  const names = "computer" in chain ? [chain.computer] : [chain.workspaceId, chain.chatId];
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0)) /* lock_purpose='cloud-agent-chain' */", [JSON.stringify(["agent-chain", ...names])]);
  return (await tx.query<{ count: number }>(`SELECT count(*)::int AS count FROM cloud_v2_prompt_chats c
    WHERE ${"computer" in chain ? "chain_computer=$1" : "chain_workspace_id=$1 AND chain_chat_id=$2 AND (workspace_id,chat_id)<>($1,$2)"}
      AND ${working("c.workspace_id", "c.chat_id")}`, names)).rows[0]!.count;
}
async function assertRoom(tx: Tx, chain: AgentChain): Promise<void> {
  if (await chainWorking(tx, chain) >= AGENT_CHAIN_LIMITS.running)
    throw new HttpError(429, "agent_chain_busy", `Zeros stopped this message: ${AGENT_CHAIN_LIMITS.running} chats of this work are already working, the most at once. ` +
      "Do the work here, or wait until one has finished and send it again.");
}
