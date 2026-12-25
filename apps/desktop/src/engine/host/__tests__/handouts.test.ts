import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HANDED_WORK_READS, HANDOUT_LIMITS, HANDOUT_READS, HandoutDraftSchema, HandoutFrameSchema, handoutHandover, type HandoutAsk, type HandoutDraft, type HandoutFrame, type HandoutPlaces, type HandoutSent } from "../../../../shared/agent-handout";
import { HostHandouts, type HandoutApp } from "../handouts";

const ME = randomUUID(), OTHER = randomUUID(), TOWER = randomUUID(), OFFICE = randomUUID(), HERE = randomUUID(), MIN = 60_000;
const draft = (change: Partial<HandoutDraft> = {}): HandoutDraft => HandoutDraftSchema.parse({
  handoverId: randomUUID(), beganIn: null, from: { workspaceId: randomUUID(), chatId: randomUUID(), title: "Benchmarks", depth: 1, mode: "ask" }, handOns: 2, personAt: 1_000,
  to: { kind: "new-chat", at: { at: "computer", computerId: TOWER }, projectId: "web", workspace: { kind: "new", name: null, baseBranch: null }, provider: "claude", model: null, effort: null, name: null, mode: "ask" },
  text: "Run the benchmarks", ...change });
const begun: HandoutSent = { state: "started", workspaceId: randomUUID(), chatId: randomUUID() };
const row = (computer: string, online = true) => ({ computer, name: computer.slice(0, 4), online, takesWork: "asks" as const, repositories: [], agents: [] });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function open(host: HostHandouts, reaches: ReturnType<typeof row>[] | null, accountId = ME, follows = false) {
  const frames: HandoutFrame[] = [];
  const app: HandoutApp = { accountId, follows, send(frame) {
    frames.push(HandoutFrameSchema.parse(frame));
    if (reaches && "ask" in frame && frame.ask.kind === "places") queueMicrotask(() => host.answer(app, frame.ask.askId, { places: reaches }));
  } };
  const waiting = host.open(app), asks = (kind: HandoutAsk["kind"]) => frames.flatMap(frame => "ask" in frame && frame.ask.kind === kind ? [frame.ask] : []);
  return { app, frames, waiting, asks, over: () => frames.flatMap(frame => "over" in frame ? [frame.over] : []),
    sent: (sent: HandoutSent, at = -1) => host.answer(app, asks("send").at(at)!.askId, { sent }), card: () => asks("card").at(-1), gone: () => host.gone(app),
    press: (yes = true) => host.press(app, asks("card").at(-1)!.askId, yes), after: (sent: HandoutSent) => host.answer(app, asks("card").at(-1)!.askId, { sent }) };
}

it("only hears again what waits when it opens on the same line once more: what it carries goes on", async () => {
  const host = new HostHandouts(), mac = open(host, [row(TOWER)]), done = host.send(ME, draft(), () => true); await settle();
  mac.sent({ state: "ask" }); await settle();
  expect(host.open(mac.app)).toMatchObject([{ askId: mac.card()!.askId, kind: "card" }]);
  mac.press(); expect(host.open(mac.app)).toEqual([]);
  mac.after(begun); expect(await done).toEqual(begun);
});

it("asks in eight chats of one person at once whether agents may go on, in the next once one is settled, and says it to an app that opens later", () => {
  const host = new HostHandouts(), chats = Array.from({ length: 9 }, () => ({ chatId: randomUUID(), workspaceId: randomUUID(), accountId: ME, times: 50 })), theirs = { ...chats[0]!, accountId: OTHER }, said = vi.fn(() => true);
  const app = (accountId = ME) => { const heard: HandoutFrame[] = [], self: HandoutApp = { accountId, goOn: () => true, send: frame => { heard.push(HandoutFrameSchema.parse(frame)); } }; return { self, heard, asks: HANDOUT_READS["handout.open"].result.parse({ asks: host.open(self) }).asks }; };
  const first = app(); host.goOn([...chats, theirs], said); host.goOn([...chats, theirs], said); const later = app();
  const asked = first.heard.flatMap(frame => "ask" in frame && frame.ask.kind === "goOn" ? [frame.ask] : []); expect([first.asks, asked.map(({ chatId }) => chatId), later.asks]).toEqual([[], chats.slice(0, 8).map(({ chatId }) => chatId), asked]);
  expect(app(OTHER).asks).toMatchObject([{ kind: "goOn", chatId: theirs.chatId }]); expect([host.press(later.self, asked[2]!.askId, false), said.mock.calls]).toEqual([false, [[chats[2], false]]]);
  host.goOn([...chats.filter((_, n) => n !== 2), theirs], said); expect(later.heard).toMatchObject([{ over: asked[2]!.askId }, { ask: { chatId: chats[8]!.chatId } }]);
});

