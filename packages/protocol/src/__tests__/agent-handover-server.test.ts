import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AgentHandoverSchema, agentHandoverMessage, type AgentHandover } from "../agent-handover";
import {
  AGENT_HANDOVER_ANSWER_REFUSALS, AGENT_HANDOVER_ENDS, AgentHandoverAnswerRequestSchema, AgentHandoverQuestionsReplySchema, AgentHandoverQuestionsRequestSchema, AGENT_HANDOVER_SERVER_CONTEXTS, AGENT_HANDOVER_SERVER_LIMITS, AGENT_HANDOVER_STATES, AgentHandoverAnswerSchema, AgentHandoverItemSchema,
  AgentHandoverReplySchema, AgentHandoverReportRequestSchema, AgentHandoverReportSchema, AgentHandoverRequestSchema, agentHandoverAnswerInTime,
  agentHandoverAnswerMessage, agentHandoverAnswerSigned, agentHandoverRepositories, agentHandoverResult, type AgentHandoverAnswer, type AgentHandoverReport,
} from "../agent-handover-server";
import { DEVICE_APPROVAL_LIMITS } from "../device-commands";
import { canonicalRemoteJson } from "../remote-host";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [NUMBER, PERSON, MAC, SERVER, OTHER, REQUEST] = [1, 2, 3, 4, 5, 6].map(id) as [string, string, string, string, string, string];
const NOW = 1_800_000_000_000, MINUTE = 60_000, L = AGENT_HANDOVER_SERVER_LIMITS;
const CHALLENGE = "A".repeat(43), SIGNATURE = "B".repeat(86);
const lead = { at: "computer", computerId: MAC, workspaceId: "ws", chatId: "lead" } as const;
const handover = (change: Partial<AgentHandover> = {}): AgentHandover => AgentHandoverSchema.parse({
  version: 1, handoverId: NUMBER, sentBy: "agent", startedBy: { accountId: PERSON, name: "Priya", chat: lead }, from: { chat: lead, title: "Benchmarks", depth: 0, mode: "auto" },
  handOns: 1, personAt: NOW, text: "Run the benchmarks",
  to: { kind: "new-chat", at: { at: "computer", computerId: SERVER }, projectId: "repository", workspace: { kind: "existing", workspaceId: "there" },
    provider: "codex", model: null, effort: null, name: null, mode: "auto" }, ...change,
});

/** A real app key: what the computer finds in its list, and what signs. */
function app() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const deviceKey = (publicKey.export({ format: "jwk" }).x as string);
  const answer = (work: AgentHandover, change: Partial<AgentHandoverAnswer> = {}): AgentHandoverAnswer => {
    const said = { decision: "yes" as const, challenge: CHALLENGE, signedAt: NOW, ...change };
    return { ...said, deviceKey, signature: nodeSign(null, agentHandoverAnswerMessage(said, work), privateKey).toString("base64url"), ...change };
  };
  return { deviceKey, answer };
}

const report = (change: Partial<Extract<AgentHandoverReport, { kind: "handover" }>> = {}) => ({
  kind: "handover", handoverId: NUMBER, counter: 1, state: "asking", challenge: CHALLENGE, refusedAnswer: null, reason: null, chat: null, result: null, stop: null, ...change,
});
const fits = (value: unknown) => AgentHandoverReportSchema.safeParse(value).success;

