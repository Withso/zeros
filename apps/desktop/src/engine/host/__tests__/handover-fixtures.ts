import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type { AgentHandover } from "@zeros/protocol/agent-handover";
import {
  AGENT_HANDOVER_SERVER_CONTEXTS, AGENT_HANDOVER_SERVER_LIMITS, AGENT_HANDOVER_SERVER_PATHS, AgentHandoverReportRequestSchema, AgentHandoverRequestSchema,
  type AgentHandoverAnswer, type AgentHandoverReport, type AgentHandoverRequest,
} from "@zeros/protocol/agent-handover-server";
import { nodeRemoteCrypto } from "../device-keys";

type HandoverReport = Extract<AgentHandoverReport, { kind: "handover" }>;
/** What the next question or report meets: lost before the server reads it, lost after it acted, or an answer of its own. */
export type HandoverFault = "lost" | "lost-after" | { status: number; code?: string };

/**
 * Zeros' server on loopback for one computer, as it offers work: a document with each question until the first report about it,
 * an answer until a newer report says something else or refuses it, a question by number until the next report. It checks the
 * computer's signature, and holds a question that has nothing to offer.
 */
export async function loopbackHandovers(audience: () => { hostId: string; profileId: string; hostKey: string }, holdMs = 300) {
  const work = new Map<string, { handover: AgentHandover; deadline: number; answers: Array<{ answer: AgentHandoverAnswer; handover: AgentHandover }>; asked: boolean }>();
  const reports = new Map<string, HandoverReport[]>();
  const others: AgentHandoverReport[] = [];
  const questions: Array<AgentHandoverRequest & { receivedAt: number }> = [], reportsAt: number[] = [];
  const faults = { question: [] as HandoverFault[], report: [] as HandoverFault[] };
  let extra: unknown[] = [], clock = () => Date.now();
  const waiting = new Set<() => void>();
  const wake = () => { for (const resume of [...waiting]) resume(); };
  const last = (handoverId: string) => reports.get(handoverId)?.at(-1);

  const items = (takes: boolean) => [...work.values()].flatMap(({ handover, deadline, answers, asked }) => {
    const now = last(handover.handoverId), offered: unknown[] = [];
    if (!now && takes) offered.push({ kind: "handover", handover, leftMs: Math.max(0, Math.min(deadline - clock(), AGENT_HANDOVER_SERVER_LIMITS.answerWithinMs)) });
    if (now?.state === "asking" && answers[0]) offered.push({ kind: "answer", ...answers[0] });
    if (asked) offered.push({ kind: "state", handoverId: handover.handoverId });
    return offered;
  }).concat(extra).slice(0, AGENT_HANDOVER_SERVER_LIMITS.items);

  const take = (report: AgentHandoverReport): [number, string?] => {
    if (report.kind === "unknown") extra = extra.filter(item => (item as { kind?: unknown }).kind !== "state" || (item as { handoverId?: unknown }).handoverId !== report.handoverId);
    if (report.kind !== "handover") return others.push(report), [204];
    const known = work.get(report.handoverId), seen = reports.get(report.handoverId) ?? [];
    if (!known) return [404];
    known.asked = false;
    const same = seen.find(other => other.counter === report.counter);
    if (same) return JSON.stringify(same) === JSON.stringify(report) ? [204] : [409, "handover_conflict"];
    if (seen.length && seen.at(-1)!.counter > report.counter) return [204];
    reports.set(report.handoverId, [...seen, report]);
    // A refused answer makes room for the next one, and an answer that something else followed is done.
    if (report.refusedAnswer) known.answers = known.answers.filter(({ answer }) => answer.signature !== report.refusedAnswer!.signature);
    if (report.state !== "asking") known.answers = [];
    return [204];
  };

  const server = http.createServer((request, response) => {
    void (async () => {
      let text = "";
      for await (const part of request) text += part;
      const isQuestion = request.url === AGENT_HANDOVER_SERVER_PATHS.request, isReport = request.url === AGENT_HANDOVER_SERVER_PATHS.report;
      const { payload, signature } = JSON.parse(text) as { payload: string; signature: string };
      const context = isQuestion ? AGENT_HANDOVER_SERVER_CONTEXTS.request : AGENT_HANDOVER_SERVER_CONTEXTS.report;
      const send = (status: number, body?: unknown) => void response.writeHead(status, { "content-type": "application/json" }).end(body === undefined ? undefined : JSON.stringify(body));
      if ((!isQuestion && !isReport) || !nodeRemoteCrypto.verify(audience().hostKey, Buffer.from(`${context}\0${payload}`), signature)) return send(403, { error: { code: "machine_proof_invalid" } });
      const fault = (isQuestion ? faults.question : faults.report).shift();
      if (fault === "lost") return void response.destroy();
      if (fault && typeof fault === "object") return send(fault.status, fault.code ? { error: { code: fault.code } } : undefined);
      if (isReport) {
        const { hostId, profileId, report } = AgentHandoverReportRequestSchema.parse(JSON.parse(payload));
        if (hostId !== audience().hostId || profileId !== audience().profileId) return send(403, { error: { code: "machine_proof_invalid" } });
        reportsAt.push(Date.now());
        const [status, code] = take(report);
        wake();
        return fault === "lost-after" ? void response.destroy() : send(status, code ? { error: { code } } : undefined);
      }
      const question = AgentHandoverRequestSchema.parse(JSON.parse(payload));
      questions.push({ ...question, receivedAt: Date.now() });
      if (!items(question.takes).length)
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); waiting.delete(done); resolve(); };
          const timer = setTimeout(done, holdMs);
          waiting.add(done);
          response.once("close", done);
        });
      const offered = items(question.takes);
      if (fault === "lost-after") return void response.destroy();
      send(200, { items: offered });
    })().catch(() => response.destroy());
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, questions, reportsAt, faults, others,
    /** Every report it took about one piece of work, oldest first. */
    reports: (handoverId: string) => reports.get(handoverId) ?? [],
    last,
    /** An agent elsewhere hands this over, with this long for a person to answer. */
    hand(handover: AgentHandover, leftMs = 10 * 60_000) { work.set(handover.handoverId, { handover, deadline: clock() + leftMs, answers: [], asked: false }); wake(); },
    /** A person's app sends its answer. The first that the computer didn't refuse is offered, with the document it was for. */
    answer(handoverId: string, answer: AgentHandoverAnswer, handover = work.get(handoverId)!.handover) { work.get(handoverId)!.answers.push({ answer, handover }); wake(); },
    /** The server lost track of it, and asks. */
    ask(handoverId: string) { work.get(handoverId)!.asked = true; wake(); },
    /** Offered with every question from now on, alongside the rest. */
    offer(items: unknown[]) { extra = items; wake(); },
    clock(now: () => number) { clock = now; },
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); wake(); server.closeAllConnections(); }),
  };
}
