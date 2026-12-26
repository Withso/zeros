import { createHash } from "node:crypto";
import type pg from "pg";
import type { CloudAgentCredentialKeys } from "../agent-credentials/agent-credential-envelope.js";
import { HttpError } from "../authz.js";
import { withSystemTx, type Tx } from "../db.js";
import { heldOpen } from "../request-timing.js";
import {
  AGENT_HANDOVER_ENDS, AGENT_HANDOVER_SERVER_LIMITS, AgentHandoverSchema, agentHandoverAnswerInTime, agentHandoverAnswerSigned,
  type AgentGoOnAnswer, type AgentHandover, type AgentHandoverAnswerRequest, type AgentHandoverItem, type AgentHandoverQuestionsReply, type AgentHandoverQuestionsRequest,
  type AgentHandoverReply, type AgentHandoverReport, type AgentHandoverReportRequest, type AgentHandoverRequest, type AgentHandoverState,
} from "./handover-contract.js";
import { openHandover, sealHandover } from "./handover-envelope.js";
import { answerGoOn, chatsThatAsk, noQuestion } from "./handover-results.js";
import { HERE, label, NOTHING_LEFT, settle, SNAPSHOT, type HandoverRow } from "./handovers.js";
import type { RemoteMachineSignals } from "./machine-signals.js";
import { released, type MachineRow } from "./machines.js";
import { PAUSED, remoteAccessPaused } from "./pause.js";
import { mayNotConnect, PERSON_MAY_CONNECT } from "./staff.js";

const L = AGENT_HANDOVER_SERVER_LIMITS;
/** Waits for an answer of person $1. */
const ASKS = "h.user_id=$1 AND h.state='asking' AND h.answer IS NULL";
/** A report never goes back behind where the work already is. The other ends come after all of these. */
const STEP: Partial<Record<AgentHandoverState, number>> = { waiting: 0, asking: 1, refused: 1, denied: 1, "no-answer": 1, queued: 2, running: 3, needs_answer: 3 };

const gone = () => new HttpError(404, "not_found", "There is no such work any more");
const conflict = () => new HttpError(409, "handover_conflict", "This work already has another report");
const answered = () => new HttpError(409, "handover_answered", "This question already has an answer");

/** What an app reads beside the questions. `results`: that a chat goes on by itself. `go-on`: also the chats that ask whether they may. */
export type AppReads = "results" | "go-on";

/** The other two sides of the work in handovers.ts: the computer that it is for, which `RemoteMachines.said` has recognized, and
 * the person whose yes it needs. Taking an answer grants nothing: the computer checks it again by what it knows itself. */
export class AgentHandoverDelivery {
  constructor(readonly pool: pg.Pool, private readonly keys: CloudAgentCredentialKeys, private readonly signals: Pick<RemoteMachineSignals, "open">,
    /** `comeBack`: as in AgentHandovers. */
    private readonly options: { holdMs?: number; comeBack?: boolean } = {}) {}

  // ── The computer ──

  /** What is new for it. The question stays open until there is something, and a newer one of the same computer ends it. */
  async offer(machine: MachineRow, { takes }: AgentHandoverRequest, signal: AbortSignal): Promise<AgentHandoverReply> {
    const waiting = this.signals.open({ machineId: machine.id, organizationId: machine.org_id, ownerId: machine.owner_user_id });
    const until = performance.now() + (this.options.holdMs ?? L.holdMs);
    try {
      await withSystemTx(this.pool, async tx => {
        await this.connected(tx, machine.id);
        await tx.query(`INSERT INTO agent_handover_computers AS c (machine_id,takes) VALUES($1,$2) ON CONFLICT (machine_id) DO UPDATE SET takes=excluded.takes,
          back_at=CASE WHEN c.asked_at<clock_timestamp()-${HERE} THEN clock_timestamp() ELSE c.back_at END, asked_at=clock_timestamp()
          WHERE c.takes<>excluded.takes OR c.asked_at<clock_timestamp()-interval '1 minute'`, [machine.id, takes]);
      });
      for (;;) {
        const items = await withSystemTx(this.pool, tx => this.items(tx, machine.id, takes));
        const left = until - performance.now();
        if (items.length || left <= 0 || signal.aborted || waiting.over()) return { items };
        await heldOpen(waiting.wait(left, signal));
      }
    } finally { waiting.close(); }
  }