describe("work that has gone to another computer", () => {
  const WORK = randomUUID(), done = { state: "done" as const, reason: null, chat: null, result: { text: "12 ms", cut: false } };

  it("asks one app that can say it, and the next when that one can't reach it any more or its line breaks", async () => {
    const host = new HostHandouts(), older = open(host, [row(TOWER)]), apps = [1, 2, 3].map(() => open(host, [row(TOWER)], ME, true)), theirs = open(host, [row(TOWER)], OTHER, true);
    const news = host.state(ME, TOWER, WORK, "running", 9_000); await settle();
    const [ask] = apps[2]!.asks("state"); expect(ask).toEqual({ askId: expect.any(String), kind: "state", computerId: TOWER, handoverId: WORK, known: "running", waitMs: 9_000 });
    host.answer(apps[2]!.app, ask!.askId, { away: true }); await settle();
    apps[1]!.gone(); await settle();
    host.answer(apps[0]!.app, apps[0]!.asks("state")[0]!.askId, { standing: done });
    expect(await news).toEqual({ state: "told", told: done });
    expect([older, theirs].map(app => app.asks("state"))).toEqual([[], []]);
    const stop = host.stop(ME, TOWER, WORK); await settle();
    host.answer(apps[2]!.app, apps[2]!.asks("stop")[0]!.askId, { stop: "ended" });
    expect(await stop).toEqual({ state: "told", told: "ended" });
  });

  it("says why nobody can tell", async () => {
    const host = new HostHandouts(), ask = async () => { const news = host.state(ME, TOWER, WORK, null, 0); await settle(HANDOUT_LIMITS.aboutMs); return (await news).state; };
    expect(await ask()).toBe("no-app");
    open(host, [row(OFFICE)], ME, true); expect(await ask()).toBe("not-there");
    open(host, [row(TOWER)]); expect(await ask()).toBe("outdated");
    open(host, [row(TOWER)], ME, true); expect(await ask()).toBe("unknown");
  });
});

it("still knows how work stands when a newer computer gives a reason that this one doesn't know", () => {
  const standing = (reason: unknown) => HANDED_WORK_READS["agent.handoverState"].result.safeParse({ standing: { state: "failed", reason, chat: null, result: { text: "Half", cut: false } } });
  expect([standing("no-access"), standing("newer")]).toMatchObject([{ success: true, data: { standing: { reason: "no-access" } } }, { success: true, data: { standing: { state: "failed", reason: null, result: { text: "Half" } } } }]);
});

describe("the document that apps build from a computer's draft", () => {
  it("names the person and the computer that the app knows, and is the same from each app", () => {
    const work = draft(), one = handoutHandover(work, ME, HERE)!;
    expect(one).toMatchObject({ handoverId: work.handoverId, startedBy: { accountId: ME, name: null, chat: { at: "computer", computerId: HERE, chatId: work.from.chatId } }, from: { chat: { computerId: HERE }, depth: 1 } });
    expect(handoutHandover(work, ME, HERE)).toEqual(one);
    const lead = { at: "cloud" as const, workspaceId: randomUUID(), chatId: "lead" };
    expect(handoutHandover(draft({ beganIn: lead }), ME, HERE)?.startedBy.chat).toEqual(lead);
  });

  it.each([["a person", { startedBy: { accountId: OTHER } }], ["a computer", { from: { ...draft().from, computerId: OTHER } }], ["a yes", { agreed: true }]])("has no place for %s", (_, more) => {
    expect(HandoutDraftSchema.safeParse({ ...draft(), ...more }).success).toBe(false);
    expect(HANDOUT_READS["handout.answer"].params.safeParse({ askId: randomUUID(), answer: { sent: { state: "ask" } }, ...more }).success).toBe(false);
  });
});