describe("a person's answer to work handed over through the server", () => {
  it("signs exactly the decision, the computer's number, its time and the document's own bytes", () => {
    const work = handover(), bytes = agentHandoverAnswerMessage({ decision: "yes", challenge: CHALLENGE, signedAt: NOW }, work);
    const head = new TextEncoder().encode(`zeros.agent.handover.answer.v1\0yes\0${CHALLENGE}\0${NOW}\0`);
    expect(Buffer.from(bytes)).toEqual(Buffer.concat([head, agentHandoverMessage(work)]));
    // A fixed vector, so the server's mirror and every app build the same bytes.
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(createHash("sha256").update(Buffer.concat([
      Buffer.from(`zeros.agent.handover.answer.v1\0yes\0${CHALLENGE}\0${NOW}\0zeros.agent.handover.v1\0`), Buffer.from(canonicalRemoteJson(work)),
    ])).digest("hex"));
    for (const other of [{ decision: "no" as const }, { challenge: "C".repeat(43) }, { signedAt: NOW + 1 }])
      expect(Buffer.from(agentHandoverAnswerMessage({ decision: "yes", challenge: CHALLENGE, signedAt: NOW, ...other }, work))).not.toEqual(Buffer.from(bytes));
    expect(() => agentHandoverAnswerMessage({ decision: "yes", challenge: "short", signedAt: NOW }, work)).toThrow();
  });

  it("holds only for the document, computer, person, question and key it was signed for", () => {
    const person = app(), work = handover(), yes = person.answer(work);
    expect(agentHandoverAnswerSigned(yes, work)).toBe(true);
    expect(agentHandoverAnswerSigned(person.answer(work, { decision: "no" }), work)).toBe(true);
    const others = [
      handover({ text: "Run the benchmarks and push" }),
      handover({ to: { ...work.to, at: { at: "computer", computerId: OTHER } } as AgentHandover["to"] }),
      handover({ startedBy: { ...work.startedBy, accountId: OTHER } }),
      handover({ handoverId: OTHER }),
    ];
    for (const other of others) expect(agentHandoverAnswerSigned(yes, other)).toBe(false);
    for (const change of [{ decision: "no" as const }, { challenge: "C".repeat(43) }, { signedAt: NOW + 1 }, { deviceKey: app().deviceKey }])
      expect(agentHandoverAnswerSigned({ ...yes, ...change }, work)).toBe(false);
    expect(agentHandoverAnswerSigned({ ...yes, signature: "A".repeat(86) }, work)).toBe(false);
    expect(agentHandoverAnswerSigned({ ...yes, deviceKey: "short" }, work)).toBe(false);
    expect(agentHandoverAnswerSigned(yes, { ...work, urgent: true } as AgentHandover)).toBe(false);
  });

  it("allows two clocks five minutes apart, and no more, around the question's life", () => {
    const question = { askedAt: NOW, deadline: NOW + 30 * MINUTE };
    expect(L.skewMs).toBe(DEVICE_APPROVAL_LIMITS.skewMs);
    expect([NOW - 5 * MINUTE, NOW, question.deadline, question.deadline + 5 * MINUTE].map(at => agentHandoverAnswerInTime(at, question))).toEqual([true, true, true, true]);
    expect([NOW - 5 * MINUTE - 1, question.deadline + 5 * MINUTE + 1].map(at => agentHandoverAnswerInTime(at, question))).toEqual([false, false]);
  });

  it("refuses an answer with a field it doesn't know or one missing", () => {
    const yes = app().answer(handover());
    expect(AgentHandoverAnswerSchema.safeParse(yes).success).toBe(true);
    expect(AgentHandoverAnswerSchema.safeParse({ ...yes, decision: "always" }).success).toBe(false);
    expect(AgentHandoverAnswerSchema.safeParse({ ...yes, handoverId: NUMBER }).success).toBe(false);
    for (const name of Object.keys(yes)) expect(AgentHandoverAnswerSchema.safeParse({ ...yes, [name]: undefined }).success, name).toBe(false);
  });
});