  private async connected(tx: Tx, machineId: string): Promise<void> {
    const { rows: [row] } = await tx.query<{ released: boolean; paused: boolean; allowed: boolean }>(`SELECT m.released_at IS NOT NULL AS released, ${PAUSED} AS paused,
      EXISTS (SELECT 1 FROM remote_machine_people p WHERE p.machine_id=m.id AND ${PERSON_MAY_CONNECT("p.user_id")}) AS allowed FROM remote_machines m WHERE m.id=$1`, [machineId]);
    if (!row || row.released) throw released();
    if (row.paused) throw remoteAccessPaused();
    if (!row.allowed) throw mayNotConnect();
  }

  /** Each is offered again until the computer has reported on it. A row that something else changes right now is left for the
   * wake that follows, so this never waits for a lock while it holds others. */
  private async items(tx: Tx, machineId: string, takes: boolean): Promise<AgentHandoverItem[]> {
    await this.connected(tx, machineId);
    const open = "SELECT id FROM agent_handovers WHERE machine_id=$1 AND ended_at IS NULL";
    await tx.query(settle(`h.id IN (${open} FOR UPDATE SKIP LOCKED)`), [machineId]);
    if (!takes) await tx.query(`UPDATE agent_handovers SET state='refused',reason='administrator',ended_at=clock_timestamp(),${NOTHING_LEFT}
      WHERE id IN (${open} AND state='waiting' AND delivered_at IS NULL FOR UPDATE SKIP LOCKED)`, [machineId]);
    const { rows } = await tx.query<HandoverRow & { lost: boolean }>(`SELECT s.*, s.state NOT IN ('waiting','asking') AND s.reported_at<c.back_at AS lost
      FROM (${SNAPSHOT} WHERE h.machine_id=$1 AND h.ended_at IS NULL FOR UPDATE OF h SKIP LOCKED) s JOIN agent_handover_computers c ON c.machine_id=s.machine_id
      WHERE s.ends_as IS NULL ORDER BY s.created_at,s.id`, [machineId]);
    const { rows: lookups } = await tx.query<{ id: string; user_id: string }>(`SELECT l.id,l.user_id FROM agent_handover_lookups l
      JOIN remote_machine_people p ON p.machine_id=l.machine_id AND p.user_id=l.user_id WHERE l.machine_id=$1 AND l.reply IS NULL ORDER BY l.created_at,l.id`, [machineId]);
    const short: AgentHandoverItem[] = lookups.map(({ id, user_id }) => ({ kind: "repositories", requestId: id, accountId: user_id }));
    const answers: (() => AgentHandoverItem)[] = [], documents: (() => AgentHandoverItem)[] = [];
    for (const row of rows) {
      const { id: handoverId, answer, left_ms: leftMs } = row, offered = row.document !== null && leftMs > 0;
      if (row.stop_requested_at && !row.stop_result) short.push({ kind: "stop", handoverId });
      else if (offered && row.state === "waiting") documents.push(() => ({ kind: "handover", handover: this.document(row), leftMs }));
      else if (offered && answer) answers.push(() => ({ kind: "answer", handover: this.document(row), answer }));
      else if (row.lost || row.maybe && leftMs === 0) short.push({ kind: "state", handoverId });
    }
    const items: AgentHandoverItem[] = [], delivered: string[] = [];
    let bytes = Buffer.byteLength('{"items":[]}');
    for (const make of [...short.map(item => () => item), ...answers, ...documents]) {
      const item = make();
      bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (items.length === L.items || bytes > L.replyBodyBytes) break;
      items.push(item);
      if (item.kind === "handover") delivered.push(item.handover.handoverId);
    }
    if (delivered.length) await tx.query("UPDATE agent_handovers SET delivered_at=clock_timestamp() WHERE id=ANY($1) AND delivered_at IS NULL", [delivered]);
    return items;
  }

