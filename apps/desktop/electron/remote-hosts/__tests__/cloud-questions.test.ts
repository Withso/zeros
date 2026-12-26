import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentHandover } from "@zeros/protocol/agent-handover";
import {
  AGENT_HANDOVER_SERVER_PATHS as PATHS, AgentGoOnAnswerSchema, AgentHandoverAnswerRequestSchema, AgentHandoverQuestionsRequestSchema, agentHandoverAnswerSigned, type AgentGoOn, type AgentGoOnAnswer, type AgentHandoverAnswer,
  type AgentHandoverQuestion,
} from "@zeros/protocol/agent-handover-server";
import type { HandoutElsewhere, HandoutGoOn } from "../../../shared/agent-handout";
import { CloudQuestions } from "../cloud-questions";
import type { MachineRequest } from "../device-registration";
import { RemoteHostsService, type RemoteHostsCaller, type RemoteHostsEvent, type RemoteHostsIdentity } from "../service";
import { SSH, SSH_PIN, testController, type TestController } from "./controller-fixtures";

const MINUTE = 60_000, ME = randomUUID(), CLOUD = randomUUID();
const CALLER: RemoteHostsCaller = { contents: 1, document: 1, appWindow: true };
const PAUSED = { status: 503, code: "remote-access-paused", data: null }, NOT_OPEN = { status: 404, code: "not_found", data: null }, TAKEN = { status: 204, data: null };
type Reply = Awaited<ReturnType<MachineRequest>>;
type Cards = Extract<RemoteHostsEvent, { kind: "handouts" }>;
type Sent = { handoverId: string; answer: AgentHandoverAnswer };
/** `take`: as the real one, which no longer lists a question that has an answer. */
type Server = { questions: AgentHandoverQuestion[]; elsewhere: HandoutElsewhere[]; goOn: AgentGoOn[]; said: AgentGoOnAnswer[]; asked: string[][]; sent: Sent[]; list(): Promise<Reply>; take(input: Sent): Promise<Reply>; goes(input: AgentGoOnAnswer): Promise<Reply> };
const cleanups: (() => void)[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); });
afterEach(() => { for (const clean of cleanups.splice(0)) clean(); vi.useRealTimers(); });
const settled = async () => { for (let n = 0; n < 60; n++) await new Promise(resolve => setImmediate(resolve)); };

/** Pairs without a computer: this device's key for it is a real one. */
async function pairs(c: TestController, label: string): Promise<{ hostId: string; key: string }> {
  const hostId = randomUUID(), pairingAlias = `zeros-${randomUUID()}`, { publicKey: key } = await c.keys.create(pairingAlias);
  c.store.add({ hostId, profileId: randomUUID(), hostKey: randomBytes(32).toString("base64url"), controllerKey: key, controllerId: randomUUID(), pairedAt: 1, lastSeen: 1, pairingAlias, label,
    grant: { repositories: { web: ["read", "run-agent"] }, grantEpoch: 1 }, carrier: "ssh", carriers: { ssh: { ...SSH, sshPin: SSH_PIN } } });
  return { hostId, key };
}

