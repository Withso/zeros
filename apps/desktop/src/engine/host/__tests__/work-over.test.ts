import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { agentHandoverOver, type AgentHandoverOver } from "@zeros/protocol/agent-handover-result";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import { executeWorkspaceTool } from "@zeros/protocol/workspace-tools";
import { HandoutFrameSchema, type HandoutEnd, type HandoutStanding } from "../../../../shared/agent-handout";
import { cloudSessionId } from "../../../../shared/cloud-session-id";
import { tempDir } from "../../transport/__tests__/remote-host-fixtures";
import { HostElsewhere } from "../elsewhere";
import { HostHandouts, type HandoutApp } from "../handouts";
import { HostHandovers } from "../handovers";
import { openHostStateDb } from "../host-db";
import { HostSentWork } from "../sent-work";
import { HostWorkOver, RESULT_ROUNDS, type AskingChat } from "../work-over";

const ME = randomUUID(), OTHER = randomUUID(), TOWER = randomUUID(), CHAT = randomUUID(), WORKSPACE = randomUUID(), ORG = randomUUID(), MIN = 60_000, HOUR = 60 * MIN;
let now = 0;
beforeEach(() => { now = 1_000_000_000; vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); return () => { vi.useRealTimers(); }; });
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

/** A chat here whose agent sends work to TOWER or to Cloud, and one open app that says how it stands. */
function setup({ ends = true } = {}) {
  const dir = tempDir(), open = () => openHostStateDb(join(dir, "host.db"), { bootId: randomUUID(), now: () => now });
  let db = open();
  onTestFinished(() => { over.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const handouts = new HostHandouts(() => now), there = new Map<string, Pick<HandoutEnd, "ended" | "endedAt">>(), states = new Map<string, HandoutStanding["state"]>();
  const facts = { on: true, away: false, ready: "now" as "now" | "later" | "never", starts: true, turn: "turn-0", off: false, starting: () => {} }, asked: string[][] = [], told: { chat: AskingChat; work: string }[] = [], changed: string[] = [];
  let at = { workspaceId: randomUUID(), chatId: randomUUID() };
  const app = (accountId = ME): HandoutApp => { const self: HandoutApp = { accountId, follows: true, ends, send: frame => { HandoutFrameSchema.parse(frame); if ("ask" in frame) queueMicrotask(() => {
    const { ask } = frame, answer = (value: object) => handouts.answer(self, ask.askId, value as never);
    if (ask.kind === "places") answer({ places: [TOWER, "cloud"].map(computer => ({ computer, name: computer.slice(0, 5), online: true, takesWork: "asks", repositories: [], agents: [] })) });
    else if (ask.kind === "send") answer({ sent: { state: "started", ...at, ...(ask.draft.to.kind === "new-chat" && ask.draft.to.at.at === "cloud" && { organizationId: ORG }) } });
    else if (ask.kind === "state") answer({ standing: { state: states.get(ask.handoverId) ?? "running", reason: null, chat: null, result: { text: "12 ms", cut: false } } });
    else if (ask.kind === "stop") answer({ stop: "ended" });
    else if (ask.kind === "read") answer({ chat: { state: "idle", revision: "1", messages: [] } });
    else if (ask.kind === "over") {
      asked.push(ask.work.map(row => row.handoverId));
      answer(facts.away ? { away: true } : facts.on ? { over: ask.work.flatMap(({ handoverId }) => there.has(handoverId) ? [{ handoverId, ...there.get(handoverId)! }] : []) } : { over: [], results: false });
    }
  }); } }; return self; };
  const mine = app();
  const make = () => {
    const sent = new HostSentWork(db), handovers = new HostHandovers(db);
    const over = new HostWorkOver({ sent, handouts, handovers, now: () => now, newId: randomUUID, ready: ({ sentIn }) => facts.off && sentIn ? "never" : facts.ready, changed: ids => { changed.push(...ids); },
      start: async (chat, text, operationId, record) => { if (!facts.starts) return false; facts.starting(); record(); told.push({ chat, work: text }); facts.turn = operationId; return true; } });
    return { sent, handovers, over, elsewhere: new HostElsewhere({ handouts, sent, over, now: () => now }) };
  };
  let { sent, handovers, over, elsewhere } = make();
  const call = (operation: string, input: object = {}, accountId = ME) => executeWorkspaceTool(elsewhere.backend({ chatId: CHAT, workspaceId: WORKSPACE, accountId, operationId: facts.turn, mode: "ask", title: async () => null,
    handOns: () => handovers.handOns(CHAT, facts.turn, accountId, now), runs: () => true }), { operation, input, ...(["session.create", "message.send"].includes(operation) && { requestId: randomUUID() }) });
  /** One piece of work, in a new chat there or in the last one. Its number and its session's ID. */
  const send = async ({ computer = TOWER as string, again = "", accountId = ME } = {}) => {
    if (!again) at = { workspaceId: randomUUID(), chatId: randomUUID() };
    const reply = await (again ? call("message.send", { sessionId: again, text: "And now?" }, accountId) : call("session.create", { computer, repository: `${ORG}/web`, agent: "claude", text: "Run it" }, accountId));
    if (!reply.ok) throw new Error(reply.error.message);
    const { sessionId } = reply.data as { sessionId: string };
    // Its turn is over.
    await over.rests(CHAT);
    return { sessionId, id: (db.prepare("SELECT handover_id FROM host_sent_work ORDER BY rowid DESC LIMIT 1").pluck().get() as string) };
  };
  return { facts, handouts, asked, told, changed, there, states, send, call, app, open: () => { handouts.open(mine); return settle(); }, gone: () => handouts.gone(mine),
    sent: () => sent, handovers: () => handovers, over: () => over, ends: (id: string, ended: HandoutEnd["ended"], endedAt: number | null = now) => { there.set(id, { ended, endedAt }); },
    minutes: async (count: number) => { for (let i = 0; i < count; i++) { now += MIN; await vi.advanceTimersByTimeAsync(MIN); await settle(); } },
    rests: async () => { await over.rests(CHAT); await settle(); }, texts: () => told.map(row => row.work), follow: (id: string) => db.prepare("SELECT follow FROM host_sent_work WHERE handover_id = ?").pluck().get(id),
    restart: () => { over.close(); db.close(); db = open(); ({ sent, handovers, over, elsewhere } = make()); over.start(); } };
}
const message = (...work: [string, AgentHandoverOver["ended"]][]) => agentHandoverOver(work.map(([sessionId, ended]) => ({ sessionId, ended })));

describe("a chat on a connected computer whose work elsewhere is over", () => {
  it("goes on once, with one message for all that is over when it rests", async () => {
    const s = setup(); await s.open();
    const one = await s.send(), two = await s.send(), three = await s.send({ computer: "cloud" });
    expect(three.sessionId).toMatch(new RegExp(`^cloud:.*${ORG}`)); expect([one.sessionId, three.sessionId].every(id => !/\s/.test(id))).toBe(true);
    s.facts.ready = "later"; s.ends(one.id, "completed"); s.ends(three.id, "failed"); await s.minutes(1);
    expect(s.told).toEqual([]);
    s.facts.ready = "now"; await s.rests();
    expect(s.told).toEqual([{ chat: { chatId: CHAT, workspaceId: WORKSPACE, accountId: ME }, work: message([one.sessionId, "completed"], [three.sessionId, "failed"]) }]);
    await s.rests(); await s.minutes(2); expect(s.told).toHaveLength(1);
    s.ends(two.id, "completed"); await s.minutes(1);
    expect(s.texts()[1]).toBe(message([two.sessionId, "completed"]));
    // Nothing is open any more, so nobody is asked.
    const looks = s.asked.length; await s.minutes(3); expect([s.told.length, s.asked.length]).toEqual([2, looks]);
  });

  it("names a session once, with the end of its newest work", async () => {
    const s = setup(); await s.open();
    const one = await s.send(), two = await s.send({ again: one.sessionId });
    s.ends(one.id, "completed"); s.ends(two.id, "failed"); await s.minutes(1);
    expect(s.texts()).toEqual([message([one.sessionId, "failed"])]);
  });

  it("asks one question for all open work, once a minute and as soon as an app opens", async () => {
    const s = setup(); await s.open(); const work = [await s.send(), await s.send()].map(row => row.id);
    await s.rests(); await s.minutes(2); expect(s.asked).toEqual([work, work]);
    s.gone(); await s.minutes(3); expect(s.asked).toHaveLength(2);
    s.ends(work[0]!, "completed"); void s.over().opened(ME); await settle(); expect(s.told).toEqual([]);
    s.handouts.open(s.app()); await s.over().opened(ME); await settle();
    expect([s.asked.length, s.told.length]).toEqual([3, 1]);
  });

  it("tells it after a restart, and never twice", async () => {
    const s = setup(); await s.open(); const one = await s.send(), two = await s.send();
    s.facts.ready = "later"; s.ends(one.id, "completed"); await s.minutes(1);
    s.restart(); s.facts.ready = "now"; await s.over().opened(ME);
    expect(s.texts()).toEqual([message([one.sessionId, "completed"])]);
    s.restart(); await s.over().opened(ME); await s.rests(); expect(s.told).toHaveLength(1);
    s.ends(two.id, "completed"); await s.minutes(1); expect(s.told).toHaveLength(2);
  });

  it("says nothing of what the agent has heard itself: by asking, waiting, reading or stopping", async () => {
    const s = setup(); await s.open();
    const work = []; for (let i = 0; i < 5; i++) work.push(await s.send());
    for (const { id } of work) s.states.set(id, "done");
    const cloud = await s.send({ computer: "cloud" });
    for (const [i, operation] of ["session.status", "session.wait", "message.list", "session.cancel"].entries()) expect(await s.call(operation, { sessionId: work[i]!.sessionId })).toMatchObject({ ok: true });
    await s.call("session.status", { sessionId: cloud.sessionId });
    for (const { id } of [...work, cloud]) s.ends(id, "completed");
    await s.minutes(1);
    expect(s.texts()).toEqual([message([work[4]!.sessionId, "completed"])]);
  });

  it("still tells of earlier work in a session that only waited for other work itself, though the later one was heard", async () => {
    const s = setup(); await s.open(); const one = await s.send(), two = await s.send({ again: one.sessionId }), three = await s.send(), four = await s.send({ again: three.sessionId });
    for (const { id } of [two, three, four]) s.states.set(id, "done");
    // The answer to the second message is there, and is read before the first one's.
    const read = () => s.call("message.list", { sessionId: one.sessionId });
    expect(await read()).toMatchObject({ ok: true, data: { items: [{ messageId: two.id, text: "12 ms" }], after: null, hasMore: false } });
    expect(await s.call("session.status", { sessionId: three.sessionId })).toMatchObject({ data: { state: "idle" } });
    expect([one, two, three, four].map(row => s.follow(row.id))).toEqual(["open", "closed", "closed", "closed"]);
    s.states.set(one.id, "done"); s.ends(one.id, "completed"); await s.minutes(1);
    expect(s.texts()).toEqual([message([one.sessionId, "completed"])]);
  });

  it("starts nothing for work that was stopped, never began or isn't known there", async () => {
    const s = setup(); await s.open(); const one = await s.send();
    s.ends(one.id, "nothing"); await s.minutes(1);
    expect([s.told, s.follow(one.id), s.changed]).toEqual([[], "closed", ["turn-0"]]);
  });

  it("starts nothing after a person's Stop in the chat, also when they write there again", async () => {
    const s = setup(); await s.open(); const one = await s.send(), two = await s.send();
    s.facts.ready = "later"; s.ends(one.id, "completed"); await s.minutes(1);
    s.over().stopped(CHAT); s.facts.ready = "now"; s.over().wrote(CHAT); s.ends(two.id, "completed"); await s.rests(); await s.minutes(2);
    expect(s.told).toEqual([]);
  });

  it("starts nothing once its person may not run agents there, and forgets it", async () => {
    const s = setup(); await s.open(); const one = await s.send(); s.facts.ready = "never"; await s.minutes(1);
    expect([s.follow(one.id), s.told]).toEqual(["closed", []]);
    // Also when it was over before that.
    s.facts.ready = "later"; const two = await s.send(); s.ends(two.id, "completed"); await s.minutes(1); s.facts.ready = "never"; await s.rests();
    expect([s.follow(two.id), s.told]).toEqual(["closed", []]);
  });

  it("starts nothing for an end of more than a day ago, or when nobody could say anything for a day", async () => {
    const s = setup(); await s.open(); const [late, silent, soon] = [await s.send(), await s.send(), await s.send()];
    s.ends(late.id, "completed", now - 24 * HOUR); s.ends(soon.id, "completed", now - 23 * HOUR); await s.minutes(1);
    expect([s.texts(), s.follow(late.id)]).toEqual([[message([soon.sessionId, "completed"])], "closed"]);
    s.gone(); now += 24 * HOUR; await s.minutes(1); expect(s.follow(silent.id)).toBe("closed");
  });

  it("takes an end without its time as one of just now, since it went on at the last look", async () => {
    const s = setup(); await s.open(); const one = await s.send(); s.ends(one.id, null); await s.minutes(3);
    s.ends(one.id, "completed", null); await s.minutes(1); expect(s.told).toHaveLength(1);
  });

  it("starts nothing while Zeros has switched it off, and tells it once that is on again within the day", async () => {
    const s = setup(); await s.open(); const one = await s.send(); s.ends(one.id, "completed", now); s.facts.on = false; await s.minutes(2);
    expect([s.told, s.over().off(ME), s.follow(one.id), s.changed]).toEqual([[], true, "open", ["turn-0"]]);
    s.facts.on = true; await s.minutes(1); expect([s.told.length, s.over().off(ME)]).toEqual([1, false]);
    // Known from the last look, nobody asks again before what was over already.
    const two = await s.send(); await s.send(); s.facts.ready = "later"; s.ends(two.id, "completed"); await s.minutes(1); s.facts.on = false; await s.minutes(1);
    const asked = s.asked.length; s.facts.ready = "now"; await s.rests(); expect([s.told.length, s.asked.length - asked]).toEqual([1, 0]);
  });

  it("asks about the switch once more right before a turn, when it last heard of it more than five minutes ago", async () => {
    const s = setup(); await s.open(); const one = await s.send(); s.facts.ready = "later"; s.ends(one.id, "completed"); await s.minutes(1);
    s.facts.on = false; now += 6 * MIN; s.facts.ready = "now"; await s.rests(); expect([s.asked.at(-1), s.told]).toEqual([[], []]);
    s.facts.on = true; now += 6 * MIN; await s.rests(); expect(s.told).toHaveLength(1);
    // Nobody could say it.
    const two = await s.send(); s.facts.ready = "later"; s.ends(two.id, "completed"); await s.minutes(1); s.facts.ready = "now"; s.facts.away = true; now += 6 * MIN; await s.rests();
    expect([s.told.length, s.follow(two.id)]).toEqual([1, "over"]);
  });

  it("follows nothing that only an older app carries, and starts nothing while none is open", async () => {
    const old = setup({ ends: false }); await old.open(); const one = await old.send(); old.ends(one.id, "completed"); await old.minutes(2);
    expect([old.follow(one.id), old.asked, old.told]).toEqual(["closed", [], []]);
    const s = setup(); await s.open(); const two = await s.send(); s.facts.ready = "later"; s.ends(two.id, "completed"); await s.minutes(1); s.gone(); s.facts.ready = "now"; await s.rests();
    expect([s.told, s.follow(two.id)]).toEqual([[], "over"]);
  });

  it("keeps the people of one chat apart", async () => {
    const s = setup(); await s.open(); s.handouts.open(s.app(OTHER)); const one = await s.send(), two = await s.send({ accountId: OTHER });
    s.ends(one.id, "completed"); s.ends(two.id, "completed"); await s.minutes(1);
    expect(s.told.map(row => [row.chat.accountId, row.work])).toEqual([[ME, message([one.sessionId, "completed"])], [OTHER, message([two.sessionId, "completed"])]]);
  });

  it("counts there and back as two, and what its turn hands on after that", async () => {
    const s = setup(); await s.open(); const counts = () => { const { handOns, personAt } = s.handovers().handOns(CHAT, s.facts.turn, ME, now); return [handOns, personAt]; };
    s.handovers().person(CHAT, ME, now - MIN); const wrote = now - MIN; expect(counts()).toEqual([0, wrote]);
    const one = await s.send(); s.ends(one.id, "completed"); await s.minutes(1); expect(counts()).toEqual([2, wrote]);
    const two = await s.send(); s.ends(two.id, "completed"); await s.minutes(1); expect(counts()).toEqual([4, wrote]);
    // The person writes: from here on the count begins anew, also for what was sent before.
    const three = await s.send(); s.handovers().person(CHAT, ME, now); const again = now; s.ends(three.id, "completed"); await s.minutes(1); expect(counts()).toEqual([1, again]);
  });

  it("stops after too many rounds without a person, and goes on once they write", async () => {
    const s = setup(); await s.open(); s.handovers().person(CHAT, ME, now);
    const round = async (minutes: number) => { const one = await s.send(); s.ends(one.id, "completed"); await s.minutes(minutes); return one; };
    for (let i = 0; i < 10; i++) { const one = await s.send(); s.ends(one.id, "completed"); await s.over().opened(ME); }
    expect(s.told).toHaveLength(10);
    now += 10 * HOUR;
    for (let i = 10; i < RESULT_ROUNDS; i++) await round(1);
    expect(s.told).toHaveLength(RESULT_ROUNDS);
    const last = await round(1); expect([s.told.length, s.follow(last.id), s.changed.length]).toEqual([RESULT_ROUNDS, "held", 1]);
    await s.minutes(3); await s.rests(); expect(s.told).toHaveLength(RESULT_ROUNDS);
    s.handovers().person(CHAT, ME, now); s.over().wrote(CHAT); await s.rests(); expect(s.texts().at(-1)).toBe(message([last.sessionId, "completed"]));
  });

  it("counts its own messages into what agents here may send within an hour", async () => {
    const s = setup(); await s.open(); const one = await s.send(), hour = vi.spyOn(s.sent(), "lastHour").mockReturnValue(Array(300).fill(now)); s.ends(one.id, "completed"); await s.minutes(1);
    expect([s.told, s.follow(one.id)]).toEqual([[], "over"]);
    // Only too soon: nobody has to write there for it to go on.
    hour.mockRestore(); await s.minutes(1); expect([s.told.length, s.sent().lastHour(now).length]).toEqual([1, 2]);
  });

  it("tries again a minute later what couldn't be told, though no turn ends in that chat any more", async () => {
    // This computer couldn't tell who may do what, as while its list from Zeros is too old.
    const s = setup(); await s.open(); const one = await s.send(); s.facts.ready = "later"; s.ends(one.id, "completed"); await s.minutes(1);
    expect([s.told, s.follow(one.id)]).toEqual([[], "over"]);
    s.facts.ready = "now"; await s.minutes(1); expect(s.texts()).toEqual([message([one.sessionId, "completed"])]);
    // The message couldn't be saved.
    const two = await s.send(), told = vi.spyOn(s.sent(), "told").mockImplementationOnce(() => { throw new Error("The disk is full"); });
    s.ends(two.id, "completed"); await s.minutes(1); expect([told.mock.calls.length, s.told.length]).toEqual([1, 1]);
    await s.minutes(3); expect(s.texts().slice(1)).toEqual([message([two.sessionId, "completed"])]);
  });

  it("starts nothing once its person turns work from elsewhere off, also in the moment the chat is told", async () => {
    // While its app is asked whether Zeros lets results start anything.
    const s = setup(); await s.open(); const one = await s.send(); s.facts.ready = "later"; s.ends(one.id, "completed"); await s.minutes(1); now += 6 * MIN; s.facts.ready = "now";
    const ask = s.handouts.over.bind(s.handouts); vi.spyOn(s.handouts, "over").mockImplementationOnce((...asked) => { s.facts.off = true; return ask(...asked); });
    await s.rests(); expect([s.told, s.follow(one.id)]).toEqual([[], "closed"]);
    // While the message is on its way.
    s.facts.off = false; const two = await s.send(); s.facts.starting = () => { s.facts.off = true; }; s.ends(two.id, "completed"); await s.minutes(1);
    expect([s.told, s.follow(two.id), s.sent().lastHour(now).length]).toEqual([[], "over", 2]);
    await s.minutes(1); expect([s.told, s.follow(two.id)]).toEqual([[], "closed"]);
  });

  it("waits for the person when its agent can't work there now, and tries again when a turn couldn't begin", async () => {
    const s = setup(); await s.open(); const one = await s.send(); s.facts.starts = false; s.ends(one.id, "completed"); await s.minutes(1);
    expect(s.follow(one.id)).toBe("held"); s.facts.starts = true; await s.rests(); expect(s.told).toEqual([]);
    s.over().wrote(CHAT); await s.rests(); expect(s.told).toHaveLength(1);
  });
});

it("knows which work can still go on by a result, however far it was handed on, and since when it can't", async () => {
  const s = setup(); await s.open(); const after = () => { const { told, waits, closedAt } = s.sent().after("turn-0", now); return [told.length, waits, closedAt]; };
  expect(after()).toEqual([0, false, null]);
  const one = await s.send(); expect(after()).toEqual([0, true, null]);
  s.ends(one.id, "completed"); await s.minutes(1); const first = s.facts.turn, at = now; expect(after()).toEqual([1, false, at]);
  // The turn that this began hands on more, which another place's Stop ends.
  const two = await s.send(); expect([after(), s.sent().origins(first)]).toEqual([[1, true, at], [first, "turn-0"]]);
  s.ends(two.id, "nothing"); await s.minutes(1); expect(after()).toEqual([1, false, now]); expect(s.changed).toEqual([first]);
  const three = await s.send(); now += 24 * HOUR; expect([after()[1], s.follow(three.id)]).toEqual([false, "open"]);
});

it("holds the session's ID as the agent has it", () => {
  const there = { workspaceId: randomUUID(), chatId: randomUUID() };
  for (const id of [remoteScopedId({ hostId: TOWER, workspaceId: there.workspaceId }, there.chatId), cloudSessionId({ organizationId: ORG, ...there })]) expect(agentHandoverOver([{ sessionId: id, ended: "completed" }]).split("\n")[1]).toBe(`- ${id}: completed`);
});
