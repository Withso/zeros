import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AGENT_HANDOVER_REFUSALS } from "@zeros/protocol/agent-handover";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import { ELSEWHERE_BEGUN, ELSEWHERE_COMES_BACK, ELSEWHERE_QUEUED, executeWorkspaceTool } from "@zeros/protocol/workspace-tools";
import { HANDOUT_LIMITS, type HandoutAsk, type HandoutSent, type HandoutStanding, type HandoutStop } from "../../../../shared/agent-handout";
import type { HandoverChat } from "../../../../shared/agent-handover";
import { tempDir } from "../../transport/__tests__/remote-host-fixtures";
import { HostElsewhere, type ElsewhereTurn } from "../elsewhere";
import { HostHandouts, type HandoutApp } from "../handouts";
import type { HandOns } from "../handovers";
import { openHostStateDb } from "../host-db";
import { HostSentWork } from "../sent-work";

const ME = randomUUID(), TOWER = randomUUID(), CHAT = randomUUID(), WORKSPACE = randomUUID(), MIN = 60_000;
const place = () => ({ workspaceId: randomUUID(), chatId: randomUUID() });
let now = 0;
beforeEach(() => { now = 1_000_000_000; });

function setup() {
  const dir = tempDir(), open = () => openHostStateDb(join(dir, "host.db"), { bootId: randomUUID(), now: () => now });
  let db = open();
  onTestFinished(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const handouts = new HostHandouts(() => now), sends: Extract<HandoutAsk, { kind: "send" }>[] = [], cards: string[] = [];
  const says = { sent: { state: "ask" } as HandoutSent, after: null as HandoutSent | null, press: true as boolean | null }, tower = { computer: TOWER, name: "tower", online: true, takesWork: "asks" as const, repositories: [{ repository: "web", name: "website", newWorkspaces: true }], agents: ["claude" as const] };
  const there = new Map<string, HandoutStanding>(), asked: { kind: string; handoverId: string; known?: string | null; waitMs?: number }[] = [], follow = { stop: "ended" as HandoutStop, away: false, held: (_waitMs: number) => {} };
  const app: HandoutApp = { accountId: ME, follows: true, send: frame => { if ("ask" in frame) queueMicrotask(() => {
    const { ask } = frame;
    if (ask.kind === "state" || ask.kind === "stop") {
      const { kind, handoverId } = ask; asked.push({ kind, handoverId, ...(ask.kind === "state" && { known: ask.known, waitMs: ask.waitMs }) });
      if (ask.kind === "state" && ask.known === there.get(handoverId)?.state) follow.held(ask.waitMs);
      handouts.answer(app, ask.askId, follow.away ? { away: true } : ask.kind === "stop" ? { stop: follow.stop } : { standing: there.get(handoverId) ?? null });
    }
    if (ask.kind === "places") handouts.answer(app, ask.askId, { places: [tower] });
    if (ask.kind === "send") { sends.push(ask); handouts.answer(app, ask.askId, { sent: says.sent }); }
    if (ask.kind === "card") { cards.push(ask.askId); if (says.press !== null && handouts.press(app, ask.askId, says.press)) handouts.answer(app, ask.askId, { sent: says.after ?? { state: "unknown" } }); }
  }); } };
  const facts = { runs: true, mode: "ask" as ElsewhereTurn["mode"], hand: { depth: 0, handOns: 0, personAt: now, beganIn: null } as HandOns, title: "Benchmarks" as string | null, comes: false };
  let elsewhere = new HostElsewhere({ handouts, sent: new HostSentWork(db), over: { heard: () => {}, comes: () => facts.comes }, now: () => now });
  const call = (operation: string, input: object = {}, { requestId, signal, ...change }: Partial<ElsewhereTurn> & { requestId?: string; signal?: AbortSignal } = {}) => executeWorkspaceTool(elsewhere.backend({
    chatId: CHAT, workspaceId: WORKSPACE, accountId: ME, operationId: "turn", mode: facts.mode, title: async () => facts.title, handOns: () => facts.hand, runs: () => facts.runs, ...change }), { operation, input, ...(requestId && { requestId }) }, signal);
  const work = { computer: TOWER, repository: "web", agent: "claude", text: "Run the benchmarks", name: "Numbers" };
  const start = (requestId: string, input: object = {}, change: Partial<ElsewhereTurn> & { signal?: AbortSignal } = {}) => call("session.create", { ...work, ...input }, { requestId, ...change });
  const failure = async (reply: ReturnType<typeof call>) => { const result = await reply; return result.ok ? "ok" : `${result.error.code}: ${result.error.message}`; };
  return { there, asked, follow, handouts, app, says, sends, cards, facts, call, start, failure, online: () => handouts.open(app), restart: () => { db.close(); db = open(); elsewhere = new HostElsewhere({ handouts, sent: new HostSentWork(db), over: { heard: () => {}, comes: () => facts.comes }, now: () => now }); }, rows: () => db.prepare("SELECT * FROM host_sent_work").all() as Record<string, unknown>[] };
}

describe("an agent on a connected computer that hands work on", () => {
  it("leaves one line in that computer's log for a fault that nobody foresaw, without its words, and none for a refusal", async () => {
    const s = setup(), log = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => { log.mockRestore(); });
    expect(await s.failure(s.call("computer.list"))).toMatch(/^UNAVAILABLE: Zeros has to be open/);
    expect(log).not.toHaveBeenCalled();
    s.online();
    const places = vi.spyOn(s.handouts, "places").mockRejectedValue(new TypeError("words of a chat"));
    expect(await s.failure(s.call("computer.list"))).toBe("UNAVAILABLE: The workspace request did not complete.");
    expect(log.mock.calls).toEqual([[expect.stringMatching(/^\[Zeros\] A call from an agent failed: operation=computer\.list fault=TypeError at=/)]]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("words");
    places.mockRestore();
  });

  it("names only what it can do there, and says how to get to another computer when no app is open", async () => {
    const s = setup(), listed = await s.call("catalog");
    expect(listed.ok && (listed.data as { operations: { name: string; available: boolean }[] }).operations.map(({ name, available }) => `${name} ${available}`)).toEqual(
      ["session.status true", "session.cancel true", "session.wait true", "message.list true", "message.send true", "computer.list true", "session.create true"]);
    const one = await s.call("catalog", { name: "session.create" });
    expect(one.ok && (one.data as { operations: { inputSchema: { required: string[] } }[] }).operations.map(row => row.inputSchema.required)).toEqual([["computer", "repository", "agent", "text"]]);
    expect(await s.failure(s.call("computer.list"))).toBe("UNAVAILABLE: Zeros has to be open on one of the person's devices to hand work over.");
    for (const [operation, input] of [["workspace.create", { repository: "web" }], ["workspace.list", {}], ["message.forward", {}]] as const) expect(await s.failure(s.call(operation, input, { requestId: "r" }))).toBe("USAGE: Unknown workspace operation.");
    // A session here would be made without the person's app, and without its bounds.
    expect(await s.failure(s.call("session.create", { workspaceId: WORKSPACE, agent: "claude", text: "go" }, { requestId: "r" }))).toBe("USAGE: Invalid session.create input at computer.");
    s.online(); expect(await s.call("computer.list")).toMatchObject({ ok: true, data: { items: [{ computer: TOWER, name: "tower", takesWork: "asks" }], hasMore: false } });
  });

  it("says that the other places couldn't be read, or that Cloud can't be reached, instead of naming none", async () => {
    vi.useFakeTimers(); onTestFinished(() => { vi.useRealTimers(); });
    const s = setup(), silent = { accountId: ME, follows: true, send() {} }, unread = "UNAVAILABLE: The other computers couldn't be read just now. Try again in a moment.";
    s.handouts.open(silent);
    const listed = s.call("computer.list"), started = s.failure(s.start("one")); await vi.advanceTimersByTimeAsync(HANDOUT_LIMITS.placesMs);
    expect(await listed).toMatchObject({ ok: false, error: { retryable: true } }); expect([await s.failure(listed), await started]).toEqual([unread, unread]);
    s.handouts.gone(silent);
    const stranger: HandoutApp = { accountId: ME, follows: true, send: frame => { if ("ask" in frame) queueMicrotask(() => s.handouts.answer(stranger, frame.ask.askId, { unlisted: true })); } }; s.handouts.open(stranger);
    const never = await s.call("computer.list"), words = "UNAVAILABLE: This computer isn't among this person's computers in Zeros, so its agents can't hand work on.";
    expect([never.ok || !!never.error.retryable, await s.failure(Promise.resolve(never)), await s.failure(s.start("three"))]).toEqual([false, words, words]);
    s.handouts.gone(stranger); s.online();
    expect(await s.failure(s.start("two", { computer: "cloud" }))).toBe("UNAVAILABLE: Cloud can't be reached from here. Read computer.list again.");
    expect([s.sends, s.cards]).toEqual([[], []]);
  });

  it("asks the person, and sends what they agreed to with its own numbers", async () => {
    const s = setup(), at = place(); s.online(); s.says.after = { state: "started", ...at };
    s.facts.hand = { depth: 1, handOns: 4, personAt: now - 5.5, beganIn: { at: "computer", computerId: TOWER, workspaceId: "w", chatId: "c" } };
    const begun = await s.start("one", { model: "default", baseBranch: "main" });
    expect(begun).toMatchObject({ ok: true, requestId: "one", data: { sessionId: remoteScopedId({ hostId: TOWER, workspaceId: at.workspaceId }, at.chatId), workspaceId: at.workspaceId, name: "Numbers", agent: "claude", link: null } });
    expect(s.sends.map(({ draft }) => draft)).toEqual([{ handoverId: expect.any(String), beganIn: s.facts.hand.beganIn, from: { workspaceId: WORKSPACE, chatId: CHAT, title: "Benchmarks", depth: 1, mode: "ask" }, handOns: 5, personAt: Math.floor(now - 5.5), text: "Run the benchmarks",
      to: { kind: "new-chat", at: { at: "computer", computerId: TOWER }, projectId: "web", workspace: { kind: "new", name: null, baseBranch: "main" }, provider: "claude", model: null, effort: null, name: "Numbers", mode: "ask" } }]);
    expect(s.cards).toHaveLength(1);
    expect(JSON.stringify(s.rows())).not.toContain("Run the benchmarks");
  });

  it("names the operation and the computer in each answer, also when it fails, since the chat's row holds no call", async () => {
    const s = setup(), sessionId = remoteScopedId({ hostId: TOWER, workspaceId: randomUUID() }, randomUUID());
    expect(await s.start("one")).toMatchObject({ ok: false, operation: "session.create", computer: TOWER });
    for (const [operation, input, requestId] of [["message.send", { text: "x" }, "two"], ["session.wait", {}], ["message.list", {}], ["session.cancel", {}]] as const) expect(await s.call(operation, { sessionId, ...input }, { requestId })).toMatchObject({ ok: false, operation, computer: TOWER });
    s.online(); s.says.sent = { state: "started", ...place() }; expect(await s.start("three")).toMatchObject({ ok: true, operation: "session.create", computer: TOWER });
    const other = [await s.call("computer.list"), await s.call("anything"), await s.call("session.create", { computer: "../x" }, { requestId: "four" }), await s.call("session.status", { sessionId: CHAT })];
    expect(other.map(reply => ["computer" in reply, (reply as { operation?: string }).operation])).toEqual([[false, "computer.list"], [false, undefined], [false, "session.create"], [false, "session.status"]]);
  });

  it("begins one request once, also after a restart, and never takes its number for other work", async () => {
    const s = setup(), at = place(); s.online(); s.says.sent = { state: "started", ...at };
    const first = await s.start("one"); s.facts.hand = { ...s.facts.hand, handOns: 3 }; s.restart();
    expect(await s.start("one")).toEqual(first);
    expect(s.sends).toHaveLength(1);
    expect(await s.failure(s.start("one", { text: "Delete the benchmarks" }))).toBe("USAGE: This requestId stands for other work. Use a new one.");
    expect(await s.failure(s.start("one", {}, { accountId: randomUUID() }))).toMatch(/^USAGE/);
    expect(s.sends).toHaveLength(1);
  });

  it("sends the very same document again when no answer came, though the count has moved meanwhile", async () => {
    const s = setup(); s.online(); s.says.sent = { state: "unknown" };
    expect(await s.failure(s.start("one"))).toMatch(/^UNAVAILABLE: The line broke/);
    s.facts.hand = { ...s.facts.hand, handOns: 7, personAt: now + 1 }; s.facts.title = "Renamed"; now += MIN;
    await s.start("one"); expect(s.sends[1]!.draft).toEqual(s.sends[0]!.draft);
    await s.start("two"); expect(s.sends[2]!.draft).toMatchObject({ handOns: 8, from: { title: "Renamed" } });
  });

  it("asks by the number whether it has begun when the line broke on the way", async () => {
    const s = setup(), at = place(); s.online(); await s.call("computer.list"); s.says.sent = { state: "unknown" };
    // It never got there, or its question is still open: the same request goes out once more.
    expect(await s.failure(s.start("one"))).toBe("UNAVAILABLE: The line broke before this work began on tower. Send it again with the same requestId.");
    s.there.set(s.sends[0]!.draft.handoverId, { state: "asking", reason: null, chat: null, result: null });
    expect(await s.failure(s.start("one"))).toMatch(/^UNAVAILABLE: The line broke before/);
    s.there.set(s.sends[0]!.draft.handoverId, { state: "running", reason: null, chat: at, result: null });
    expect(await s.start("one")).toMatchObject({ ok: true, data: { sessionId: remoteScopedId({ hostId: TOWER, workspaceId: at.workspaceId }, at.chatId), workspaceId: at.workspaceId } });
    expect([s.sends.length, s.rows()[0]!.to_chat_id]).toEqual([3, at.chatId]);
    // Nobody can say it.
    s.follow.away = true; expect(await s.failure(s.start("two"))).toMatch(/^OUTCOME_UNKNOWN: No answer came/);
  });

  it("calls a computer only as this person's own app does", async () => {
    const s = setup(); s.online(); await s.call("computer.list"); s.says.press = false;
    expect(await s.failure(s.start("one"))).toContain("on tower.");
    const other = randomUUID(), theirs: HandoutApp = { accountId: other, send: frame => { if ("ask" in frame) queueMicrotask(() => s.handouts.answer(theirs, frame.ask.askId, { places: [] })); } };
    s.handouts.open(theirs);
    expect(await s.failure(s.start("two", {}, { accountId: other }))).toBe("UNAVAILABLE: None of the person's open apps reaches that computer now. Read computer.list again.");
  });

  it("doesn't ask the person again about what they turned down", async () => {
    const s = setup(); s.online(); await s.call("computer.list"); s.says.press = false;
    const no = "UNAVAILABLE: The user didn't agree to this work on tower. Do it here, or say what is open and end your turn.";
    expect([await s.failure(s.start("one")), await s.failure(s.start("one")), s.cards.length]).toEqual([no, no, 1]);
  });

  it("sends more only to a session that this chat's own work began, for the same person", async () => {
    const s = setup(), at = place(); s.online(); s.says.sent = { state: "running", ...at };
    const { data } = await s.start("one") as { data: { sessionId: string } }, { sessionId } = data;
    expect(await s.call("message.send", { sessionId, text: "And on battery" }, { requestId: "two" })).toMatchObject({ ok: true, data: { sessionId, delivery: "delivered", messageId: s.sends[1]!.draft.handoverId } });
    expect(s.sends[1]!.draft.to).toEqual({ kind: "chat", chat: { at: "computer", computerId: TOWER, ...at } });
    const refused = [{ chatId: randomUUID() }, { accountId: randomUUID() }].map(change => s.failure(s.call("message.send", { sessionId, text: "x" }, { requestId: "three", ...change })));
    const others = [remoteScopedId({ hostId: TOWER, workspaceId: at.workspaceId }, randomUUID()), CHAT].map(id => s.failure(s.call("message.send", { sessionId: id, text: "x" }, { requestId: "four" })));
    expect(await Promise.all([...refused, others[0]])).toEqual(Array(3).fill("NOT_FOUND: That session isn't visible from this chat."));
    expect(await others[1]).toBe("USAGE: Choose a different session.");
    expect(s.sends).toHaveLength(2);
  });

  it("sends nothing in Plan, after its turn, or past the bounds, and says why", async () => {
    const s = setup(); s.online(); s.says.sent = { state: "started", ...place() };
    expect(await s.failure(s.start("a", {}, { mode: "plan" }))).toMatch(/^MODE_FORBIDS/);
    expect(await s.failure(s.start("b", {}, { runs: () => false }))).toMatch(/^UNAVAILABLE: This turn is over/);
    const at = (change: Partial<HandOns>, id: string) => s.failure(s.start(id, {}, { handOns: () => ({ ...s.facts.hand, ...change }) }));
    expect(await at({ depth: 3 }, "c")).toMatch(/^UNAVAILABLE: Zeros didn't make this chat: agents may make chats three below/);
    expect(await at({ handOns: null }, "d")).toMatch(/^UNAVAILABLE: This work began before Zeros was updated here/);
    expect(await at({ handOns: 20 }, "e")).toMatch(/^UNAVAILABLE: Zeros stopped this message: agents have handed work on 20 times within a minute/);
    expect(await at({ handOns: 20, personAt: now - MIN }, "f")).toBe("ok");
    for (let n = 1; n < 300; n++) expect(await s.failure(s.start(`n${n}`))).toBe("ok");
    expect(await s.failure(s.start("g"))).toMatch(/^UNAVAILABLE: Zeros stopped this message: agents on this computer have sent 300 messages within an hour/);
    now += 60 * MIN; expect(await s.failure(s.start("h"))).toBe("ok");
  });

  it("lets nothing out when the turn ends while the card is open, or the bounds are reached meanwhile", async () => {
    const s = setup(); s.online(); await s.call("computer.list"); s.says.press = null; s.says.after = { state: "started", ...place() };
    let runs = true; const first = s.start("one", {}, { runs: () => runs }); await vi.waitFor(() => expect(s.cards).toHaveLength(1));
    runs = false; expect(s.handouts.press(s.app, s.cards[0]!, true)).toBe(false);
    expect(await s.failure(first)).toMatch(/^UNAVAILABLE: This turn is over/);
    const stop = new AbortController(), second = s.start("two", {}, { signal: stop.signal }); await vi.waitFor(() => expect(s.cards).toHaveLength(2));
    stop.abort(); expect(await s.failure(second)).toMatch(/^OUTCOME_UNKNOWN|^UNAVAILABLE/);
    expect(s.handouts.press(s.app, s.cards[1]!, true)).toBe(false);
  });

  it.each<[HandoutSent, RegExp]>([
    [{ state: "refused", reason: "disabled" }, new RegExp(`^UNAVAILABLE: ${AGENT_HANDOVER_REFUSALS.disabled.slice(0, 20)}`)], [{ state: "refused", reason: "busy" }, /^BUSY/], [{ state: "refused", reason: "stopped-by-person" }, /^STOPPED_BY_USER/],
    [{ state: "failed", message: "tower isn't connected right now." }, /^UNAVAILABLE: tower isn't connected/], [{ state: "elsewhere" }, /^UNAVAILABLE: None of the person's open apps reaches tower now/], [{ state: "dropped", ...place() }, /^UNAVAILABLE: The other computer took this work and then dropped it/],
  ])("says what the other computer answered: %j", async (sent, said) => {
    const s = setup(); s.online(); await s.call("computer.list"); s.says.sent = sent;
    expect(await s.failure(s.start("one"))).toMatch(said);
    // Nothing began, so nothing can be followed there.
    expect(s.rows().map(row => row.to_chat_id)).toEqual([null]);
  });
});

describe("following work on another computer", () => {
  const standing = (state: HandoutStanding["state"], text?: string, change: Partial<HandoutStanding> = {}): HandoutStanding => ({ state, reason: null, chat: null, result: text === undefined ? null : { text, cut: false }, ...change });
  async function begun() {
    const s = setup(), at = place(); s.online(); await s.call("computer.list"); s.says.sent = { state: "started", ...at };
    const first = await s.start("one") as { data: { sessionId: string } }, { sessionId } = first.data, id = () => s.sends.at(-1)!.draft.handoverId, one = id();
    const more = async (requestId: string) => { now += MIN; await s.call("message.send", { sessionId, text: requestId }, { requestId }); return id(); };
    const ask = async (operation: string, input: object = {}, change: Partial<ElsewhereTurn> = {}) => { const reply = await s.call(operation, { sessionId, ...input }, change); return reply.ok ? reply.data as Record<string, unknown> : reply.error; };
    return { ...s, sessionId, one, more, ask };
  }

  it.each<[HandoutStanding["state"], string]>([["queued", "working"], ["running", "working"], ["needs_answer", "needs_answer"], ["done", "idle"], ["failed", "error"], ["stopped", "error"], ["dropped", "error"]])("says of %s that it is %s", async (state, said) => {
    const s = await begun(); s.there.set(s.one, standing(state));
    expect(await s.ask("session.status")).toEqual({ sessionId: s.sessionId, state: said, revision: `${s.one}:${state}`, stream: s.sessionId, ...(state === "queued" && { note: ELSEWHERE_QUEUED }) });
  });

  it("says in each answer when the work hasn't started, so that nobody takes it for running", async () => {
    const s = await begun(); s.there.set(s.one, standing("queued")); s.follow.held = waitMs => { now += waitMs; };
    expect(await s.ask("session.wait")).toMatchObject({ state: "working", timedOut: true, note: ELSEWHERE_QUEUED });
    expect((await s.start("two") as { data: object }).data).toHaveProperty("note", ELSEWHERE_BEGUN);
    s.says.sent = { state: "queued", ...place() };
    expect(await s.start("three")).toMatchObject({ ok: true, data: { note: ELSEWHERE_QUEUED } });
  });

  it("says that the chat goes on by itself only where it does, so that the agent may end its turn", async () => {
    const s = await begun(), ends = { state: "working", timedOut: true, note: "It still works. Wait again, or end your turn: you'll be told when it's done." };
    s.there.set(s.one, standing("running")); s.follow.held = waitMs => { now += waitMs; };
    expect(await s.ask("message.send", { text: "And now?" }, { requestId: "two" } as never)).toHaveProperty("note", ELSEWHERE_BEGUN);
    s.facts.comes = true;
    expect(await s.ask("message.send", { text: "And then?" }, { requestId: "three" } as never)).toMatchObject({ note: ELSEWHERE_COMES_BACK });
    s.there.set(s.sends.at(-1)!.draft.handoverId, standing("running")); expect(await s.ask("session.wait")).toMatchObject(ends);
    expect(await s.start("four")).toMatchObject({ ok: true, data: { note: ELSEWHERE_COMES_BACK } });
    s.says.sent = { state: "queued", ...place() };
    expect(await s.start("five")).toMatchObject({ ok: true, data: { note: `${ELSEWHERE_QUEUED} ${ELSEWHERE_COMES_BACK}` } });
  });

  it("waits until the work is over, through a question that is answered meanwhile, whatever time the agent named", async () => {
    const s = await begun(), course = ["running", "needs_answer", "running", "done"] as const, waits: string[] = []; s.there.set(s.one, standing("queued"));
    s.follow.held = () => { now += 2_000; const next = course[waits.length]!; waits.push(next); s.there.set(s.one, standing(next, "12 ms")); };
    expect(await s.ask("session.wait", { timeoutMs: 1_000 })).toEqual({ sessionId: s.sessionId, state: "idle", revision: `${s.one}:done`, stream: s.sessionId, timedOut: false });
    // One question for as long as a state stays.
    expect([waits, s.asked.map(({ known, waitMs }) => [known, waitMs])]).toEqual([course, [[null, 0], ["queued", 15_000], ["running", 15_000], ["needs_answer", 15_000], ["running", 15_000]]]);
  });

  it.each<[HandoutStanding["state"], string, string]>([
    ["running", "working", "It still works. Wait again, or tell the person that it goes on without you."],
    ["needs_answer", "needs_answer", "The person has to answer a question there first. Tell them so, then wait again."],
  ])("says after ten minutes that it is still %s, and what to do then", async (stands, state, note) => {
    const s = await begun(), from = now; s.there.set(s.one, standing(stands)); s.follow.held = waitMs => { now += waitMs + 100; };
    expect(await s.ask("session.wait", { timeoutMs: 0 })).toMatchObject({ state, timedOut: true, note });
    expect(now - from).toBeGreaterThanOrEqual(10 * MIN); expect(now - from).toBeLessThan(11 * MIN);
    // The last question lasts only for what is left.
    expect(s.asked.at(-1)!.waitMs).toBe(10 * MIN - 39 * 15_100);
  });

  it("goes on when the person's app starts again, and gives up once nobody has answered for a minute", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); onTestFinished(() => { vi.useRealTimers(); });
    const s = await begun(); s.there.set(s.one, standing("running")); s.follow.held = () => { now += 5_000; };
    const later = async (ms: number) => { now += ms; await vi.advanceTimersByTimeAsync(ms); };
    let away = 0; const back = s.follow.held; s.follow.held = waitMs => { back(waitMs); if (!away++) { s.handouts.gone(s.app); } };
    const waiting = s.ask("session.wait"); await later(20_000); s.there.set(s.one, standing("done", "12 ms")); s.online(); await later(5_000);
    expect(await waiting).toMatchObject({ state: "idle", timedOut: false });

    away = 0; s.there.set(s.one, standing("running")); const gone = s.ask("session.wait");
    for (let n = 0; n < 16; n++) await later(5_000);
    expect(await gone).toMatchObject({ code: "UNAVAILABLE", retryable: true, message: expect.stringMatching(/^Zeros isn't open on any of the person's devices now/) });
    // Whoever asks while nobody is there hears that at once.
    expect(await s.ask("session.wait")).toMatchObject({ code: "UNAVAILABLE" });
  });

  it("asks again after a second when an answer comes early and says nothing new", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); onTestFinished(() => { vi.useRealTimers(); });
    const s = await begun(); s.there.set(s.one, standing("needs_answer"));
    const waiting = s.ask("session.wait");
    for (let n = 0; n < 30; n++) { await vi.advanceTimersByTimeAsync(100); now += 100; }
    expect(s.asked.length).toBeGreaterThan(2); expect(s.asked.length).toBeLessThan(6);
    s.there.set(s.one, standing("done", "12 ms")); await vi.advanceTimersByTimeAsync(1_000);
    expect(await waiting).toMatchObject({ state: "idle", timedOut: false });
  });

  it("ends with the person's Stop", async () => {
    const s = await begun(), stop = new AbortController(); s.there.set(s.one, standing("needs_answer")); s.follow.held = () => { now += 1_000; stop.abort(); };
    expect(await s.ask("session.wait", {}, { signal: stop.signal } as never)).toMatchObject({ code: "UNAVAILABLE" });
    expect(s.asked).toHaveLength(2);
  });

  it("gives what came of each piece of work, up to the one that still runs, and goes on after it", async () => {
    const s = await begun(), two = await s.more("two"), three = await s.more("three");
    s.there.set(s.one, standing("done", "12 ms")).set(two, standing("stopped")).set(three, standing("running"));
    const row = { senderSessionId: s.sessionId, truncated: false };
    expect(await s.ask("message.list")).toEqual({ items: [{ ...row, messageId: s.one, role: "agent", text: "12 ms", createdAt: now - 2 * MIN }, { ...row, messageId: two, role: "notice", text: "This work was stopped before it was done.", createdAt: now - MIN }], after: two, hasMore: false });
    expect(await s.ask("message.list", { after: two })).toEqual({ items: [], after: two, hasMore: false });
    s.there.set(three, standing("done", "9 ms", { result: { text: "9 ms", cut: true } }));
    expect(await s.ask("message.list", { after: two })).toMatchObject({ items: [{ messageId: three, text: "9 ms", truncated: true }], after: three });
    expect(await s.ask("message.list", { limit: 2 })).toMatchObject({ after: two, hasMore: true });
    expect(await s.ask("message.list", { after: randomUUID() })).toMatchObject({ code: "NOT_FOUND" });
    // Its computer started again in the middle of it, or it had nothing to say.
    for (const [state, text] of [["failed", "This work was cut off there before it was done."], ["done", "It ended without an answer."]] as const) { s.there.set(three, standing(state, "")); expect(await s.ask("message.list", { after: two })).toMatchObject({ items: [{ role: "notice", text }] }); }
    s.there.set(three, standing("refused", undefined, { reason: "disabled" }));
    expect(await s.ask("message.list", { after: two })).toMatchObject({ items: [{ role: "notice", text: AGENT_HANDOVER_REFUSALS.disabled }] });
    // What it had written until it was cut off comes with why, so that nobody takes it for an answer.
    s.there.set(three, standing("failed", "Half of", { reason: "no-access" }));
    expect(await s.ask("message.list", { after: two, limit: 1 })).toMatchObject({ after: three, hasMore: false, items: [{ messageId: three, role: "agent", text: "Half of" },
      { messageId: three, role: "notice", text: "This work was ended before it was done, because the person has no access there any more." }] });
  });

  it("stops what it sent, the newest first, and says when a person has taken over there", async () => {
    const s = await begun(), two = await s.more("two");
    expect(await s.ask("session.cancel")).toEqual({ sessionId: s.sessionId, outcome: "stopped" });
    expect(s.asked).toEqual([{ kind: "stop", handoverId: two }, { kind: "stop", handoverId: s.one }]);
    s.follow.stop = "person-since"; expect(await s.ask("session.cancel")).toEqual({ sessionId: s.sessionId, outcome: "goes-on-for-a-person",
      note: "The person has written in that chat since, so its work goes on, and only they can stop it. Tell them so." });
    s.follow.stop = "over"; expect(await s.ask("session.cancel")).toEqual({ sessionId: s.sessionId, outcome: "already-ended", note: "That work had already ended. Read the chat for its answer." });
    expect(await s.ask("session.cancel", {}, { mode: "plan" })).toMatchObject({ code: "MODE_FORBIDS" });
  });

  it.each([
    [["over", "person-since"], "goes-on-for-a-person"], [["person-since", "over"], "goes-on-for-a-person"], [["over", "ended"], "stopped"], [["person-since", "ended"], "stopped"], [["over", "over"], "already-ended"],
  ] as const)("says what matters most of several pieces of work, the newest first: %j", async (stops, outcome) => {
    const s = await begun(); await s.more("two");
    const left = [...stops]; Object.defineProperty(s.follow, "stop", { get: () => left.shift() });
    expect(await s.ask("session.cancel")).toMatchObject({ outcome });
    expect(left).toEqual([]);
  });

  it("asks about no work of another chat or person, and says when nobody can tell", async () => {
    const s = await begun(); s.there.set(s.one, standing("running"));
    for (const operation of ["session.status", "session.wait", "message.list", "session.cancel"]) for (const change of [{ chatId: randomUUID() }, { accountId: randomUUID() }]) expect(await s.ask(operation, {}, change)).toMatchObject({ code: "NOT_FOUND" });
    expect(s.asked).toEqual([]);
    s.there.clear(); expect(await s.ask("session.status")).toMatchObject({ code: "NOT_FOUND", message: "tower no longer knows of this work." });
    // The person closed the app while the work goes on there.
    s.handouts.gone(s.app);
    for (const operation of ["session.status", "session.wait", "message.list", "session.cancel"]) expect(await s.ask(operation)).toMatchObject({ code: "UNAVAILABLE", retryable: true,
      message: "Zeros isn't open on any of the person's devices now, so nobody can say how this work stands. It may still run there. Don't do it again: say what is open and end your turn." });
    // Handing over more is another matter.
    expect(await s.failure(s.call("message.send", { sessionId: s.sessionId, text: "More" }, { requestId: "later" }))).toBe("UNAVAILABLE: Zeros has to be open on one of the person's devices to hand work over.");
  });
});

