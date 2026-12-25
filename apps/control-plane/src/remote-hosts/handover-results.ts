import { randomUUID } from "node:crypto";
import type pg from "pg";
import { HttpError } from "../authz.js";
import { agentHandOnsAllowed, working } from "../cloud/agent-hand-ons.js";
import { CloudV2AgentSchema } from "../cloud/agent-providers.js";
import type { CloudV2PromptOutbox } from "../cloud/prompt-outbox.js";
import { withSystemTx, type Tx } from "../db.js";
import { AGENT_HANDOVER_SERVER_LIMITS, agentHandoverOver, type AgentGoOn, type AgentGoOnAnswer, type AgentHandoverOver } from "./handover-contract.js";
import { ASKS_TO_GO_ON, GOES_ON, TOO_OFTEN } from "./handovers.js";
import { PAUSED } from "./pause.js";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const FROM = `agent_handovers h JOIN remote_machines m ON m.id=h.machine_id JOIN cloud_v2_workspaces w ON w.id=h.workspace_id`;
/** Over, and worth a turn. What never began there has no answer to read, and neither has what ended with the person's access. */
const OVER = `h.state IN ('done','failed') AND h.reason IS DISTINCT FROM 'no-access' AND h.destination_chat_id IS NOT NULL AND h.ended_at>clock_timestamp()-interval '24 hours'`;
const NOW = `NOT ${PAUSED} AND NOT ${working("h.workspace_id", "h.chat_id")}`;
const DUE = `${OVER} AND ${GOES_ON} AND ${NOW}`;

/** Whether a result can still start a turn in this chat, as far as its computer has been heard of within a day, and when the
 * last thing that it waited for was over. */
export async function resultsOutstanding(tx: Tx, workspaceId: string, chatId: string): Promise<{ waits: boolean; endedAt: number | null }> {
  const { rows: [row] } = await tx.query<{ waits: boolean; ended_at: Date | null }>(`SELECT
      EXISTS (SELECT 1 FROM ${FROM} LEFT JOIN agent_handover_computers s ON s.machine_id=m.id WHERE h.workspace_id=$1 AND h.chat_id=$2 AND ${GOES_ON}
        AND (${OVER} OR h.ended_at IS NULL AND s.asked_at>clock_timestamp()-interval '24 hours')) AS waits,
      greatest((SELECT max(terminal_at) FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND chat_id=$2),
        (SELECT max(ended_at) FROM agent_handovers WHERE workspace_id=$1 AND chat_id=$2 AND returns)) AS ended_at`, [workspaceId, chatId]);
  return { waits: row!.waits, endedAt: row!.ended_at?.getTime() ?? null };
}

type Asking = AgentGoOn & { userId: string };
/** Chats that would go on, had their agents not done so too often without the person. `userId`: only this person's. */
async function asking(tx: Tx, userId: string | null): Promise<Asking[]> {
  return (await tx.query<Asking>(`SELECT held.user_id AS "userId",c.workspace_id AS "workspaceId",c.chat_id AS "chatId",${TOO_OFTEN} AS times,c.person_wrote_at::text AS since FROM cloud_v2_prompt_chats c
    JOIN (SELECT h.user_id,h.workspace_id,h.chat_id FROM ${FROM} WHERE ($1::uuid IS NULL OR h.user_id=$1) AND ${OVER} AND ${ASKS_TO_GO_ON} AND ${NOW}
      GROUP BY h.user_id,h.workspace_id,h.chat_id) held USING(workspace_id,chat_id) ORDER BY c.person_wrote_at,c.chat_id,held.user_id`, [userId])).rows;
}
/** What this person's apps show them. */
export const chatsThatAsk = async (tx: Tx, userId: string): Promise<AgentGoOn[]> =>
  (await asking(tx, userId)).slice(0, AGENT_HANDOVER_SERVER_LIMITS.items).map(({ userId: _, ...chat }) => chat);
/** Wakes the streams of the person's apps, as the trigger for a computer's questions does. */
const tellApps = (tx: Tx, userId: string) => tx.query(`SELECT pg_notify('zeros_local_commands',json_build_object('userId',user_id,'deviceId',device_id)::text)
  FROM local_command_devices WHERE user_id=$1 AND machine_ref IS NULL AND revoked_at IS NULL`, [userId]);

export const noQuestion = () => new HttpError(404, "not_found", "There is no such question any more");
/** The person's word on such a chat. Yes ("Continue") counts as if they had written there. After no ("Stop here") nothing that waits comes back to it. */
export async function answerGoOn(tx: Tx, userId: string, { workspaceId, chatId, since, yes }: AgentGoOnAnswer): Promise<void> {
  await tx.query("SELECT 1 FROM cloud_v2_workspaces WHERE id=$1 FOR UPDATE", [workspaceId]);
  if (!(await asking(tx, userId)).some(chat => chat.workspaceId === workspaceId && chat.chatId === chatId && chat.since === since))
    throw noQuestion();
  await tx.query(yes ? "UPDATE cloud_v2_prompt_chats SET person_wrote_at=clock_timestamp(),agent_hand_ons=0 WHERE workspace_id=$1 AND chat_id=$2"
    : "UPDATE agent_handovers SET returns=false WHERE workspace_id=$1 AND chat_id=$2 AND returns AND told_at IS NULL", [workspaceId, chatId]);
  await tx.query("SELECT pg_notify('zeros_agent_handover',$1)", [workspaceId]);
  await tellApps(tx, userId);
}

