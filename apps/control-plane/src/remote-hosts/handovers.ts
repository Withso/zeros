import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { CloudAgentCredentialKeys } from "../agent-credentials/agent-credential-envelope.js";
import { HttpError } from "../authz.js";
import { actorChanged } from "../cloud/execution/errors.js";
import { agentHandOnsAllowed } from "../cloud/agent-hand-ons.js";
import { senderEnded, type CloudExecutionContexts, type ExecutionWorker } from "../cloud/execution/store.js";
import { hashCloudV2Token } from "../cloud/tokens.js";
import { CLOUD_V2_LIVE_ACCESS, cloudV2ActorAccess } from "../cloud/workspace-access.js";
import { withSystemTx, type Tx } from "../db.js";
import { heldOpen } from "../request-timing.js";
import { CloudWorkerScheduler } from "../worker-scheduler.js";
import {
  AGENT_HANDOVER_REFUSALS, AGENT_HANDOVER_SERVER_LIMITS, AgentHandoverReportSchema, AgentHandoverSchema,
  type AgentHandover, type AgentHandoverAnswer, type AgentHandoverAnswerRefusal, type AgentHandoverRefusal, type AgentHandoverState,
} from "./handover-contract.js";
import { openHandover, sealHandover } from "./handover-envelope.js";
import type { RemoteMachineSignals } from "./machine-signals.js";
import { PERSON_MAY_CONNECT, requireMayConnect } from "./staff.js";

const L = AGENT_HANDOVER_SERVER_LIMITS;
/** Only to protect the server. How many may work, and how many may come in an hour, the computer counts. */
const OPEN_PER_PERSON = 32;
/** A computer that asked no longer ago than this is there. */
export const HERE = "interval '2 minutes'";

const { chat: ChatGoal, newChat: NewChatGoal } = (() => {
  const [chat, newChat] = AgentHandoverSchema.shape.to.options;
  const { workspaceId, chatId } = chat.shape.chat.options[0].shape, { workspace, provider, model, effort, name } = newChat.shape;
  return { chat: z.strictObject({ kind: z.literal("chat"), workspaceId, chatId }),
    newChat: z.strictObject({ kind: z.literal("new-chat"), repositoryId: newChat.shape.projectId, workspace, provider, model, effort, name }) };
})();
const uuid = AgentHandoverSchema.shape.handoverId, chatId = ChatGoal.shape.chatId;
/** The turn that asks. Only what begins something needs one: what is under way belongs to its chat. A Personal workspace has
 * no `contextId` to name. */
export const AgentHandoverTurnSchema = z.strictObject({ chatId, contextId: uuid.optional() });
export const AgentHandoverLookupSchema = AgentHandoverTurnSchema.extend({ computerId: uuid });
/** What an agent says about work it hands over. Everything else in the document is the server's own knowledge. */
export const NewAgentHandoverSchema = AgentHandoverLookupSchema.extend({
  handoverId: uuid, to: z.discriminatedUnion("kind", [ChatGoal, NewChatGoal]), text: AgentHandoverSchema.shape.text,
});
type Turn = z.infer<typeof AgentHandoverTurnSchema>;
type Sender = { userId: string; workspaceId: string; messageId: string };

/** The chat on a computer that this person's agent named, by what it got back when work began there. */
export const AgentHandoverChatSchema = z.strictObject({ chatId, computerId: uuid, chat: ChatGoal.omit({ kind: true }) });