/** The app's own service, controller and keys against a server that says what the test wants. */
async function world({ computers = ["tower"], registrations }: { computers?: string[]; registrations?: ConstructorParameters<typeof RemoteHostsService>[0]["registrations"] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "zcq-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let identity: RemoteHostsIdentity | null = { account: ME, session: randomUUID() };
  const c = await testController((() => { throw new Error("no line"); }) as never, { dir, account: ME }), there: Record<string, { hostId: string; key: string }> = {};
  for (const name of computers) there[name] = await pairs(c, name);
  const server: Server = {
    questions: [], elsewhere: [], goOn: [], said: [], asked: [], sent: [],
    list: async () => ({ status: 200, data: { questions: server.questions, ...(server.goOn.length && { goOn: server.goOn }), elsewhere: server.elsewhere } }),
    goes: async ({ chatId }) => { server.goOn = server.goOn.filter(row => row.chatId !== chatId); return TAKEN; },
    take: async ({ handoverId }) => { server.questions = server.questions.filter(row => row.handover.handoverId !== handoverId); return TAKEN; },
  };
  const request: MachineRequest = async (method, at, body) => {
    expect(method).toBe("POST");
    if (at === `${PATHS.questions}?results=2`) { server.asked.push(AgentHandoverQuestionsRequestSchema.parse(body).deviceKeys); return server.list(); }
    if (at === PATHS.goOn) { const said = AgentGoOnAnswerSchema.parse(body); server.said.push(said); return server.goes(said); }
    const input = AgentHandoverAnswerRequestSchema.parse(body);
    expect(at).toBe(PATHS.answer); server.sent.push(input);
    return server.take(input);
  };
  const events: RemoteHostsEvent[] = [];
  const always = vi.fn<ConstructorParameters<typeof CloudQuestions>[0]["always"]>(async () => null);
  const questions = new CloudQuestions({ seat: () => service.cloudSeat(), request, sign: (...input) => service.signHandover(...input), changed: () => service.tellHandouts(), always });
  const service: RemoteHostsService = new RemoteHostsService({ controller: account => account === ME ? c.controller : null, identity: () => identity, authorizer: { entitled: () => true }, emit: (_owner, event) => events.push(event),
    cloudQuestions: questions, ...(registrations && { registrations }) });
  cleanups.push(() => { service.contentsEnded(CALLER.contents); });
  const open = () => expect(service.setEnabled(CALLER, true)).toEqual({ enabled: true });
  open();
  const shown = () => events.filter((event): event is Cards => event.kind === "handouts").at(-1) ?? { cards: [], elsewhere: [], goOn: [] };
  return {
    c, server, service, questions, events, there, open, shown, always, cards: () => shown().cards,
    async hears(opened = false) { questions.heard(opened); await settled(); },
    async press(askId: string, yes = true, always = false) { const reply = await service.pressHandout(CALLER, askId, yes, always); return reply.ok ? reply.result : reply.reason; },
    signOut() { service.signingOut(); identity = null; service.accountChanged(); }, become(next: RemoteHostsIdentity) { identity = next; service.accountChanged(); },
    session: () => identity!,
  };
}
const document = (computerId: string, change: Partial<AgentHandover> = {}): AgentHandover => {
  const chat = { at: "cloud" as const, workspaceId: CLOUD, chatId: "chat" };
  return { version: 1, handoverId: randomUUID(), sentBy: "agent", startedBy: { accountId: ME, name: "Priya", chat }, from: { chat, title: "Fix the build", depth: 0, mode: "ask" }, handOns: 1, personAt: 1,
    to: { kind: "new-chat", at: { at: "computer", computerId }, projectId: "web", workspace: { kind: "new", name: null, baseBranch: null }, provider: "claude", model: null, effort: null, name: null, mode: "ask" }, text: "Run the benchmarks", ...change };
};
const question = (handover: AgentHandover, change: Partial<AgentHandoverQuestion> = {}): AgentHandoverQuestion => ({ handover, challenge: randomBytes(32).toString("base64url"), leftMs: 30 * MINUTE, refused: null, ...change });
const deferred = <T,>() => { let done!: (value: T) => void; const promise = new Promise<T>(resolve => { done = resolve; }); return { promise, done }; };

describe("what a person's computers ask them through Zeros", () => {
  it("shows the document that is signed under this app's own names, and signs exactly that with that computer's pairing", async () => {
    const w = await world({ computers: ["laptop", "tower"] }), asked = question(document(w.there.tower!.hostId));
    w.server.questions = [asked];
    await w.hears();
    expect(w.server.asked).toEqual([[w.there.laptop!.key, w.there.tower!.key]]);
    const [card] = w.cards(), { handover: { from: { chat: _, ...from }, to, text } } = asked;
    expect(card).toEqual({ askId: expect.any(String), hostId: null, draft: { from: { ...from, workspaceId: CLOUD, chatId: "chat" }, to, text }, computer: "tower", repository: "web", until: Date.now() + 30 * MINUTE });
    expect(card!.askId).not.toBe(asked.handover.handoverId);
    expect(await w.press(card!.askId)).toBe("taken");
    const [{ handoverId, answer }] = w.server.sent as [Sent];
    expect([handoverId, answer.decision, answer.challenge, answer.deviceKey]).toEqual([asked.handover.handoverId, "yes", asked.challenge, w.there.tower!.key]);
    expect(agentHandoverAnswerSigned(answer, asked.handover)).toBe(true);
    expect(agentHandoverAnswerSigned(answer, { ...asked.handover, text: "Delete everything" })).toBe(false);
    expect(w.cards()).toEqual([]);
  });

  it("says on the card that the chat in Cloud goes on by itself, where Zeros says so", async () => {
    const w = await world({ computers: ["tower"] }), of = () => document(w.there.tower!.hostId);
    w.server.questions = [question(of(), { comesBack: true }), question(of())];
    await w.hears();
    expect(w.cards().map(({ goesOn }) => goesOn)).toEqual(["cloud", undefined]);
  });

  describe("whether a chat in Cloud may go on without them", () => {
    const waits = (chatId = "chat", since = "2026-12-25 08:00:00.123+00"): AgentGoOn => ({ workspaceId: CLOUD, chatId, times: 50, since });
    const asks = (w: Awaited<ReturnType<typeof world>>) => w.shown().goOn;

    it("shows it, also without a paired computer, and brings back the person's word for exactly that question", async () => {
      const w = await world({ computers: [] });
      w.server.goOn = [waits(), waits("other")];
      await w.hears();
      expect(asks(w)).toEqual(["chat", "other"].map(chatId => ({ askId: expect.any(String), workspaceId: CLOUD, chatId, times: 50 })));
      const [first, second] = asks(w).map(({ askId }) => askId);
      expect(await w.press(first!, false)).toBe("taken");
      expect(w.server.said).toEqual([{ workspaceId: CLOUD, chatId: "chat", since: waits().since, yes: false }]);
      expect(asks(w).map(({ askId }) => askId)).toEqual([second]);
      expect(await w.press(first!)).toBe("over");
      // The same question stays the same card, and a later one of that chat is another.
      await w.hears();
      expect(asks(w).map(({ askId }) => askId)).toEqual([second]);
      w.server.goOn = [waits("other", "2026-12-25 09:00:00+00")];
      await w.hears();
      expect(asks(w).map(({ askId }) => askId)).not.toContain(second);
      expect(w.server.sent).toEqual([]);
    });

    it("doesn't show again what a read lists that began before the answer arrived", async () => {
      const w = await world(), slow = deferred<Reply>();
      w.server.goOn = [waits()];
      await w.hears();
      const [{ askId }] = asks(w) as [HandoutGoOn];
      w.server.list = () => slow.promise;
      await w.hears();
      expect(await w.press(askId)).toBe("taken");
      slow.done({ status: 200, data: { questions: [], goOn: [waits()], elsewhere: [] } });
      await settled();
      expect(asks(w)).toEqual([]);
    });

    it.each<[string, Reply | null, string, number]>([["is over", NOT_OPEN, "over", 0], ["can't be brought now", { status: 500, data: null }, "again", 1], ["got no reply", null, "again", 1], ["met a pause", PAUSED, "paused", 0]])(
      "says so when it %s", async (_, reply, said, left) => {
        const w = await world();
        w.server.goOn = [waits()];
        await w.hears();
        w.server.goes = async () => { if (!reply) throw new Error("no line"); return reply; };
        if (reply === PAUSED) w.server.list = async () => PAUSED;
        expect(await w.press(asks(w)[0]!.askId)).toBe(said);
        await settled();
        expect(asks(w)).toHaveLength(left);
      });

    it("goes with the sign-in", async () => {
      const w = await world();
      w.server.goOn = [waits()];
      await w.hears();
      const [{ askId }] = asks(w) as [HandoutGoOn];
      w.signOut();
      await settled();
      expect([w.questions.goesOn(), await w.questions.press(askId, true), w.server.said]).toEqual([[], "over", []]);
    });
  });

  it("asks nothing before Zeros says that something waits, and then also without a paired computer", async () => {
    const w = await world({ computers: [] });
    await w.hears(true);
    expect(w.server.asked).toEqual([]);
    w.server.elsewhere = [{ workspaceId: CLOUD, chatId: "chat", computer: "tower" }];
    await w.hears();
    expect([w.server.asked, w.shown()]).toEqual([[[]], expect.objectContaining({ cards: [], elsewhere: w.server.elsewhere })]);
    // Another device answered while this one had no stream.
    w.server.elsewhere = [];
    await w.hears(true);
    expect(w.shown()).toMatchObject({ cards: [], elsewhere: [] });
  });

  it.each<[string, (w: Awaited<ReturnType<typeof world>>) => AgentHandover]>([
    ["for another person", w => document(w.there.tower!.hostId, { startedBy: { accountId: randomUUID(), name: null, chat: { at: "cloud", workspaceId: CLOUD, chatId: "chat" } } })],
    ["for a computer that this app isn't paired with", () => document(randomUUID())],
    ["from a chat on a computer", w => document(w.there.tower!.hostId, { from: { chat: { at: "computer", computerId: randomUUID(), workspaceId: randomUUID(), chatId: "chat" }, title: null, depth: 0, mode: "ask" } })],
  ])("shows no question %s", async (_, made) => {
    const w = await world(), good = document(w.there.tower!.hostId);
    w.server.questions = [question(made(w)), question(good)];
    await w.hears();
    expect(w.cards().map(({ draft }) => draft)).toMatchObject([{ text: good.text }]);
  });

  it.each<[string, (asked: AgentHandoverQuestion, other: string) => AgentHandoverQuestion]>([
    ["another text", asked => ({ ...asked, handover: { ...asked.handover, text: "Delete everything" } })],
    ["another computer", (asked, other) => ({ ...asked, handover: document(other, { handoverId: asked.handover.handoverId }) })],
    ["another challenge, as after a restart there", asked => ({ ...asked, challenge: randomBytes(32).toString("base64url") })],
  ])("makes %s under the same number a new card, for which no press on the old one counts", async (_, change) => {
    const w = await world({ computers: ["tower", "laptop"] }), asked = question(document(w.there.tower!.hostId));
    w.server.questions = [asked];
    await w.hears();
    const [old] = w.cards(), key = deferred<void>(), load = w.c.keys.load.bind(w.c.keys);
    // The first press is on its way when the question changes: it waits for the key.
    vi.spyOn(w.c.keys, "load").mockImplementationOnce(async alias => { await key.promise; return load(alias); });
    const pressed = w.press(old!.askId), before = w.c.keys.signatures;
    const next = change(asked, w.there.laptop!.hostId);
    w.server.questions = [next];
    await w.hears();
    key.done();
    expect([await pressed, await w.press(old!.askId), w.server.sent, w.c.keys.signatures]).toEqual(["over", "over", [], before]);
    const [card] = w.cards();
    expect([w.cards().length, card!.askId === old!.askId, card!.refused]).toEqual([1, false, undefined]);
    expect(await w.press(card!.askId, false)).toBe("taken");
    const [{ answer }] = w.server.sent as [Sent];
    expect([answer.challenge, answer.deviceKey, agentHandoverAnswerSigned(answer, next.handover)]).toEqual([next.challenge, w.there[card!.computer]!.key, true]);
  });

  it("keeps the same card as often as it is listed, and sends one answer for two presses", async () => {
    const w = await world();
    w.server.questions = [question(document(w.there.tower!.hostId))];
    await w.hears(); const [card] = w.cards(), told = w.events.length;
    await w.hears(); await w.hears(true);
    expect([w.events.length, w.server.asked.length]).toEqual([told, 3]);
    expect(await Promise.all([w.press(card!.askId), w.press(card!.askId, false)])).toEqual(["taken", "taken"]);
    expect(w.server.sent.map(({ answer }) => answer.decision)).toEqual(["yes"]);
  });

  it("doesn't bring a question back that a read from before the answer still lists", async () => {
    const w = await world(), asked = question(document(w.there.tower!.hostId)), late = deferred<Reply>();
    w.server.questions = [asked];
    await w.hears(); const [card] = w.cards(), list = w.server.list;
    w.server.list = () => late.promise;
    await w.hears();
    expect(await w.press(card!.askId)).toBe("taken");
    w.server.list = list;
    late.done({ status: 200, data: { questions: [asked], elsewhere: [] } });
    await settled();
    expect(w.cards()).toEqual([]);
  });

  it.each(["app", "document", "time", "signature"] as const)("asks again with a new number when that computer didn't take the answer: %s", async reason => {
    const w = await world(), asked = question(document(w.there.tower!.hostId));
    w.server.questions = [asked];
    await w.hears(); const [card] = w.cards();
    await w.press(card!.askId);
    await vi.advanceTimersByTimeAsync(1_000);
    w.server.questions = [{ ...asked, refused: reason }];
    await w.hears();
    const [again] = w.cards();
    expect(again).toEqual({ ...card, askId: expect.any(String), until: card!.until + 1_000, refused: reason });
    expect(again!.askId).not.toBe(card!.askId);
    expect([await w.press(card!.askId), await w.press(again!.askId)]).toEqual(["over", "taken"]);
    // The old signature would be refused at once.
    expect(new Set(w.server.sent.map(({ answer }) => answer.signature)).size).toBe(w.server.sent.length);
    expect(w.server.sent).toHaveLength(2);
  });

  it.each([["machine_clock_wrong", 409, "time"], ["approver_proof_invalid", 403, "app"]] as const)("says so when Zeros itself refuses the answer with %s", async (code, status, refused) => {
    const w = await world();
    w.server.questions = [question(document(w.there.tower!.hostId))];
    await w.hears(); const [card] = w.cards(), take = w.server.take;
    w.server.take = async () => ({ status, code, data: null });
    expect(await w.press(card!.askId)).toBe("taken");
    const [again] = w.cards();
    expect([again!.refused, again!.askId === card!.askId]).toEqual([refused, false]);
    await w.hears();
    expect(w.cards()).toEqual([again]);
    w.server.take = take;
    expect(await w.press(again!.askId)).toBe("taken");
  });

  it("sends the same signed answer again when the reply got lost, and gives the card back only after the third time", async () => {
    const w = await world(), asked = question(document(w.there.tower!.hostId));
    w.server.questions = [asked];
    await w.hears(); const [card] = w.cards(), take = w.server.take;
    w.server.take = async () => { throw new TypeError("fetch failed"); };
    const press = async (yes = true) => { const pressed = w.press(card!.askId, yes); for (let n = 0; n < 4; n++) { await settled(); await vi.advanceTimersByTimeAsync(3_000); } return pressed; };
    expect(await press()).toBe("again");
    expect([w.server.sent.length, new Set(w.server.sent.map(({ answer }) => answer.signature)).size, w.cards()]).toEqual([3, 1, [card]]);
    w.server.take = take;
    expect(await press()).toBe("taken");
    expect(new Set(w.server.sent.map(({ answer }) => answer.signature)).size).toBe(1);
  });

  it("says nothing about an answer that had arrived although its reply was lost, and says so when somebody else was first", async () => {
    const w = await world();
    w.server.questions = [question(document(w.there.tower!.hostId))];
    await w.hears();
    const answers: (Reply | null)[] = [null, NOT_OPEN];
    w.server.take = async () => { const reply = answers.shift()!; if (!reply) throw new TypeError("fetch failed"); return reply; };
    const pressed = w.press(w.cards()[0]!.askId);
    await settled(); await vi.advanceTimersByTimeAsync(1_000);
    expect([await pressed, w.cards()]).toEqual(["taken", []]);
    w.server.questions = [question(document(w.there.tower!.hostId))];
    await w.hears();
    w.server.take = async () => ({ status: 409, code: "handover_answered", data: null });
    expect([await w.press(w.cards()[0]!.askId), w.cards()]).toEqual(["over", []]);
  });

  it.each<[string, (w: Awaited<ReturnType<typeof world>>) => void]>([
    ["the person signs out", w => w.signOut()],
    ["another account signs in", w => w.become({ account: randomUUID(), session: randomUUID() })],
    ["the window is gone", w => w.service.contentsEnded(CALLER.contents)],
  ])("keeps nothing and sends nothing more once %s", async (_, end) => {
    const w = await world(), asked = question(document(w.there.tower!.hostId)), late = deferred<Reply>();
    w.server.questions = [asked];
    await w.hears(); const [card] = w.cards(), list = w.server.list;
    w.server.take = async () => { throw new TypeError("fetch failed"); };
    const pressed = w.press(card!.askId); await settled();
    w.server.list = () => late.promise;
    await w.hears();
    end(w);
    expect(w.questions.cards()).toEqual([]);
    late.done({ status: 200, data: { questions: [asked], elsewhere: [] } });
    w.server.list = list;
    await vi.advanceTimersByTimeAsync(10_000); await settled();
    expect([await pressed, w.server.sent.length, w.questions.cards(), w.questions.has(card!.askId)]).toEqual(["over", 1, [], false]);
  });

  it("shows it again, under a new number, in the window that opens next", async () => {
    const w = await world();
    w.server.questions = [question(document(w.there.tower!.hostId))];
    w.service.contentsEnded(CALLER.contents);
    await w.hears();
    expect(w.server.asked).toEqual([]);
    w.open(); await settled();
    const [first] = w.cards();
    expect(w.server.asked).toHaveLength(1);
    w.service.contentsEnded(CALLER.contents); w.open(); await settled();
    expect([w.cards().length, w.cards()[0]!.askId === first!.askId]).toEqual([1, false]);
  });

  it("ends by the time of day, also when the device slept past it", async () => {
    const w = await world();
    w.server.questions = [question(document(w.there.tower!.hostId), { leftMs: MINUTE })];
    await w.hears(); const [card] = w.cards();
    vi.setSystemTime(Date.now() + MINUTE);
    expect([await w.press(card!.askId), w.server.sent, w.cards()]).toEqual(["over", [], []]);
    await w.hears(); expect(w.cards()).toHaveLength(1);
    w.server.questions = [];
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(w.cards()).toEqual([]);
  });

  it("takes the cards away in a pause, asks every five minutes for half an hour, and shows them afterwards", async () => {
    const w = await world(), asked = question(document(w.there.tower!.hostId));
    w.server.questions = [asked];
    await w.hears(); const list = w.server.list, take = w.server.take;
    w.server.list = w.server.take = async () => PAUSED;
    expect([await w.press(w.cards()[0]!.askId), w.cards()]).toEqual(["paused", []]);
    await settled(); const before = w.server.asked.length;
    for (let n = 0; n < 40; n++) { await vi.advanceTimersByTimeAsync(MINUTE); await settled(); }
    expect(w.server.asked.length - before).toBe(6);
    // Zeros' stream wakes a wait.
    await w.hears(); w.server.list = list; w.server.take = take;
    await vi.advanceTimersByTimeAsync(4 * MINUTE); await settled(); expect(w.cards()).toEqual([]);
    await vi.advanceTimersByTimeAsync(MINUTE); await settled(); expect(w.cards()).toHaveLength(1);
    expect(await w.press(w.cards()[0]!.askId)).toBe("taken");
  });

  it("asks at once when a computer is back after a pause, and not for one that comes at any other time", async () => {
    const w = await world(), back = async () => { w.questions.computerBack(); await settled(); };
    w.server.questions = [question(document(w.there.tower!.hostId))];
    await w.hears(); const { list } = w.server, asked = () => w.server.asked.length; const before = asked();
    await back(); expect(asked()).toBe(before);
    w.server.list = async () => PAUSED; await w.hears();
    expect([w.cards(), asked()]).toEqual([[], before + 1]);
    // One that comes back while the pause still holds, as over the local network, changes nothing.
    await back(); expect([w.cards(), asked()]).toEqual([[], before + 2]);
    w.server.list = list; await vi.advanceTimersByTimeAsync(MINUTE); await back();
    expect([w.cards().length, asked()]).toEqual([1, before + 3]);
    await back(); expect(asked()).toBe(before + 3);
    // Also when the half hour of reads is over.
    w.server.list = async () => PAUSED; await w.hears();
    for (let n = 0; n < 40; n++) { await vi.advanceTimersByTimeAsync(MINUTE); await settled(); }
    w.server.list = list; w.server.questions = [question(document(w.there.tower!.hostId))]; await back();
    expect(w.cards()).toHaveLength(1);
  });

  it.each([["an older server, or one with the switch off", 404], ["a person without the role", 403]])("shows nothing and doesn't ask on with %s", async (_, status) => {
    const w = await world();
    w.server.questions = [question(document(w.there.tower!.hostId))];
    await w.hears(); expect(w.cards()).toHaveLength(1);
    w.server.list = async () => ({ status, code: "not_found", data: null });
    await w.hears(); const before = w.server.asked.length;
    await vi.advanceTimersByTimeAsync(10 * MINUTE); await settled();
    expect([w.cards(), w.server.asked.length - before]).toEqual([[], 0]);
  });

  it("asks four times more when Zeros can't be reached, and keeps what it shows", async () => {
    const w = await world();
    w.server.questions = [question(document(w.there.tower!.hostId))];
    await w.hears(); const shown = w.cards();
    w.server.list = async () => { throw new TypeError("fetch failed"); };
    await w.hears(); const before = w.server.asked.length;
    for (let n = 0; n < 60; n++) { await vi.advanceTimersByTimeAsync(1_000); await settled(); }
    expect([w.cards(), w.server.asked.length - before]).toEqual([shown, 4]);
  });

  it("asks with the key of a computer that was paired meanwhile, and lets go of one that was forgotten", async () => {
    const w = await world(), asked = question(document(w.there.tower!.hostId));
    w.server.questions = [asked];
    await w.hears(); const [card] = w.cards();
    const { key } = await pairs(w.c, "laptop");
    w.questions.seated(); await settled();
    expect(w.server.asked.at(-1)).toEqual([w.there.tower!.key, key]);
    w.c.store.forget(w.there.tower!.hostId);
    expect([await w.press(card!.askId), w.server.sent]).toEqual(["over", []]);
  });

  it("shows what a computer already asks once Zeros has listed this device for it, which comes after the pairing", async () => {
    // Zeros names a question only to a device that it lists for that computer; for any other it waits elsewhere.
    const known = new Set<string>(), start = vi.fn(async ({ controllerKey }: { controllerKey: string }) => { await settled(); known.add(controllerKey); return "listed" as const; });
    const w = await world({ computers: [], registrations: { start, forget: () => {}, stop: () => {}, organizationOf: async () => undefined } });
    w.server.list = async () => ({ status: 200, data: w.server.asked.at(-1)!.some(key => known.has(key)) ? { questions: w.server.questions, elsewhere: [] }
      : { questions: [], elsewhere: [{ workspaceId: CLOUD, chatId: "chat", computer: "tower" }] } });
    await w.hears();
    expect([w.cards(), w.shown().elsewhere.length]).toEqual([[], 1]);
    const { hostId } = await pairs(w.c, "tower");
    w.server.questions = [question(document(hostId))];
    // As at the end of a pairing: the window hears of the computer first, then Zeros hears of this device.
    w.questions.seated(); await settled();
    await w.service["registerDevice"](hostId); await settled();
    expect(start).toHaveBeenCalledOnce();
    expect([w.cards().map(({ computer }) => computer), w.shown().elsewhere]).toEqual([["tower"], []]);
  });

  it("offers to allow the project for good under the name that its computer gives it, and keeps that before the yes", async () => {
    const w = await world(), asked = question(document(w.there.tower!.hostId)), order: string[] = [];
    w.always.mockImplementation(async handover => ({ name: "Acme web", save: async () => { expect(handover).toEqual(asked.handover); order.push("kept"); } }));
    const take = w.server.take.bind(w.server);
    w.server.take = async input => { order.push(input.answer.decision); return take(input); };
    for (const [pressed, did] of [[[true, true], ["kept", "yes"]], [[true, false], ["yes"]], [[false, true], ["no"]]] as const) {
      w.server.questions = [asked]; w.questions["answered"].clear(); order.length = 0;
      await w.hears();
      expect(w.cards()).toMatchObject([{ always: "Acme web" }]);
      expect([await w.press(w.cards()[0]!.askId, ...pressed), order]).toEqual(["taken", did]);
    }
  });

  it("keeps nothing that the button didn't name, and answers all the same", async () => {
    const w = await world(), save = vi.fn(async () => {});
    for (const later of [{ name: "Everything", save }, null, new Error("away")]) {
      w.server.questions = [question(document(w.there.tower!.hostId))];
      w.always.mockResolvedValueOnce({ name: "Acme web", save });
      await w.hears();
      w.always.mockImplementationOnce(async () => { if (later instanceof Error) throw later; return later; });
      expect(await w.press(w.cards()[0]!.askId, true, true)).toBe("taken");
    }
    expect([save.mock.calls, w.server.sent.length]).toEqual([[], 3]);
    // Not offered, so whatever the window sends.
    w.server.questions = [question(document(w.there.tower!.hostId))];
    await w.hears();
    w.always.mockResolvedValue({ name: "Acme web", save });
    expect([await w.press(w.cards()[0]!.askId, true, true), save.mock.calls]).toEqual(["taken", []]);
  });

  it("shows a card once with all its choices, and waits three seconds at most for them and for a choice to be kept", async () => {
    const w = await world(), said = deferred<Awaited<ReturnType<typeof w.always>>>();
    w.always.mockReturnValueOnce(said.promise);
    w.server.questions = [question(document(w.there.tower!.hostId))];
    await w.hears();
    expect(w.cards()).toEqual([]);
    said.done({ name: "Acme web", save: () => new Promise(() => {}) }); await settled();
    expect(w.cards()).toMatchObject([{ always: "Acme web" }]);
    w.always.mockReturnValueOnce(new Promise(() => {}));
    const pressed = w.press(w.cards()[0]!.askId, true, true);
    await settled(); expect(w.server.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect([await pressed, w.server.sent.length]).toEqual(["taken", 1]);
    w.always.mockReturnValueOnce(new Promise(() => {}));
    w.server.questions = [question(document(w.there.tower!.hostId))];
    await w.hears(); expect(w.cards()).toEqual([]);
    await vi.advanceTimersByTimeAsync(3_000); await settled();
    expect(w.cards()).toHaveLength(1);
    expect(w.cards()[0]).not.toHaveProperty("always");
  });

  it("asks that computer once for a question, also after an answer that didn't count", async () => {
    const w = await world(), asked = question(document(w.there.tower!.hostId));
    w.always.mockResolvedValue({ name: "Acme web", save: async () => {} });
    w.server.questions = [asked];
    await w.hears();
    w.server.questions = [{ ...asked, refused: "signature" }];
    await w.hears();
    expect(w.cards()).toMatchObject([{ always: "Acme web", refused: "signature" }]);
    expect(w.always).toHaveBeenCalledOnce();
  });

  it("changes nothing on that computer for an account that has signed out meanwhile", async () => {
    const w = await world(), save = vi.fn(async () => {}), said = deferred<Awaited<ReturnType<typeof w.always>>>();
    w.always.mockResolvedValueOnce({ name: "Acme web", save }).mockReturnValueOnce(said.promise);
    w.server.questions = [question(document(w.there.tower!.hostId))];
    await w.hears();
    const pressed = w.press(w.cards()[0]!.askId, true, true);
    w.signOut(); said.done({ name: "Acme web", save });
    expect([await pressed, save.mock.calls, w.server.sent]).toEqual(["over", [], []]);
  });

  it("signs nothing for a pairing whose key can't be read, and keeps the card", async () => {
    const w = await world();
    w.server.questions = [question(document(w.there.tower!.hostId))];
    await w.hears(); const shown = w.cards();
    vi.spyOn(w.c.keys, "load").mockRejectedValueOnce(new Error("locked"));
    expect([await w.press(shown[0]!.askId), w.cards(), w.server.sent]).toEqual(["again", shown, []]);
    expect(await w.press(shown[0]!.askId)).toBe("taken");
  });

  it("takes no press while the person's role is read again, and tells the window afterwards what waits", async () => {
    const w = await world(), token = w.service.suspend()!;
    w.server.questions = [question(document(w.there.tower!.hostId))];
    await w.hears();
    expect(w.cards()).toEqual([]);
    const { askId } = w.questions.cards()[0]!;
    expect([await w.press(askId), w.server.sent]).toEqual(["revalidating", []]);
    w.service.resume(token);
    expect(w.cards().map(card => card.askId)).toEqual([askId]);
  });
});