describe("what a computer asks the server and gets", () => {
  const question = { version: 1, hostId: SERVER, profileId: OTHER, at: NOW, takes: true };

  it("says whether it takes work at all, in a strict question of one version", () => {
    expect(AgentHandoverRequestSchema.safeParse(question).success).toBe(true);
    expect(AgentHandoverRequestSchema.safeParse({ ...question, takes: false }).success).toBe(true);
    for (const change of [{ version: 2 }, { hostId: "A0000000-0000-4000-8000-000000000004" }, { urgent: true }, { takes: undefined }, { nonce: CHALLENGE }])
      expect(AgentHandoverRequestSchema.safeParse({ ...question, ...change }).success).toBe(false);
  });

  it("gets documents with the time left, answers with their document again, stops, questions by number and requests for names", () => {
    const work = handover(), items = [
      { kind: "handover", handover: work, leftMs: 30 * MINUTE }, { kind: "handover", handover: work, leftMs: 0 },
      { kind: "answer", handover: work, answer: app().answer(work) }, { kind: "stop", handoverId: NUMBER }, { kind: "state", handoverId: NUMBER },
      { kind: "repositories", requestId: REQUEST, accountId: PERSON },
    ];
    expect(AgentHandoverReplySchema.parse({ items }).items).toEqual(items);
    for (const wrong of [{ kind: "handover", handover: work, leftMs: 30 * MINUTE + 1 }, { kind: "handover", handover: work, leftMs: -1 }, { kind: "handover", handover: work },
      { kind: "answer", answer: app().answer(work) }, { kind: "stop", handoverId: NUMBER, chatId: "x" }, { kind: "start", handoverId: NUMBER },
      { kind: "handover", handover: { ...work, urgent: true }, leftMs: 1 }]) expect(AgentHandoverItemSchema.safeParse(wrong).success).toBe(false);
    expect(AgentHandoverReplySchema.safeParse({ items: Array.from({ length: L.items + 1 }, () => items[3]) }).success).toBe(false);
  });
});

describe("what a person's app asks the server and sends", () => {
  const reply = (value: object) => AgentHandoverQuestionsReplySchema.safeParse({ questions: [], elsewhere: [], ...value }).success;
  const question = { handover: handover(), challenge: CHALLENGE, leftMs: MINUTE, refused: null };

  it("asks with the keys of its own pairings, each named once", () => {
    const { deviceKey } = app(), asks = (value: unknown) => AgentHandoverQuestionsRequestSchema.safeParse(value).success;
    expect([asks({ deviceKeys: [] }), asks({ deviceKeys: [deviceKey, app().deviceKey] })]).toEqual([true, true]);
    expect([asks({}), asks({ deviceKeys: [deviceKey, deviceKey] }), asks({ deviceKeys: ["short"] }), asks({ deviceKeys: [deviceKey], all: true }),
      asks({ deviceKeys: Array.from({ length: L.deviceKeys + 1 }, () => app().deviceKey) })]).toEqual([false, false, false, false, false]);
  });

  it("reads each open question whole, and of a computer it isn't paired with only its name and the chat that waits", () => {
    const waits = { workspaceId: NUMBER, chatId: "chat", computer: "Build server" };
    expect([reply({}), reply({ questions: [question] }), reply({ elsewhere: [waits] })]).toEqual([true, true, true]);
    for (const wrong of [{ leftMs: 0 }, { leftMs: L.answerWithinMs + 1 }, { challenge: "short" }, { computer: "Build server" }]) expect(reply({ questions: [{ ...question, ...wrong }] })).toBe(false);
    for (const wrong of [{ workspaceId: "ws" }, { chatId: "" }, { text: "Run the benchmarks" }, { handoverId: NUMBER }, { computer: "Build\u202eserver" }])
      expect(reply({ elsewhere: [{ ...waits, ...wrong }] })).toBe(false);
  });

  it("says why the computer didn't take the last answer from one of the app's keys, or null", () => {
    expect([...AGENT_HANDOVER_ANSWER_REFUSALS, null].map(refused => reply({ questions: [{ ...question, refused }] }))).toEqual([true, true, true, true, true]);
    const { refused: _, ...unsaid } = question;
    expect([reply({ questions: [unsaid] }), reply({ questions: [{ ...question, refused: "later" }] })]).toEqual([false, false]);
  });

  it("sends its signed answer with the number of the work", () => {
    const answer = app().answer(handover()), sends = (value: unknown) => AgentHandoverAnswerRequestSchema.safeParse(value).success;
    expect(sends({ handoverId: NUMBER, answer })).toBe(true);
    expect([sends({ answer }), sends({ handoverId: NUMBER, answer: { ...answer, signature: "" } }), sends({ handoverId: NUMBER, answer, handover: handover() })]).toEqual([false, false, false]);
  });
});

