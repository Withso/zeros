import { randomUUID } from "node:crypto";
import type pg from "pg";
import { HttpError } from "../authz.js";
import { agentHandOnsAllowed, working } from "../cloud/agent-hand-ons.js";
import { CloudV2AgentSchema } from "../cloud/agent-providers.js";
import type { CloudV2PromptOutbox } from "../cloud/prompt-outbox.js";
import { withSystemTx, type Tx } from "../db.js";
import { agentHandoverOver, type AgentHandoverOver } from "./handover-contract.js";
import { GOES_ON } from "./handovers.js";
import { PAUSED } from "./pause.js";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const FROM = `agent_handovers h JOIN remote_machines m ON m.id=h.machine_id JOIN cloud_v2_workspaces w ON w.id=h.workspace_id`;
/** Over, and worth a turn. What never began there has no answer to read, and neither has what ended with the person's access. */
const OVER = `h.state IN ('done','failed') AND h.reason IS DISTINCT FROM 'no-access' AND h.destination_chat_id IS NOT NULL AND h.ended_at>clock_timestamp()-interval '24 hours'`;
const DUE = `${OVER} AND ${GOES_ON} AND NOT ${PAUSED} AND NOT ${working("h.workspace_id", "h.chat_id")}`;

/** Whether a result can still start a turn in this chat, as far as its computer has been heard of within a day, and when the
 * last thing that it waited for was over. */
export async function resultsOutstanding(tx: Tx, workspaceId: string, chatId: string): Promise<{ waits: boolean; endedAt: number | null }> {
  const { rows: [row] } = await tx.query<{ waits: boolean; ended_at: Date | null }>(`SELECT
      EXISTS (SELECT 1 FROM ${FROM} LEFT JOIN agent_handover_computers s ON s.machine_id=m.id WHERE h.workspace_id=$1 AND h.chat_id=$2 AND ${GOES_ON}
        AND (${OVER} OR h.ended_at IS NULL AND s.asked_at>clock_timestamp()-interval '24 hours')) AS waits,
      greatest((SELECT max(terminal_at) FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND chat_id=$2),
        (SELECT max(ended_at) FROM agent_handovers WHERE workspace_id=$1 AND chat_id=$2 AND returns IS NOT NULL)) AS ended_at`, [workspaceId, chatId]);
  return { waits: row!.waits, endedAt: row!.ended_at?.getTime() ?? null };
}

type Waiting = {
  workspace_id: string; chat_id: string; user_id: string; agent: string | null; model: string | null; effort: string | null; plan: boolean;
  hand_ons: number; person_at: string; since_ms: number; chain_workspace_id: string | null; chain_chat_id: string | null; chain_computer: string | null;
  work: { id: string; computerId: string; workspaceId: string; chatId: string; state: "done" | "failed" }[];
};
/** Something came first: the person's message, a stop, or a look of the agent itself. */
class NoLonger extends Error {}

/** As packages/protocol names a session on a computer (remoteScopedId). */
const sessionId = ({ computerId, workspaceId, chatId }: Waiting["work"][number]) => `remote:${computerId.toLowerCase()}:${workspaceId.toLowerCase()}:${encodeURIComponent(chatId)}`;

/**
 * A Cloud chat goes on by itself once work that it handed to a computer is over and its agent hasn't heard so: one message and
 * one turn for everything that is over by then, as soon as the chat is idle. It says which sessions, never what they answered.
 */
export class HandoverResults {
  /** Chats whose turn couldn't start, such as without the agent's sign-in. */
  private readonly later = new Map<string, { at: number; pause: number }>();
  constructor(private readonly pool: pg.Pool, private readonly prompts: Pick<CloudV2PromptOutbox, "enqueueApi">) {}

  async start(): Promise<void> {
    for (const chat of await this.waiting()) {
      if (this.left(chat) > 0) continue;
      const key = keyOf(chat);
      try {
        await this.tell(chat);
        this.later.delete(key);
      } catch (error) {
        if (error instanceof NoLonger) continue;
        const before = this.later.get(key), pause = Math.min(HOUR, (before?.pause ?? MINUTE / 2) * 2);
        this.later.set(key, { at: performance.now() + pause, pause });
        if (!before) console.error("[agent-handovers] result_waits", error instanceof HttpError ? error.code : "error");
      }
    }
  }