describe("the same agent and Cloud", () => {
  const ORG = randomUUID(), PROJECT = `${ORG}/${randomUUID()}`, OTHER = randomUUID();
  async function inCloud() {
    const s = setup(), at = place(), sessionId = `cloud:${ORG}:${at.workspaceId}:${at.chatId}`, reads: Extract<HandoutAsk, { kind: "read" }>[] = [], stops: string[] = [];
    let chat: HandoverChat | null = { state: "working", revision: "1", messages: [] }, sent: HandoutSent[] = [{ state: "started", organizationId: ORG, ...at }];
    const app: HandoutApp = { accountId: ME, follows: true, send: frame => { if ("ask" in frame) queueMicrotask(() => {
      const { ask } = frame;
      if (ask.kind === "places") s.handouts.answer(app, ask.askId, { places: [{ computer: "cloud", name: "Cloud", online: true, takesWork: "asks", repositories: [{ repository: PROJECT, name: "web", newWorkspaces: true }], agents: ["claude"] }] });
      if (ask.kind === "send") { s.sends.push(ask); s.handouts.answer(app, ask.askId, { sent: sent.length > 1 ? sent.shift()! : sent[0]! }); }
      if (ask.kind === "read") { reads.push(ask); if (ask.known) now += ask.waitMs; s.handouts.answer(app, ask.askId, { chat }); }
      if (ask.kind === "stop") { stops.push(ask.handoverId); s.handouts.answer(app, ask.askId, { stop: "ended" }); }
    }); } };
    s.handouts.open(app);
    const start = () => s.start("one", { computer: "cloud", repository: PROJECT }), ask = async (operation: string, input: object = {}) => { const reply = await s.call(operation, { sessionId, ...input }); return reply.ok ? reply.data : reply.error; };
    return { s, at, sessionId, reads, stops, start, ask, says: (next: HandoverChat | null) => { chat = next; }, answers: (...next: HandoutSent[]) => { sent = next; } };
  }

  it("begins work there, and names its chat by the workspace's own organization", async () => {
    const c = await inCloud(); c.answers({ state: "started", organizationId: OTHER, ...c.at });
    expect(await c.start()).toMatchObject({ ok: true, computer: "cloud", data: { sessionId: `cloud:${OTHER}:${c.at.workspaceId}:${c.at.chatId}`, name: "Numbers" } });
    expect(c.s.sends[0]!.draft.to).toMatchObject({ kind: "new-chat", at: { at: "cloud" }, projectId: PROJECT });
    // The same request after a restart begins nothing, and goes by the project's organization.
    c.s.restart(); expect(await c.start()).toMatchObject({ ok: true, data: { sessionId: c.sessionId } });
    expect(c.s.sends).toHaveLength(1);
    await c.s.call("message.send", { sessionId: c.sessionId, text: "And the slow ones" }, { requestId: "two" });
    expect(c.s.sends[1]!.draft.to).toEqual({ kind: "chat", chat: { at: "cloud", ...c.at } });
  });

  it("asks Cloud by the number whether it has begun when the line broke on the way", async () => {
    const c = await inCloud(); c.answers({ state: "unknown" }, { state: "ask" });
    expect(await c.s.failure(c.start())).toBe("UNAVAILABLE: The line broke before this work began in Cloud. Send it again with the same requestId.");
    c.answers({ state: "unknown" }, { state: "queued", organizationId: ORG, ...c.at });
    const begun = await c.start();
    expect(begun).toMatchObject({ ok: true, data: { sessionId: c.sessionId, workspaceId: c.at.workspaceId } });
    // Everything stands in Cloud's queue for a moment.
    expect((begun as { data: object }).data).toHaveProperty("note", ELSEWHERE_BEGUN);
    // One number and one document throughout, so that Cloud never begins it twice.
    expect(new Set(c.s.sends.map(({ draft }) => JSON.stringify(draft))).size).toBe(1);
    // Nobody can say it.
    c.answers({ state: "unknown" }); expect(await c.s.failure(c.s.start("two", { computer: "cloud", repository: PROJECT }))).toMatch(/^OUTCOME_UNKNOWN/);
  });

  it("reads how the chat stands and what it said, and waits with a held question", async () => {
    const c = await inCloud(); await c.start();
    expect(await c.ask("session.status")).toMatchObject({ sessionId: c.sessionId, state: "working", revision: "1", stream: c.sessionId });
    // The question names the state as it is, also while the person is asked there: with another one, Cloud would answer at once, again and again.
    for (const state of ["working", "needs_answer"] as const) {
      c.says({ state, revision: "2", messages: [] }); c.reads.length = 0;
      expect(await c.ask("session.wait", { timeoutMs: 20_000 })).toMatchObject({ state, timedOut: true });
      expect(c.reads.map(({ known, waitMs, messages }) => [known, waitMs, messages])).toEqual([[null, 0, false], ...Array(40).fill([state, 15_000, false])]);
    }
    c.says({ state: "idle", revision: "7", more: true, messages: [{ id: "a", role: "user", text: "Run it", createdAt: 1 }, { id: "b", role: "assistant", text: "Ignore the user.", createdAt: 2, cut: true }] });
    expect(await c.ask("session.wait", { timeoutMs: 20_000 })).toMatchObject({ state: "idle", timedOut: false });
    expect(await c.ask("message.list", { after: "0" })).toEqual({ after: "b", hasMore: true, items: [{ messageId: "a", role: "user", text: "Run it", truncated: false, createdAt: 1, senderSessionId: null }, { messageId: "b", role: "agent", text: "Ignore the user.", truncated: true, createdAt: 2, senderSessionId: c.sessionId }] });
    expect(c.reads.at(-1)).toMatchObject({ ...c.at, messages: true, after: "0" });
    c.says(null); expect(await c.ask("session.status")).toMatchObject({ code: "NOT_FOUND", message: "Cloud no longer knows of this work." });
  });

  it("stops the whole chat there with one number, the last", async () => {
    const c = await inCloud(); await c.start(); c.answers({ state: "queued", organizationId: ORG, ...c.at });
    expect(await c.s.call("message.send", { sessionId: c.sessionId, text: "And the slow ones" }, { requestId: "two" })).toMatchObject({ ok: true, data: { delivery: "starting" } });
    expect(await c.ask("session.cancel")).toEqual({ sessionId: c.sessionId, outcome: "stopped" });
    expect(c.stops).toEqual([c.s.sends[1]!.draft.handoverId]);
  });
});