describe("what a computer asks of its person's apps", () => {
  it("puts together what each app reaches, without waiting long for a slow one, and never asks another person's", async () => {
    const host = new HostHandouts();
    expect(await host.places(ME)).toBeNull();
    open(host, [row(TOWER), row(OFFICE, false)]); open(host, [row(OFFICE)]); const slow = open(host, null), theirs = open(host, [row(HERE)], OTHER);
    const places = host.places(ME); await settle(HANDOUT_LIMITS.restMs);
    expect((await places as HandoutPlaces).map(({ computer, online }) => [computer, online])).toEqual([[TOWER, true], [OFFICE, true]]);
    expect([slow.asks("places").length, theirs.frames]).toEqual([1, []]);
  });

  it("waits for an app that takes its time, and never takes silence for an empty list", async () => {
    const host = new HostHandouts(), slow = open(host, null), listed = host.places(ME), sent = host.send(ME, draft(), () => true);
    await settle(5_500);
    for (const { askId } of slow.asks("places")) host.answer(slow.app, askId, { places: [row(TOWER)] });
    await settle(); expect(await listed).toEqual([row(TOWER)]);
    slow.sent(begun); expect(await sent).toEqual(begun);

    const alone = new HostHandouts(), silent = open(alone, null), again = [alone.places(ME), alone.send(ME, draft(), () => true)];
    await settle(HANDOUT_LIMITS.placesMs - 1); expect(silent.asks("places")).toHaveLength(2);
    await settle(1); expect(await Promise.all(again)).toEqual(["silent", { state: "silent" }]);
    // It says itself that it can't tell, and another one that knows of nothing doesn't speak for it.
    const other = alone.places(ME); alone.answer(silent.app, silent.asks("places").at(-1)!.askId, { away: true }); expect(await other).toBe("silent");
    // Its line breaks while it is asked.
    const broken = new HostHandouts(), lost = open(broken, null), during = broken.places(ME); lost.gone(); expect(await during).toBe("silent");
    const unlisted = new HostHandouts(), told = open(unlisted, null), asked = unlisted.places(ME), work = unlisted.send(ME, draft(), () => true);
    for (const { askId } of told.asks("places")) unlisted.answer(told.app, askId, { unlisted: true });
    expect([await asked, await work]).toEqual(["unlisted", { state: "unlisted" }]);
    // Another app that couldn't say it leaves it open, and one that reaches a computer counts more.
    open(unlisted, null); const mixed = unlisted.places(ME); unlisted.answer(told.app, told.asks("places").at(-1)!.askId, { unlisted: true }); await settle(HANDOUT_LIMITS.placesMs); expect(await mixed).toBe("silent");
    open(alone, []); const both = alone.places(ME); await settle(HANDOUT_LIMITS.restMs); expect(await both).toBe("silent");
    silent.gone(); expect(await alone.places(ME)).toEqual([]);
  });

  it("gives work to one app that reaches the computer, and tells what became of it", async () => {
    const host = new HostHandouts(), wrong = open(host, [row(OFFICE)]), right = open(host, [row(TOWER)]), work = draft();
    const done = host.send(ME, work, () => true); await settle();
    expect([wrong.asks("send"), right.asks("send").map(ask => ask.kind === "send" && ask.draft)]).toEqual([[], [work]]);
    // Another app can't answer for it, and the right one only once.
    expect([host.answer(wrong.app, right.asks("send")[0]!.askId, { sent: begun }), right.sent(begun), right.sent(begun)]).toEqual([false, true, false]);
    expect(await done).toEqual(begun);
  });

  it("says plainly when no app is open, and when none of them reaches that computer", async () => {
    const host = new HostHandouts();
    expect(await host.send(ME, draft(), () => true)).toEqual({ state: "no-app" });
    open(host, [row(OFFICE), row(TOWER, false)]);
    const done = host.send(ME, draft(), () => true); await settle();
    expect(await done).toEqual({ state: "not-there" });
  });

  it("gives the same number to the next app when a line breaks or an app was wrong, and says that it may have begun when none is left", async () => {
    const host = new HostHandouts(), first = open(host, [row(TOWER)]), second = open(host, [row(TOWER)]), third = open(host, [row(TOWER)]), work = draft();
    const done = host.send(ME, work, () => true); await settle();
    third.gone(); await settle(); second.sent({ state: "elsewhere" }); await settle();
    expect([first, second, third].map(app => app.asks("send").map(ask => ask.kind === "send" && ask.draft.handoverId))).toEqual(Array(3).fill([work.handoverId]));
    first.gone(); await settle();
    expect(await done).toEqual({ state: "unknown" });
  });

  it("shows a card in each app that reaches the computer, also in one that opens later, and lets one of them go", async () => {
    const host = new HostHandouts(), phone = open(host, [row(TOWER)]), mac = open(host, [row(TOWER)]), blind = open(host, [row(OFFICE)]), work = draft();
    const done = host.send(ME, work, () => true); await settle(); mac.sent({ state: "ask" }); await settle(5 * MIN);
    const late = open(host, [row(TOWER)]), stranger = open(host, [row(TOWER)], OTHER);
    expect([phone.card(), mac.card(), blind.card()]).toMatchObject([{ draft: work, leftMs: 30 * MIN }, { draft: work }, undefined]);
    expect([late.waiting, stranger.waiting]).toEqual([[{ ...phone.card(), leftMs: 25 * MIN }], []]);
    expect(host.press(stranger.app, phone.card()!.askId, true)).toBe(false);
    expect([host.asks(work.from.chatId), host.asks("another chat")]).toEqual([true, false]);
    expect([phone.press(), mac.press(), host.asks(work.from.chatId)]).toEqual([true, false, false]);
    expect([phone.over(), mac.over(), late.over()]).toEqual(Array(3).fill([phone.card()!.askId]));
    expect([mac.after(begun), phone.after(begun)]).toEqual([false, true]);
    expect(await done).toEqual(begun);
  });

  it("keeps the card while no app is open", async () => {
    const host = new HostHandouts(), first = open(host, [row(TOWER)]), done = host.send(ME, draft(), () => true); await settle();
    first.sent({ state: "ask" }); await settle(); first.gone(); await settle(MIN);
    const next = open(host, null);
    expect(next.waiting).toHaveLength(1);
    expect(host.press(next.app, next.waiting[0]!.askId, false)).toBe(false);
    expect(await done).toEqual({ state: "declined" });
  });

  it.each([["the turn has ended meanwhile", "ended"], ["the app is gone after the yes", "unknown"], ["the other computer asks once more", "asks-again"], ["nobody answers for half an hour", "no-answer"]])("starts nothing by itself when %s", async (_, state) => {
    let runs = true;
    const host = new HostHandouts(), app = open(host, [row(TOWER)]), done = host.send(ME, draft(), () => runs); await settle();
    app.sent({ state: "ask" }); await settle();
    if (state === "ended") { runs = false; expect(app.press()).toBe(false); }
    if (state === "unknown") { expect(app.press()).toBe(true); app.gone(); }
    if (state === "asks-again") { expect(app.press()).toBe(true); app.after({ state: "ask" }); }
    if (state === "no-answer") await settle(30 * MIN);
    expect([await done, app.over().length, app.press()]).toEqual([{ state }, 1, false]);
  });

  it("asks no app once the turn is over, and names no card whose time ran out while this computer slept", async () => {
    let now = 0;
    const host = new HostHandouts(() => now), app = open(host, [row(TOWER)]);
    const late = host.send(ME, draft(), () => false); await settle();
    expect([await late, app.asks("send")]).toEqual([{ state: "ended" }, []]);
    void host.send(ME, draft(), () => true); await settle(); app.sent({ state: "ask" }); await settle();
    now = HANDOUT_LIMITS.cardMs - 1; expect(open(host, null).waiting).toMatchObject([{ leftMs: 1 }]);
    now += 1; expect(open(host, null).waiting).toEqual([]);
  });

  it("takes the card away when the turn ends", async () => {
    const host = new HostHandouts(), app = open(host, [row(TOWER)]), stop = new AbortController(), done = host.send(ME, draft(), () => true, stop.signal); await settle();
    app.sent({ state: "ask" }); await settle(); stop.abort();
    expect([await done, app.over()]).toEqual([{ state: "ended" }, [app.card()!.askId]]);
  });

  it("lets eight wait for one person, also of nine at the same moment, and goes on after one is settled", async () => {
    const host = new HostHandouts(), app = open(host, [row(TOWER)]); open(host, [row(TOWER)], OTHER);
    const all = Array.from({ length: 9 }, () => host.send(ME, draft(), () => true)); await settle();
    expect(await all[8]).toEqual({ state: "full" });
    for (let at = 0; at < 8; at++) app.sent({ state: "ask" }, at);
    await settle();
    expect(app.asks("card")).toHaveLength(8);
    app.press(false); await settle();
    void host.send(ME, draft(), () => true); void host.send(OTHER, draft(), () => true); await settle();
    expect(app.asks("send")).toHaveLength(9);
  });
});