type Waiting = {
  workspace_id: string; chat_id: string; user_id: string; agent: string | null; model: string | null; effort: string | null;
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
  /** The questions that people's apps were told of, and whose each is. */
  private asked = new Map<string, string>();
  constructor(private readonly pool: pg.Pool, private readonly prompts: Pick<CloudV2PromptOutbox, "enqueueApi">) {}

  async start(): Promise<void> {
    const asks = await this.asks(), moved = this.moved(asks);
    if (moved.size) await withSystemTx(this.pool, async tx => { for (const userId of moved) await tellApps(tx, userId); });
    this.asked = asks;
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
    if (this.moved(await this.asks()).size) return 0;
    const waiting = await this.waiting(), keys = new Set(waiting.map(keyOf));
    for (const key of this.later.keys()) if (!keys.has(key)) this.later.delete(key);
    return waiting.length ? Math.min(...waiting.map(chat => this.left(chat))) : null;
  }

  private async asks(): Promise<Map<string, string>> {
    const rows = await withSystemTx(this.pool, tx => asking(tx, null), { consistentRead: true });
    return new Map(rows.map(({ workspaceId, chatId, since, userId }) => [`${workspaceId}/${chatId}/${userId}/${since}`, userId]));
  }
  /** Whose questions have come or gone. */
  private moved(asks: Map<string, string>): Set<string> {
    return new Set([...[...asks].filter(([key]) => !this.asked.has(key)), ...[...this.asked].filter(([key]) => !asks.has(key))].map(([, userId]) => userId));
  }

  /** How long until it may go on: as often as agents may hand work on without a person, which rises by one each minute. */
  private left(chat: Waiting): number {
    const allowed = (chat.hand_ons + 1 - agentHandOnsAllowed(0)) * MINUTE - chat.since_ms;
    return Math.max(0, allowed, (this.later.get(keyOf(chat))?.at ?? 0) - performance.now());
  }

  private async waiting(): Promise<Waiting[]> {
    return (await withSystemTx(this.pool, tx => tx.query<Waiting>(`SELECT s.*, extract(epoch FROM clock_timestamp()-s.person_at::timestamptz)::float8*1000 AS since_ms FROM (
      SELECT h.workspace_id,h.chat_id,h.user_id,k.row->>'agentId' AS agent,k.row->>'model' AS model,k.row->>'effort' AS effort,
        c.agent_hand_ons AS hand_ons,coalesce(c.person_wrote_at,min(h.created_at))::text AS person_at,c.chain_workspace_id,c.chain_chat_id,c.chain_computer,min(h.ended_at) AS first,
        jsonb_agg(jsonb_build_object('id',h.id,'computerId',m.host_id,'workspaceId',h.destination_workspace_id,'chatId',h.destination_chat_id,'state',h.state) ORDER BY h.ended_at,h.id) AS work
      FROM ${FROM} JOIN cloud_v2_prompt_chats c ON c.workspace_id=h.workspace_id AND c.chat_id=h.chat_id JOIN cloud_v2_chats k ON k.workspace_id=h.workspace_id AND k.chat_id=h.chat_id
      WHERE ${DUE} GROUP BY h.workspace_id,h.chat_id,h.user_id,c.workspace_id,c.chat_id,k.workspace_id,k.chat_id) s ORDER BY s.first,s.chat_id,s.user_id`), { consistentRead: true })).rows;
  }

  /** Told and started in one transaction, under the workspace's lock, in which everything is asked again. */
  private async tell(chat: Waiting): Promise<void> {
    const messageId = randomUUID(), ids = chat.work.map(({ id }) => id);
    const mark = async (tx: Tx) => {
      const { rowCount } = await tx.query(`UPDATE agent_handovers SET told_at=clock_timestamp(),told_by=$2 WHERE told_at IS NULL AND returns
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
      over: { count: chat.hand_ons + 1, personAt: chat.person_at, from: null, depth: 0,
        chain: chat.chain_computer !== null ? { computer: chat.chain_computer } : chat.chain_workspace_id !== null ? { workspaceId: chat.chain_workspace_id, chatId: chat.chain_chat_id! } : null },
    }, undefined, async tx => { if (!marked) { marked = true; await mark(tx); } });
  }
}
const keyOf = ({ workspace_id, chat_id, user_id }: Waiting) => `${workspace_id}/${chat_id}/${user_id}`;