/** `online`: for one that takes no work, by its other questions, which a computer without this has too. */
export type AgentHandoverComputer = { computerId: string; name: string; state: "ready" | "away" | "off" | "update-needed"; online: boolean };
const { disabled, repositories, agents } = AgentHandoverReportSchema.options[2].shape;
const Repositories = z.strictObject({ disabled, repositories, agents });
export type AgentHandoverRepositories = z.infer<typeof Repositories>;
const Result = z.strictObject({ text: z.string(), cut: z.boolean() });
export type AgentHandoverReceipt = {
  handoverId: string;
  /** Rises with every change, so a chat that names the last one it saw misses none. */
  revision: number;
  state: AgentHandoverState; computer: { computerId: string; name: string | null };
  /** Until it begins: how long it may still wait for the computer and the person together. */
  leftMs: number | null;
  /** The computer has had it and hasn't said whether it began. */
  mayHaveStarted: boolean;
  refusal: { reason: AgentHandoverRefusal; message: string } | null;
  chat: { workspaceId: string; chatId: string } | null;
  result: z.infer<typeof Result> | null;
  /** `asked`: the computer hasn't said yet what the stop did. */
  stop: "asked" | "ended" | "person-since" | null;
  endedAt: number | null;
  /** Once it is over, this chat goes on by itself (handover-results.ts), unless its agent has heard so before. */
  comesBack: boolean;
};
/** An answer that the computer didn't take, the last one of each app. */
export type RefusedAnswer = Pick<AgentHandoverAnswer, "deviceKey" | "signature"> & { reason: AgentHandoverAnswerRefusal };
export type HandoverRow = {
  id: string; user_id: string; workspace_id: string; chat_id: string; machine_id: string; input_sha256: Buffer; document: unknown; state: AgentHandoverState;
  reason: AgentHandoverRefusal | null; destination_workspace_id: string | null; destination_chat_id: string | null; result: unknown; revision: number;
  counter: number; report_sha256: Buffer | null; challenge: string | null; answer: AgentHandoverAnswer | null; refused_answers: RefusedAnswer[]; created_at: Date; deadline: Date;
  stop_requested_at: Date | null; stop_result: "ended" | "person-since" | null; may_have_started: boolean; ended_at: Date | null;
  returns: boolean; told_at: Date | null; comes_back: boolean;
  host_id: string; computer: string | null; maybe: boolean; left_ms: number; ends_as: AgentHandoverState | null;
};

/** The computer hasn't said that it began. */
const BEFORE = "h.state IN ('waiting','asking')";
/** It may have begun without its word having come. */
const MAYBE = `(${BEFORE} AND h.delivered_at IS NOT NULL AND (h.state='waiting' OR coalesce(h.answer->>'decision'='yes',false)))`;
/** Everything that a piece of work hangs on, while it runs too. First the person's own right: their role, and their place in the
 * sending workspace and among that computer's people. */
const ALLOWED = `(EXISTS (SELECT 1 FROM remote_machine_people q WHERE q.machine_id=m.id AND q.user_id=h.user_id)
  AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id=m.org_id AND o.deleted_at IS NOT NULL)
  AND ${PERSON_MAY_CONNECT("h.user_id")} AND ${cloudV2ActorAccess("h.user_id")})`;
/** Then the side that sent it. A pause of all connections takes away neither: what waits keeps its time, and what has begun
 * goes on there and is heard of afterwards. */
const SENDER = `(w.archived_at IS NULL AND w.state NOT IN ('deleting','deleted') AND ${CLOUD_V2_LIVE_ACCESS}
  AND NOT EXISTS (SELECT 1 FROM cloud_v2_chats c WHERE c.workspace_id=h.workspace_id AND c.chat_id=h.chat_id AND c.deleted_at IS NOT NULL))`;
/** So often results start a turn in one chat before a person writes there. */
const ROUNDS_WITHOUT_PERSON = 50;
const HAND_ONS_WITHOUT_PERSON = agentHandOnsAllowed(Infinity);
const ROUNDS = `(SELECT count(DISTINCT r.told_by) FROM agent_handovers r WHERE r.workspace_id=c.workspace_id AND r.chat_id=c.chat_id AND r.told_at>=c.person_wrote_at)`;
/** How often its agents have gone on without the person, once that is too often. Null: they may go on. `c`: the chat. */
export const TOO_OFTEN = `(CASE WHEN ${ROUNDS}>=${ROUNDS_WITHOUT_PERSON} THEN ${ROUNDS} WHEN c.agent_hand_ons>=${HAND_ONS_WITHOUT_PERSON} THEN c.agent_hand_ons END)::int`;
/** Its end can still start a turn in the chat that sent it. Not after any stop, of that work or of that chat, by a person or
 * an agent. A person's stop of the whole machine is one for the chat that worked then. */
const comesBack = (often: string) => `(h.returns AND h.told_at IS NULL AND h.stop_requested_at IS NULL AND EXISTS (SELECT 1 FROM cloud_v2_prompt_chats c
  JOIN cloud_v2_chats k ON k.workspace_id=c.workspace_id AND k.chat_id=c.chat_id AND k.row->>'archived' IS DISTINCT FROM 'true'
  WHERE c.workspace_id=h.workspace_id AND c.chat_id=h.chat_id AND NOT c.stopped_by_person
    AND NOT EXISTS (SELECT 1 FROM cloud_v2_prompt_outbox p WHERE p.workspace_id=c.workspace_id AND p.chat_id=c.chat_id AND p.sequence=c.next_sequence AND p.cancel_requested AND p.cancel_cause='user')
    AND ${TOO_OFTEN} ${often}))`;