  /** The same report again is taken as often as it comes. */
  async report(machine: MachineRow, { report }: AgentHandoverReportRequest): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      await this.connected(tx, machine.id);
      if (report.kind === "repositories") {
        const { requestId: id, accountId: userId, disabled, repositories, agents } = report, lookup = "agent_handover_lookups WHERE id=$1 AND machine_id=$2 AND user_id=$3";
        if (!(await tx.query(`SELECT 1 FROM ${lookup} FOR UPDATE`, [id, machine.id, userId])).rowCount) throw gone();
        await tx.query("UPDATE agent_handover_lookups SET reply=$2 WHERE id=$1 AND reply IS NULL", [id, sealHandover({ disabled, repositories, agents }, { kind: "repositories", id, userId }, this.keys)]);
        return;
      }
      const row = await this.locked(tx, report.handoverId, "machine_id", machine.id);
      if (!row) throw gone();
      if (report.kind === "handover") return this.takeReport(tx, row, report);
      if (row.ended_at) return;
      // It isn't offered again: whether it began is then nobody's to say.
      await tx.query(`UPDATE agent_handovers SET state=CASE WHEN stop_requested_at IS NOT NULL THEN 'stopped' WHEN state IN ('waiting','asking') THEN 'no-answer' ELSE 'failed' END,
        ended_at=clock_timestamp(),may_have_started=$2,${NOTHING_LEFT} WHERE id=$1`, [row.id, row.maybe]);
    });
  }

  private async takeReport(tx: Tx, row: HandoverRow, report: Extract<AgentHandoverReport, { kind: "handover" }>): Promise<void> {
    // Nothing changes an end, but a computer that got a refusal for its word would send it for ever.
    if (row.ended_at) return;
    const { counter, state, challenge, refusedAnswer, reason, chat, result, stop } = report, digest = createHash("sha256").update(JSON.stringify(report)).digest();
    if (counter < row.counter) return;
    if (counter === row.counter) {
      if (!row.report_sha256?.equals(digest)) throw conflict();
      await tx.query("UPDATE agent_handovers SET reported_at=clock_timestamp() WHERE id=$1", [row.id]);
      return;
    }
    if ((STEP[state] ?? Infinity) < STEP[row.state]!) throw conflict();
    // Another number is another question, which none of the answers was for.
    const same = challenge !== null && challenge === row.challenge;
    let answer = same ? row.answer : null, refused = same ? row.refused_answers : [];
    if (answer && refusedAnswer?.signature === answer.signature) {
      const { deviceKey, signature } = answer;
      refused = [...refused.filter(one => one.deviceKey !== deviceKey), { deviceKey, signature, reason: refusedAnswer.reason }];
      answer = null;
    }
    await tx.query(`UPDATE agent_handovers SET state=$2,counter=$3,report_sha256=$4,reported_at=clock_timestamp(),challenge=$5,reason=$6,answer=$7,refused_answers=$8,
        document=CASE WHEN $5::text IS NOT NULL THEN document END,destination_workspace_id=coalesce($9,destination_workspace_id),destination_chat_id=coalesce($10,destination_chat_id),
        result=$11,stop_result=coalesce($12,stop_result),ended_at=CASE WHEN $13 THEN clock_timestamp() END WHERE id=$1`,
    [row.id, state, counter, digest, challenge, reason, answer && JSON.stringify(answer), JSON.stringify(refused), chat?.workspaceId ?? null, chat?.chatId ?? null,
      result && sealHandover(result, { kind: "result", id: row.id, userId: row.user_id }, this.keys), stop, (AGENT_HANDOVER_ENDS as readonly string[]).includes(state)]);
  }

  // ── The person's apps ──

  /** What waits for this person. An app reads what a computer asks when it names a key by which that computer knows it, and of
   * the others only which chat waits for which computer. Naming is enough: every one of the person's own apps may know this.
   * `reads`: what the app knows beyond that. */
  async questions(userId: string, { deviceKeys }: AgentHandoverQuestionsRequest, reads?: AppReads): Promise<AgentHandoverQuestionsReply> {
    const more = !!reads && !!this.options.comeBack;
    const { rows, goOn } = await withSystemTx(this.pool, async tx => ({ goOn: more && reads === "go-on" ? await chatsThatAsk(tx, userId) : [], ...await tx.query<HandoverRow & { here: boolean }>(`SELECT s.*, EXISTS (SELECT 1 FROM remote_machine_devices d
        WHERE d.machine_id=s.machine_id AND d.user_id=s.user_id AND d.device_key=ANY($2)) AS here FROM (${SNAPSHOT} WHERE ${ASKS}) s
      WHERE s.ends_as IS NULL AND s.left_ms>0 AND s.document IS NOT NULL ORDER BY s.created_at,s.id LIMIT ${L.items}`, [userId, deviceKeys]) }), { consistentRead: true });
    return {
      questions: rows.filter(({ here }) => here).map(row => ({ handover: this.document(row), challenge: row.challenge!, leftMs: row.left_ms,
        refused: row.refused_answers.filter(({ deviceKey }) => deviceKeys.includes(deviceKey)).at(-1)?.reason ?? null, ...(more && row.comes_back && { comesBack: true as const }) })),
      ...(goOn.length > 0 && { goOn }),
      elsewhere: rows.filter(({ here }) => !here).map(row => ({ workspaceId: row.workspace_id, chatId: row.chat_id, computer: label(row.computer) ?? "Computer" })),
    };
  }

  /** "Continue?" for a chat whose agents have gone on too often without this person. */
  async goOn(userId: string, input: AgentGoOnAnswer): Promise<void> {
    if (!this.options.comeBack) throw noQuestion();
    await withSystemTx(this.pool, tx => answerGoOn(tx, userId, input));
  }

  /** Checked here so that one the computer would refuse anyway doesn't take the place of a good one. */
  async answer(userId: string, { handoverId, answer }: AgentHandoverAnswerRequest): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      const row = await this.locked(tx, handoverId, "user_id", userId);
      if (row?.state !== "asking" || row.document === null || !row.left_ms || row.challenge !== answer.challenge)
        throw new HttpError(404, "not_found", "This question is no longer open");
      if (row.answer?.signature === answer.signature) return;
      if (row.answer || row.refused_answers.some(({ signature }) => signature === answer.signature)) throw answered();
      const known = (await tx.query("SELECT 1 FROM remote_machine_devices WHERE machine_id=$1 AND user_id=$2 AND device_key=$3", [row.machine_id, userId, answer.deviceKey])).rowCount;
      if (!known || !agentHandoverAnswerSigned(answer, this.document(row)))
        throw new HttpError(403, "approver_proof_invalid", "This app didn't sign that answer, or that computer doesn't know the app");
      if (!agentHandoverAnswerInTime(answer.signedAt, { askedAt: row.created_at.getTime(), deadline: row.deadline.getTime() }))
        throw new HttpError(409, "machine_clock_wrong", "The clock on this computer or device is wrong. Correct it, then try again.");
      await tx.query("UPDATE agent_handovers SET answer=$2 WHERE id=$1", [handoverId, JSON.stringify(answer)]);
    });
  }

  /** Changes whenever a question of this person opens, closes or gets an answer: their apps' streams tell by it. Empty while
   * they could read none, so that it changes when they can again. */
  async waiting(tx: Tx, userId: string): Promise<string> {
    return ((await tx.query<{ waiting: string | null }>(`SELECT md5(string_agg(h.id::text||h.challenge||h.refused_answers::text,',' ORDER BY h.id)) AS waiting
      FROM agent_handovers h WHERE ${ASKS} AND NOT ${PAUSED} AND ${PERSON_MAY_CONNECT("$1")}`, [userId])).rows[0]?.waiting ?? "") + (this.options.comeBack ? (await chatsThatAsk(tx, userId)).map(({ workspaceId, chatId, since }) => `${workspaceId}/${chatId}/${since}`).join() : "");
  }

  private async locked(tx: Tx, handoverId: string, whose: "machine_id" | "user_id", owner: string): Promise<HandoverRow | undefined> {
    if (!(await tx.query(`SELECT 1 FROM agent_handovers WHERE id=$1 AND ${whose}=$2 FOR UPDATE`, [handoverId, owner])).rowCount) return;
    await tx.query(settle("h.id=$1"), [handoverId]);
    return (await tx.query<HandoverRow>(`${SNAPSHOT} WHERE h.id=$1`, [handoverId])).rows[0];
  }
  private document(row: HandoverRow): AgentHandover {
    return openHandover(row.document, AgentHandoverSchema, { kind: "document", id: row.id, userId: row.user_id }, this.keys);
  }
}