describe("what a computer reports", () => {
  it("numbers each report, and says where the work stands at every step", () => {
    const chat = { workspaceId: "there", chatId: NUMBER };
    const steps = [
      report(), report({ counter: 2, state: "queued", challenge: null, chat }), report({ counter: 3, state: "running", challenge: null, chat }),
      report({ counter: 4, state: "needs_answer", challenge: null, chat }), report({ counter: 5, state: "running", challenge: null, chat }),
      report({ counter: 6, state: "done", challenge: null, chat, result: { text: "All green", cut: false } }),
    ];
    for (const step of steps) expect(AgentHandoverReportSchema.parse(step)).toEqual(step);
    for (const end of [report({ state: "refused", challenge: null, reason: "busy" }), report({ state: "denied", challenge: null }), report({ state: "no-answer", challenge: null }),
      report({ state: "dropped", challenge: null }), report({ state: "dropped", challenge: null, chat }), report({ state: "stopped", challenge: null, stop: "ended" }),
      report({ state: "stopped", challenge: null, chat, stop: "ended" }), report({ state: "stopped", challenge: null, chat }),
      report({ state: "running", challenge: null, chat, stop: "person-since" }), report({ state: "failed", challenge: null, chat, result: { text: "Half", cut: false } }),
      ...(["no-access", "unanswered"] as const).map(reason => report({ state: "failed", challenge: null, chat, reason, result: { text: "Half", cut: false } })), report({ state: "refused", challenge: null, reason: "no-access" })])
      expect(fits(end), JSON.stringify(end)).toBe(true);
    expect(fits(report({ refusedAnswer: { signature: SIGNATURE, reason: "app" } }))).toBe(true);
    expect(fits({ kind: "unknown", handoverId: NUMBER })).toBe(true);
  });

  it("refuses a report that contradicts itself", () => {
    const chat = { workspaceId: "there", chatId: NUMBER };
    for (const wrong of [
      report({ challenge: null }), report({ state: "running", chat }), report({ state: "queued", challenge: null }), report({ reason: "busy" }),
      report({ state: "refused", challenge: null }), report({ state: "denied", challenge: null, chat }), report({ state: "running", challenge: null, chat, refusedAnswer: { signature: SIGNATURE, reason: "app" } }),
      report({ state: "running", challenge: null, chat, result: { text: "x", cut: false } }), report({ state: "running", challenge: null, chat, stop: "ended" }),
      report({ state: "stopped", challenge: null, stop: "person-since", chat }), report({ state: "dropped", challenge: null, stop: "person-since" }),
      report({ counter: 0 }), report({ state: "waiting" as never, challenge: null }), { ...report(), urgent: true }, report({ chat: { ...chat, computerId: SERVER } } as never),
      report({ state: "refused", challenge: null, reason: "made-up" } as never), report({ state: "refused", challenge: null, reason: "unanswered" }),
      report({ state: "failed", challenge: null, chat, reason: "busy" }), report({ state: "running", challenge: null, chat, reason: "no-access" }), report({ state: "stopped", challenge: null, chat, reason: "no-access" }),
    ]) expect(fits(wrong), JSON.stringify(wrong)).toBe(false);
  });

  it("names only repositories, once each, at most 200, and none while the person turned it off", () => {
    const names = (rows: { repositoryId: string; name: string }[], disabled = false) =>
      fits({ kind: "repositories", requestId: REQUEST, accountId: PERSON, disabled, repositories: rows.map(row => ({ ...row, newWorkspaces: true })), agents: [] });
    expect(names([{ repositoryId: "repository", name: "website" }])).toBe(true);
    expect(names([], true)).toBe(true);
    expect(names([{ repositoryId: "repository", name: "website" }], true)).toBe(false);
    expect(names([{ repositoryId: "a", name: "one" }, { repositoryId: "a", name: "two" }])).toBe(false);
    expect(names([{ repositoryId: "has space", name: "one" }])).toBe(false);
    expect(names([{ repositoryId: "a", name: "line\nbreak" }])).toBe(false);
    expect(names(Array.from({ length: 200 }, (_, n) => ({ repositoryId: `r${n}`, name: `R ${n}` })))).toBe(true);
    expect(names(Array.from({ length: 201 }, (_, n) => ({ repositoryId: `r${n}`, name: `R ${n}` })))).toBe(false);
  });

  it("leaves out a repository it can't name, and never the others", () => {
    const good = { repositoryId: "web", name: "website", newWorkspaces: false };
    const kept = agentHandoverRepositories([good, { ...good, repositoryId: "has space" }, { ...good, repositoryId: "docs", name: "line\nbreak" }, { ...good, repositoryId: "x".repeat(257) },
      { ...good, repositoryId: "app", name: "n".repeat(201) }, { ...good, name: "again" }, { ...good, repositoryId: "api", newWorkspaces: true, path: "/home/me/api" } as never]);
    expect(kept).toEqual([good, { ...good, repositoryId: "api", newWorkspaces: true }]);
    expect(fits({ kind: "repositories", requestId: REQUEST, accountId: PERSON, disabled: false, repositories: kept, agents: [] })).toBe(true);
    const many = agentHandoverRepositories(Array.from({ length: 250 }, (_, n) => ({ ...good, repositoryId: `r${n}`, name: `R ${n}` })));
    expect([many.length, many.at(-1)]).toEqual([200, { ...good, repositoryId: "r199", name: "R 199" }]);
  });

  it("names the kinds of agent that can start there, and nothing else about them", () => {
    const names = (agents: unknown, change = {}) => fits({ kind: "repositories", requestId: REQUEST, accountId: PERSON, disabled: false, repositories: [], agents, ...change });
    expect([names([]), names(["codex", "claude"])]).toEqual([true, true]);
    for (const wrong of [undefined, ["codex", "codex"], ["made-up"], [{ provider: "codex", model: "x" }]]) expect(names(wrong)).toBe(false);
    expect(names(["codex"], { disabled: true })).toBe(false);
    for (const newWorkspaces of [undefined, "yes"]) expect(names([], { repositories: [{ repositoryId: "a", name: "one", newWorkspaces }] })).toBe(false);
  });

  it("cuts a result at 64 KiB where a character begins, says so, and fits in the largest body", () => {
    expect(agentHandoverResult("a".repeat(L.resultBytes))).toEqual({ text: "a".repeat(L.resultBytes), cut: false });
    expect(agentHandoverResult("a".repeat(L.resultBytes + 1))).toEqual({ text: "a".repeat(L.resultBytes), cut: true });
    const wide = agentHandoverResult("€".repeat(Math.ceil(L.resultBytes / 3)));
    expect([Buffer.byteLength(wide.text), wide.cut, wide.text.endsWith("€")]).toEqual([L.resultBytes - 1, true, true]);
    const astral = agentHandoverResult("😀".repeat(L.resultBytes / 4 + 1));
    expect([Buffer.byteLength(astral.text), astral.cut]).toEqual([L.resultBytes, true]);
    const chat = { workspaceId: "there", chatId: NUMBER };
    expect(fits(report({ state: "done", challenge: null, chat, result: { text: "a".repeat(L.resultBytes + 1), cut: true } }))).toBe(false);
    expect(fits(report({ state: "done", challenge: null, chat, result: { text: "€".repeat(L.resultBytes / 3 + 1), cut: false } }))).toBe(false);
    // The worst case for the server's body limit: every byte escaped in the payload, and the payload escaped again around it.
    const worst = agentHandoverResult("\u0001".repeat(L.resultBytes * 2));
    const statement = AgentHandoverReportRequestSchema.parse({ version: 1, hostId: SERVER, profileId: OTHER, at: NOW, report: report({ state: "done", challenge: null, chat, result: worst }) });
    const body = JSON.stringify({ payload: canonicalRemoteJson(statement), keyId: "k".repeat(16), signature: SIGNATURE });
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(L.reportBodyBytes);
  });

  it("ends in one of the end states, which the server and computer share", () => {
    expect(AGENT_HANDOVER_ENDS.every(end => AGENT_HANDOVER_STATES.includes(end))).toBe(true);
    expect(AGENT_HANDOVER_STATES.filter(state => !(AGENT_HANDOVER_ENDS as readonly string[]).includes(state))).toEqual(["waiting", "asking", "queued", "running", "needs_answer"]);
    expect(Object.values(AGENT_HANDOVER_SERVER_CONTEXTS)).toEqual(["zeros.agent.handover.v1/request", "zeros.agent.handover.v1/report", "zeros.agent.handover.answer.v1"]);
  });
});