const COMES_BACK = comesBack("IS NULL");
/** The same, by everything that the work and its chat hang on. */
const goesOn = (comes: string) => `(w.state<>'failed' AND ${ALLOWED} AND ${SENDER} AND ${comes})`;
export const GOES_ON = goesOn(COMES_BACK);
/** It would, if the person said so. */
export const ASKS_TO_GO_ON = goesOn(comesBack("IS NOT NULL"));
/** A row as it is now. `ends_as`: what has become of it by now; `refused` and `failed` only where that right is gone. A computer
 * that may have begun has a day to say so, as long as it remembers itself. One that hasn't asked for a week says nothing more
 * about what runs there. */
export const SNAPSHOT = `SELECT h.*, m.host_id, m.name AS computer, facts.maybe, ${COMES_BACK} AS comes_back,
    greatest(0, floor(extract(epoch FROM h.deadline-clock_timestamp())*1000))::int AS left_ms,
    CASE WHEN h.ended_at IS NOT NULL THEN NULL WHEN m.released_at IS NOT NULL THEN 'dropped'
      WHEN NOT ${ALLOWED} THEN CASE WHEN ${BEFORE} OR h.state='queued' THEN 'refused' ELSE 'failed' END
      WHEN NOT ${SENDER} THEN 'dropped'
      WHEN NOT ${BEFORE} THEN CASE WHEN s.asked_at<=clock_timestamp()-interval '7 days' THEN 'dropped' END
      WHEN h.stop_requested_at IS NOT NULL AND NOT facts.maybe THEN 'stopped'
      WHEN h.deadline+CASE WHEN facts.maybe THEN interval '24 hours' ELSE interval '0' END<=clock_timestamp() THEN
        CASE WHEN h.answer->>'decision'='no' THEN 'denied' ELSE 'no-answer' END END AS ends_as
  FROM agent_handovers h JOIN remote_machines m ON m.id=h.machine_id JOIN cloud_v2_workspaces w ON w.id=h.workspace_id
  LEFT JOIN agent_handover_computers s ON s.machine_id=m.id
  CROSS JOIN LATERAL (SELECT ${MAYBE} AS maybe) facts`;
export const NOTHING_LEFT = "document=NULL,result=NULL,challenge=NULL,answer=NULL,refused_answers='[]'";
/** Writes down what has become of the open ones among `which`. One that changed meanwhile is looked at again next time. One
 * that had begun may still go on there. */
export const settle = (which: string) => `UPDATE agent_handovers h SET state=s.ends_as,ended_at=clock_timestamp(),
    reason=CASE WHEN s.ends_as IN ('refused','failed') THEN 'no-access' END,may_have_started=s.maybe OR s.destination_chat_id IS NOT NULL,${NOTHING_LEFT}
  FROM (${SNAPSHOT} WHERE h.ended_at IS NULL AND ${which}) s WHERE h.id=s.id AND h.revision=s.revision AND s.ends_as IS NOT NULL`;

/** What time alone takes away, whether or not this is switched on. */
export const HANDOVERS_FORGOTTEN = [
  "UPDATE agent_handovers SET document=NULL WHERE ended_at IS NULL AND document IS NOT NULL AND deadline<=clock_timestamp()",
  "UPDATE agent_handovers SET result=NULL WHERE result IS NOT NULL AND ended_at<=clock_timestamp()-interval '24 hours'",
  "UPDATE agent_handovers SET returns=false WHERE returns AND told_at IS NULL AND ended_at<=clock_timestamp()-interval '24 hours'",
  "DELETE FROM agent_handover_lookups WHERE created_at<=clock_timestamp()-interval '1 minute'",
  "DELETE FROM agent_handovers WHERE ended_at<=clock_timestamp()-interval '30 days'",
];
/** Switched off, nothing here answers any more, so what was under way ends. */
export const HANDOVERS_ENDED = `UPDATE agent_handovers h SET state='dropped',ended_at=clock_timestamp(),may_have_started=${MAYBE} OR destination_chat_id IS NOT NULL,${NOTHING_LEFT} WHERE ended_at IS NULL`;

/** A person's computers, as far as an agent in this workspace may hear of them: others read along in an organization's, so there
 * it is never another organization's computer. */
const COMPUTERS = (workspaceId: string) => `remote_machine_people p JOIN remote_machines m ON m.id=p.machine_id AND m.released_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id=m.org_id AND o.deleted_at IS NOT NULL)
  AND (m.org_id IS NULL OR EXISTS (SELECT 1 FROM cloud_v2_workspaces source JOIN organizations home ON home.id=source.org_id
    WHERE source.id=${workspaceId} AND (home.is_personal OR home.id=m.org_id)))`;