  async nextDue(): Promise<number | null> {
    const waiting = await this.waiting(), keys = new Set(waiting.map(keyOf));
    for (const key of this.later.keys()) if (!keys.has(key)) this.later.delete(key);
    return waiting.length ? Math.min(...waiting.map(chat => this.left(chat))) : null;
  }

  /** How long until it may go on: as often as agents may hand work on without a person, which rises by one each minute. */
  private left(chat: Waiting): number {
    const allowed = (chat.hand_ons + 1 - agentHandOnsAllowed(0)) * MINUTE - chat.since_ms;
    return Math.max(0, allowed, (this.later.get(keyOf(chat))?.at ?? 0) - performance.now());
  }

  private async waiting(): Promise<Waiting[]> {
    return (await withSystemTx(this.pool, tx => tx.query<Waiting>(`SELECT s.*, extract(epoch FROM clock_timestamp()-s.person_at::timestamptz)::float8*1000 AS since_ms FROM (
      SELECT h.workspace_id,h.chat_id,h.user_id,k.row->>'agentId' AS agent,k.row->>'model' AS model,k.row->>'effort' AS effort,bool_or(h.returns='plan') AS plan,
        c.agent_hand_ons AS hand_ons,coalesce(c.person_wrote_at,min(h.created_at))::text AS person_at,c.chain_workspace_id,c.chain_chat_id,c.chain_computer,min(h.ended_at) AS first,
        jsonb_agg(jsonb_build_object('id',h.id,'computerId',m.host_id,'workspaceId',h.destination_workspace_id,'chatId',h.destination_chat_id,'state',h.state) ORDER BY h.ended_at,h.id) AS work
      FROM ${FROM} JOIN cloud_v2_prompt_chats c ON c.workspace_id=h.workspace_id AND c.chat_id=h.chat_id JOIN cloud_v2_chats k ON k.workspace_id=h.workspace_id AND k.chat_id=h.chat_id
      WHERE ${DUE} GROUP BY h.workspace_id,h.chat_id,h.user_id,c.workspace_id,c.chat_id,k.workspace_id,k.chat_id) s ORDER BY s.first,s.chat_id,s.user_id`), { consistentRead: true })).rows;
  }

  /** Told and started in one transaction, under the workspace's lock, in which everything is asked again. */
  private async tell(chat: Waiting): Promise<void> {
    const messageId = randomUUID(), ids = chat.work.map(({ id }) => id);
    const mark = async (tx: Tx) => {
      const { rowCount } = await tx.query(`UPDATE agent_handovers SET told_at=clock_timestamp(),told_by=$2 WHERE told_at IS NULL AND returns IS NOT NULL
        AND id IN (SELECT h.id FROM ${FROM} WHERE h.id=ANY($1) AND ${DUE})`, [ids, messageId]);
      if (rowCount !== ids.length) throw new NoLonger();
    };
    // One session is named once, by the last of its work.
    const sessions = new Map<string, AgentHandoverOver>();
    for (const work of chat.work) sessions.set(sessionId(work), { sessionId: sessionId(work), ended: work.state === "done" ? "completed" : "failed" });
    let marked = false;
    await this.prompts.enqueueApi(chat.workspace_id, chat.user_id, {
      chatId: chat.chat_id, userMessageId: messageId, agentId: CloudV2AgentSchema.parse(chat.agent), message: agentHandoverOver([...sessions.values()]),
      ...(chat.model && { model: chat.model }), ...(chat.effort && { effort: chat.effort }),
      // Without a mode of its own it runs in the chat's.
      over: { planOnly: chat.plan, handOn: { count: chat.hand_ons + 1, personAt: chat.person_at, from: null, depth: 0,
        chain: chat.chain_computer !== null ? { computer: chat.chain_computer } : chat.chain_workspace_id !== null ? { workspaceId: chat.chain_workspace_id, chatId: chat.chain_chat_id! } : null } },
    }, undefined, async tx => { if (!marked) { marked = true; await mark(tx); } });
  }
}
const keyOf = ({ workspace_id, chat_id, user_id }: Waiting) => `${workspace_id}/${chat_id}/${user_id}`;