/** Whether the agents of this turn's person, or of the owner where turns name nobody, read of computers at all: only
 * when that person may connect one and has one. Never in a Bot's workspace. */
export async function handsOver(tx: Tx, workspaceId: string, userId: string | null): Promise<boolean> {
  const person = "coalesce($2::uuid,w.creator_user_id)";
  return !!(await tx.query(`SELECT 1 FROM cloud_v2_workspaces w WHERE w.id=$1 AND w.bot_parent IS NULL
    AND ${PERSON_MAY_CONNECT(person)} AND EXISTS (SELECT 1 FROM ${COMPUTERS("$1")} WHERE p.user_id=${person})`, [workspaceId, userId])).rowCount;
}

const notFound = () => new HttpError(404, "not_found", "Not found");
const conflict = () => new HttpError(409, "handover_conflict", "This number was already used for other work. Use a new one.");
const refusal = (reason: AgentHandoverRefusal) => new HttpError(409, "handover_refused", AGENT_HANDOVER_REFUSALS[reason]);
/** As a person's screen shows a name, or nothing. */
export const label = (value: string | null | undefined) => [...(value ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim()].slice(0, 200).join("").trim() || null;

/** Whether that was new for the agent. */
async function told(tx: Tx, rows: readonly HandoverRow[]): Promise<boolean> {
  const over = rows.filter(({ ended_at, returns, told_at }) => ended_at && returns && !told_at).map(({ id }) => id);
  return over.length > 0 && !!(await tx.query("UPDATE agent_handovers SET told_at=clock_timestamp() WHERE id=ANY($1) AND told_at IS NULL", [over])).rowCount;
}

/** Work that an agent in a Cloud workspace hands to one of the person's computers: making it, what became of it, and its
 * stop. The computer decides whether it does it, and the server only carries it there. */
export class AgentHandovers {
  constructor(readonly pool: pg.Pool, private readonly keys: CloudAgentCredentialKeys, private readonly signals: Pick<RemoteMachineSignals, "open">,
    private readonly execution: Pick<CloudExecutionContexts, "authorizedContext">,
    /** `comeBack`: results come by themselves. */
    private readonly options: { holdMs?: number; comeBack?: boolean } = {}) {}

  // ── The Cloud workspace's side ──

  offered(workspaceId: string): Promise<boolean> {
    return withSystemTx(this.pool, tx => handsOver(tx, workspaceId, null), { consistentRead: true });
  }

  async computers(worker: ExecutionWorker, turn: Turn): Promise<{ computers: AgentHandoverComputer[] }> {
    const sender = await this.sender(worker, turn);
    return withSystemTx(this.pool, async tx => {
      await sender.check(tx);
      await requireMayConnect(tx, sender.userId);
      return { computers: (await this.of(tx, sender)).map(({ host_id, name, state, online }) => ({ computerId: host_id, name, state, online })) };
    }, { consistentRead: true });
  }

  /** Where on a computer this person's agents may work, as it says itself. It stands here only until it is read. */
  async repositories(worker: ExecutionWorker, { computerId, ...turn }: z.infer<typeof AgentHandoverLookupSchema>, signal: AbortSignal): Promise<AgentHandoverRepositories> {
    const sender = await this.sender(worker, turn), { userId, check } = sender, id = randomUUID();
    const waiting = this.wait(id), until = performance.now() + (this.options.holdMs ?? L.holdMs);
    try {
      await withSystemTx(this.pool, async tx => {
        await check(tx);
        await requireMayConnect(tx, userId);
        await tx.query("INSERT INTO agent_handover_lookups(id,machine_id,user_id) VALUES($1,$2,$3)", [id, (await this.computer(tx, sender, computerId)).id, userId]);
      });
      for (;;) {
        const said = await withSystemTx(this.pool, async tx => {
          await check(tx);
          await requireMayConnect(tx, userId);
          return (await tx.query<{ reply: unknown }>("SELECT reply FROM agent_handover_lookups WHERE id=$1 AND reply IS NOT NULL", [id])).rows[0];
        }, { consistentRead: true });
        if (said) return openHandover(said.reply, Repositories, { kind: "repositories", id, userId }, this.keys);
        const left = until - performance.now();
        if (left <= 0 || signal.aborted || waiting.over()) throw new HttpError(503, "computer_not_answering", "That computer didn't answer. It may be off. Try again later.");
        await heldOpen(waiting.wait(left, signal));
      }
    } finally {
      waiting.close();
      await withSystemTx(this.pool, tx => tx.query("DELETE FROM agent_handover_lookups WHERE id=$1", [id]));
    }
  }

  /** Once for each number: asked again, also in a later turn, it says where that work stands. */
  async create(worker: ExecutionWorker, input: z.infer<typeof NewAgentHandoverSchema>): Promise<{ receipt: AgentHandoverReceipt; replay: boolean }> {
    const { handoverId, computerId, to, text, contextId } = input;
    const hash = createHash("sha256").update(JSON.stringify([input.chatId, computerId, to, text])).digest();
    const made = async (tx: Tx) => {
      const { rows: [row] } = await tx.query<HandoverRow>("SELECT workspace_id,chat_id,input_sha256 FROM agent_handovers WHERE id=$1", [handoverId]);
      if (!row) return null;
      if (row.workspace_id !== (await this.workspace(tx, worker)).id || row.chat_id !== input.chatId || !row.input_sha256.equals(hash)) throw conflict();
      return { receipt: await this.current(tx, handoverId), replay: true };
    };
    const before = await withSystemTx(this.pool, made);
    if (before) return before;
    const { userId, check, workspaceId, messageId } = await this.sender(worker, { chatId: input.chatId, contextId });
    return withSystemTx(this.pool, async tx => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0)) /* lock_purpose='agent-handovers' */", [`agent-handovers:${userId}`]);
      const meanwhile = await made(tx);
      if (meanwhile) return meanwhile;
      // In the order of a person's Stop, which therefore comes before the check or finds this row.
      await tx.query("SELECT 1 FROM cloud_v2_workspaces WHERE id=$1 FOR UPDATE", [workspaceId]);
      await tx.query("SELECT 1 FROM cloud_v2_prompt_chats WHERE workspace_id=$1 AND chat_id=$2 FOR SHARE", [workspaceId, input.chatId]);
      await check(tx);
      await requireMayConnect(tx, userId);
      const computer = await this.computer(tx, { userId, workspaceId }, computerId);
      const { open } = (await tx.query<{ open: number }>(`SELECT count(*)::int AS open FROM (${SNAPSHOT} WHERE h.user_id=$1 AND h.ended_at IS NULL) s WHERE ends_as IS NULL`, [userId])).rows[0]!;
      if (open >= OPEN_PER_PERSON)
        throw new HttpError(429, "handovers_limited", `${OPEN_PER_PERSON} pieces of this person's work are under way on other computers, the most at once. Wait until one has finished.`);
      const work = await this.document(tx, { userId, workspaceId, chatId: input.chatId, messageId }, { handoverId, computerId, to, text });
      await tx.query(`INSERT INTO agent_handovers(id,user_id,workspace_id,chat_id,machine_id,input_sha256,document,deadline,returns,sent_by,history_revision)
        VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+$8*interval '1 millisecond',$9,$10,
          coalesce((SELECT (row->'historyState'->>'revision')::bigint FROM cloud_v2_chats WHERE workspace_id=$3 AND chat_id=$4),0))`,
      [handoverId, userId, workspaceId, input.chatId, computer.id, hash, sealHandover(work, { kind: "document", id: handoverId, userId }, this.keys), L.answerWithinMs, this.options.comeBack === true, messageId]);
      const row = await this.row(tx, handoverId);
      if (row.ends_as) throw actorChanged();
      return { receipt: this.receipt(row), replay: false };
    });
  }

  /** `after`: the last revision this chat saw. Then it waits for a later one, until `waitMs` has passed. */
  async read(worker: ExecutionWorker, chat: string, handoverId: string, { after, waitMs }: { after?: number | undefined; waitMs: number }, signal: AbortSignal): Promise<AgentHandoverReceipt> {
    const waiting = this.wait(handoverId), until = performance.now() + Math.min(waitMs, L.holdMs);
    try {
      for (;;) {
        const receipt = await withSystemTx(this.pool, async tx => {
          await this.owned(tx, worker, chat, handoverId);
          return this.current(tx, handoverId);
        });
        const left = until - performance.now();
        if (after === undefined || receipt.revision > after || left <= 0 || signal.aborted || waiting.over()) return receipt;
        await heldOpen(waiting.wait(left, signal));
      }
    } finally { waiting.close(); }
  }

  /** What this chat sent that chat on a computer, the oldest first, as far as it began there. Every look of its agent asks this,
   * so whatever is over here has been told. `read` tells nothing: an agent that only hands work on uses it too. */
  async inChat(worker: ExecutionWorker, { chatId, computerId, chat }: z.infer<typeof AgentHandoverChatSchema>): Promise<{ handovers: AgentHandoverReceipt[] }> {
    return withSystemTx(this.pool, async tx => {
      const { id } = await this.workspace(tx, worker), values = [id, chatId, computerId, chat.workspaceId, chat.chatId];
      const which = `h.id IN (SELECT a.id FROM agent_handovers a JOIN remote_machines c ON c.id=a.machine_id WHERE a.workspace_id=$1 AND a.chat_id=$2
        AND c.host_id=$3 AND a.destination_workspace_id=$4 AND a.destination_chat_id=$5 ORDER BY a.created_at DESC,a.id DESC LIMIT ${L.items})`;
      await tx.query(settle(which), values);
      const read = async () => (await tx.query<HandoverRow>(`${SNAPSHOT} WHERE ${which} ORDER BY h.created_at,h.id`, values)).rows;
      let rows = await read();
      if (!rows.length) throw notFound();
      if (await told(tx, rows)) rows = await read();
      return { handovers: rows.map(row => this.receipt(row)) };
    });
  }

  /** Before the computer has it, it is over at once. Else the computer ends it, unless a person wrote in that chat since. */
  async stop(worker: ExecutionWorker, chat: string, handoverId: string): Promise<AgentHandoverReceipt> {
    return withSystemTx(this.pool, async tx => {
      await this.owned(tx, worker, chat, handoverId);
      await tx.query("UPDATE agent_handovers SET stop_requested_at=clock_timestamp() WHERE id=$1 AND ended_at IS NULL AND stop_requested_at IS NULL", [handoverId]);
      const receipt = await this.current(tx, handoverId);
      return await told(tx, [await this.row(tx, handoverId)]) ? this.current(tx, handoverId) : receipt;
    });
  }

  // ── Upkeep ──

  async sweep(): Promise<void> {
    // Another server may do the same right now: each takes what the other doesn't hold.
    for (const statement of [settle("h.id IN (SELECT id FROM agent_handovers WHERE ended_at IS NULL FOR UPDATE SKIP LOCKED)"), ...HANDOVERS_FORGOTTEN]) await withSystemTx(this.pool, tx => tx.query(statement));
  }

  /** How long until the next one ends or is forgotten. */
  async nextDue(): Promise<number | null> {
    const { rows: [due] } = await withSystemTx(this.pool, tx => tx.query<{ ms: number | null }>(`SELECT extract(epoch FROM min(at)-clock_timestamp())*1000 AS ms FROM (
      SELECT min(CASE WHEN ends_as IS NOT NULL THEN clock_timestamp() WHEN deadline>clock_timestamp() THEN deadline
        WHEN document IS NOT NULL THEN clock_timestamp() WHEN maybe THEN deadline+interval '24 hours' END) AS at FROM (${SNAPSHOT} WHERE h.ended_at IS NULL) open
      UNION ALL SELECT min(ended_at)+interval '24 hours' FROM agent_handovers WHERE result IS NOT NULL
      UNION ALL SELECT min(ended_at)+interval '24 hours' FROM agent_handovers WHERE returns AND told_at IS NULL AND ended_at IS NOT NULL
      UNION ALL SELECT min(created_at)+interval '1 minute' FROM agent_handover_lookups
      UNION ALL SELECT min(ended_at)+interval '30 days' FROM agent_handovers WHERE ended_at IS NOT NULL) due`), { consistentRead: true });
    return due?.ms === null || due?.ms === undefined ? null : Math.max(0, Number(due.ms));
  }

  // ── What the server itself knows ──

  /** For a change of one row. Whatever ends its access is written into it first, so nothing else has to wake this. */
  private wait(id: string) { return this.signals.open({ machineId: id, organizationId: null, ownerId: null }); }

  /** The person whose message this turn answers, as themselves: whoever only pays for it can't hand their work on. */
  private async sender(worker: ExecutionWorker, { chatId, contextId }: Turn): Promise<Sender & { check(tx: Tx): Promise<void> }> {
    if (contextId) {
      const { context, check } = await this.execution.authorizedContext(worker, contextId, ["turn"]);
      if (senderEnded(context) || !context.user_id || !context.user_message_id || context.chat_id !== chatId) throw actorChanged();
      return { check, userId: context.user_id, workspaceId: context.workspace_id, messageId: context.user_message_id };
    }
    // Its owner is the only person of a Personal workspace, and the message that is being answered names the turn.
    const answering = async (tx: Tx) => {
      const { rows: [row] } = await tx.query<Sender>(`SELECT w.id AS "workspaceId", w.creator_user_id AS "userId", p.user_message_id AS "messageId"
        FROM cloud_v2_workspaces w JOIN cloud_v2_prompt_chats c ON c.workspace_id=w.id AND c.chat_id=$3
        JOIN cloud_v2_prompt_outbox p ON p.workspace_id=c.workspace_id AND p.chat_id=c.chat_id AND p.epoch=c.epoch AND p.access_epoch=w.access_epoch
        WHERE w.worker_token_hash=$1 AND w.worker_boot_id=$2 AND w.execution_mode<>'active' AND w.bot_parent IS NULL AND w.state='running' AND ${CLOUD_V2_LIVE_ACCESS}
          AND p.creator_user_id=w.creator_user_id AND p.state IN ('dispatching','accepted') AND NOT p.cancel_requested
        ORDER BY p.sequence DESC LIMIT 1`, [hashCloudV2Token(worker.token), worker.bootId, chatId]);
      if (!row) throw actorChanged();
      return row;
    };
    return { ...await withSystemTx(this.pool, answering, { consistentRead: true }), check: async tx => { await answering(tx); } };
  }

  private async document(tx: Tx, from: Sender & { chatId: string },
    { handoverId, computerId, to, text }: Pick<z.infer<typeof NewAgentHandoverSchema>, "handoverId" | "computerId" | "to" | "text">): Promise<AgentHandover> {
    const { rows: [known] } = await tx.query<{ hand_ons: number; person_at: string; depth: number; chain_workspace: string; chain_chat: string; began: string | null;
      title: string | null; name: string | null; plan: boolean }>(`SELECT c.agent_hand_ons AS hand_ons, c.agent_depth AS depth,
        floor(extract(epoch FROM coalesce(c.person_wrote_at,p.created_at))*1000)::bigint::text AS person_at,
        coalesce(c.chain_workspace_id,c.workspace_id) AS chain_workspace, coalesce(c.chain_chat_id,c.chat_id) AS chain_chat, c.chain_computer AS began,
        t.row->>'title' AS title, u.display_name AS name, coalesce(p.payload->>'permissionMode'='plan',p.payload IS NULL) AS plan
      FROM cloud_v2_prompt_chats c JOIN cloud_v2_prompt_outbox p ON p.workspace_id=c.workspace_id AND p.chat_id=c.chat_id AND p.user_message_id=$3
      JOIN users u ON u.id=$4 LEFT JOIN cloud_v2_chats t ON t.workspace_id=c.workspace_id AND t.chat_id=c.chat_id
      WHERE c.workspace_id=$1 AND c.chat_id=$2`, [from.workspaceId, from.chatId, from.messageId, from.userId]);
    if (!known) throw actorChanged();
    // A Cloud chat plans or may do everything, and one whose message is gone counts as planning. Elsewhere it only gets a chat
    // that asks: with full access nobody could ever let it work there without a question.
    const mode = known.plan ? "plan" as const : "full" as const, place = { at: "computer" as const, computerId };
    // The person's chat may be on one of their computers (agentChainOf): then an agent there handed the work to Cloud.
    const [, computer, workspaceId, chatId] = known.began?.split("/") ?? [];
    const work = AgentHandoverSchema.safeParse({
      version: 1, handoverId, sentBy: "agent",
      startedBy: { accountId: from.userId, name: label(known.name), chat: known.began ? { at: "computer", computerId: computer, workspaceId, chatId }
        : { at: "cloud", workspaceId: known.chain_workspace, chatId: known.chain_chat } },
      from: { chat: { at: "cloud", workspaceId: from.workspaceId, chatId: from.chatId }, title: label(known.title), depth: known.depth, mode },
      handOns: known.hand_ons + 1, personAt: Number(known.person_at), text,
      to: to.kind === "chat" ? { kind: "chat", chat: { ...place, workspaceId: to.workspaceId, chatId: to.chatId } }
        : { kind: "new-chat", at: place, projectId: to.repositoryId, workspace: to.workspace, provider: to.provider, model: to.model, effort: to.effort, name: to.name, mode: known.plan ? "plan" : "ask" },
    });
    if (!work.success) throw new HttpError(400, "invalid_request", "This work can't be handed over");
    return work.data;
  }

  private async of(tx: Tx, { userId, workspaceId }: Pick<Sender, "userId" | "workspaceId">, computerId: string | null = null) {
    return (await tx.query<{ id: string; host_id: string } & Omit<AgentHandoverComputer, "computerId">>(`SELECT m.id, m.host_id, m.name,
        CASE WHEN s.takes IS NULL THEN 'update-needed' WHEN NOT s.takes THEN 'off' WHEN s.asked_at>clock_timestamp()-${HERE} THEN 'ready' ELSE 'away' END AS state,
        coalesce(CASE WHEN s.takes THEN s.asked_at>clock_timestamp()-${HERE} ELSE m.last_answered_at>clock_timestamp()-interval '6 minutes' END,false) AS online
      FROM ${COMPUTERS("$3")} LEFT JOIN agent_handover_computers s ON s.machine_id=m.id WHERE p.user_id=$1 AND ($2::uuid IS NULL OR m.host_id=$2)
      ORDER BY m.name, s.asked_at DESC NULLS LAST, m.id LIMIT ${L.computers}`, [userId, computerId, workspaceId])).rows;
  }

  /** One that is only away still gets it when it comes back. One that takes nothing, or can't, is refused at once. */
  private async computer(tx: Tx, sender: Pick<Sender, "userId" | "workspaceId">, computerId: string) {
    const found = await this.of(tx, sender, computerId), computer = found.find(({ state }) => state === "ready") ?? found.find(({ state }) => state === "away") ?? found[0];
    if (!computer) throw new HttpError(404, "computer_not_found", "This person has no such computer");
    if (computer.state === "off") throw refusal("administrator");
    if (computer.state === "update-needed") throw new HttpError(409, "computer_update_needed", "That computer needs a newer Zeros before agents can send work to it.");
    return computer;
  }

  private async workspace(tx: Tx, worker: ExecutionWorker): Promise<{ id: string }> {
    const { rows: [row] } = await tx.query<{ id: string }>(`SELECT w.id FROM cloud_v2_workspaces w WHERE w.worker_token_hash=$1 AND w.worker_boot_id=$2
      AND w.state IN ('starting','running','stopping') AND ${CLOUD_V2_LIVE_ACCESS}`, [hashCloudV2Token(worker.token), worker.bootId]);
    if (!row) throw new HttpError(401, "worker_unauthorized", "Worker authorization is no longer current");
    return row;
  }

  private async owned(tx: Tx, worker: ExecutionWorker, chat: string, handoverId: string): Promise<void> {
    const { id } = await this.workspace(tx, worker);
    if (!(await tx.query("SELECT 1 FROM agent_handovers WHERE id=$1 AND workspace_id=$2 AND chat_id=$3", [handoverId, id, chat])).rowCount) throw notFound();
  }

  private async row(tx: Tx, handoverId: string): Promise<HandoverRow> {
    return (await tx.query<HandoverRow>(`${SNAPSHOT} WHERE h.id=$1`, [handoverId])).rows[0]!;
  }

  private async current(tx: Tx, handoverId: string): Promise<AgentHandoverReceipt> {
    await tx.query(settle("h.id=$1"), [handoverId]);
    return this.receipt(await this.row(tx, handoverId));
  }

  private receipt(row: HandoverRow): AgentHandoverReceipt {
    const before = row.state === "waiting" || row.state === "asking";
    return {
      handoverId: row.id, revision: row.revision, state: row.state, computer: { computerId: row.host_id, name: row.computer }, leftMs: before ? row.left_ms : null,
      mayHaveStarted: row.ended_at ? row.may_have_started : row.maybe, refusal: row.reason && { reason: row.reason, message: AGENT_HANDOVER_REFUSALS[row.reason] },
      chat: row.destination_workspace_id && row.destination_chat_id ? { workspaceId: row.destination_workspace_id, chatId: row.destination_chat_id } : null,
      result: row.result === null ? null : openHandover(row.result, Result, { kind: "result", id: row.id, userId: row.user_id }, this.keys),
      stop: row.stop_result ?? (row.stop_requested_at && !row.ended_at ? "asked" : null), endedAt: row.ended_at?.getTime() ?? null, comesBack: !!this.options.comeBack && row.comes_back,
    };
  }
}

/** Ends and forgets each at its time, and looks again whenever something that one hangs on may have changed. `results`: then
 * chats whose work is over go on. */
export function handoverUpkeep(handovers: Pick<AgentHandovers, "sweep" | "nextDue">, results?: { start(): Promise<void>; nextDue(): Promise<number | null> }): CloudWorkerScheduler {
  return new CloudWorkerScheduler(60_000, async () => { await handovers.sweep(); await results?.start(); }, () => console.error("[agent-handovers] upkeep_unavailable"), async () => {
    const due = [await handovers.nextDue(), await results?.nextDue() ?? null].filter(ms => ms !== null);
    return due.length ? Math.min(...due) : null;
  }, { readBeforeRun: true });
}
