import { randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { HandoutAsk, HandoutCard, HandoutDraft } from "../../../shared/agent-handout";
import type { HandoverChat, HandoverComputer, HandoverSent, HandoverStopped } from "../../../shared/agent-handover";
import type { AgentHandoverControl } from "../agent-handover-control";
import { HandoverRefused, type CloudHandovers } from "../cloud-handovers";
import { HandoutCarrier } from "../handout-carrier";

const ME = randomUUID(), LAPTOP = randomUUID(), TOWER = randomUUID(), OFFICE = randomUUID(), LAB = randomUUID(), ORG = randomUUID(), OTHER_ORG = randomUUID(), FAR = randomUUID();
const draft = (computerId: string, change: Partial<HandoutDraft> = {}): HandoutDraft => ({ handoverId: randomUUID(), beganIn: null, from: { workspaceId: randomUUID(), chatId: randomUUID(), title: null, depth: 0, mode: "ask" }, handOns: 1, personAt: 1,
  to: { kind: "new-chat", at: { at: "computer", computerId }, projectId: "web", workspace: { kind: "new", name: null, baseBranch: null }, provider: "claude", model: null, effort: null, name: null, mode: "ask" }, text: "Run the benchmarks", ...change });
const tick = () => new Promise(resolve => setImmediate(resolve));

/** LAPTOP and TOWER are the person's own, OFFICE and LAB belong to one organization, FAR to another. */
type Offers = { follows: boolean; cloud: boolean; ends: boolean; goOn: boolean } | null | undefined;
async function setup(offers: Offers = { follows: true, cloud: true, ends: true, goOn: true }) {
  const clock = { now: 1_000 };
  let person: { accountId: string } | null = { accountId: ME }, go = true, waiting: HandoutAsk[] = [];
  const owners = new Map<string, string | null>([[LAPTOP, null], [TOWER, null], [OFFICE, ORG], [LAB, ORG], [FAR, OTHER_ORG]]);
  const answers: { hostId: string; askId: string; answer: { places?: HandoverComputer[]; sent?: { state: string }; standing?: object; stop?: string | null; chat?: HandoverChat | null; away?: true } }[] = [], shown: HandoutCard[] = [], goOns: object[] = [], over: string[] = [];
  const rows = [...owners.keys()].map(hostId => ({ hostId, name: `name of ${hostId.slice(0, 4)}`, online: true, repositories: {}, labels: { web: "website" } }));
  const deliver = vi.fn(async (): Promise<HandoverSent> => ({ state: "ask", computer: "tower", repository: "website" }));
  const read = vi.fn(async (hostId: string, operation: string, _at: unknown, params: Record<string, unknown>) => {
    if (operation === "handout.answer") { answers.push({ hostId, ...params } as never); return { ok: true, result: { taken: true } }; }
    if (operation === "agent.handoverState") return { ok: true, result: { standing: { state: "running", reason: null, chat: null, result: null } } };
    if (operation === "agent.handoverStop") return { ok: true, result: { stop: "ended" } };
    return { ok: true, result: operation === "handout.open" ? { asks: waiting } : { go } };
  });
  const zeros = vi.fn(async (): Promise<ReadonlyMap<string, string | null> | undefined> => new Map(owners));
  const computers = vi.fn<AgentHandoverControl["computers"]>(async carried => rows.filter(row => !carried || carried.may(row.hostId)).map(row => ({ computer: row.hostId, name: row.name, online: true, takesWork: "asks", repositories: [], agents: [] })));
  const cloud = { entitled: true, read: vi.fn<CloudHandovers["read"]>(async () => ({ state: "idle", revision: "1", messages: [] })), stop: vi.fn<CloudHandovers["stop"]>(async (): Promise<HandoverStopped> => ({ result: "ended" })) };
  const offered = vi.fn(async (_hostId: string): Promise<Offers> => offers), dates = vi.fn(async (_hostId: string) => true), on = vi.fn(async () => true), said: string[] = [];
  const carrier = new HandoutCarrier({ hosts: { list: () => rows, read: read as never }, person: () => person, offers: offered, dates, log: line => { said.push(line); }, owners: zeros, now: () => clock.now,
    control: { deliver, computers, mayGoOn: on, carriedCloud: () => cloud.entitled ? cloud : null }, cards: { show: card => { shown.push(card); }, goOn: question => { goOns.push(question); }, over: id => { over.push(id); } } });
  const ask = async (hostId: string, what: object) => { const askId = randomUUID(); carrier.frame(hostId, { type: "handout", ask: { askId, ...what } }); await tick(); return { askId, answer: () => answers.find(row => row.askId === askId)?.answer }; };
  return { carrier, offered, dates, on, said, cloud, clock, zeros, computers, owners, rows, deliver, read, answers, shown, goOns, over, ask, wait: (asks: HandoutAsk[]) => { waiting = asks; }, refuse: () => { go = false; }, become: (next: typeof person) => { person = next; } };
}

describe("an app that carries work for another computer", () => {
  it("never answers an older computer, and carries nothing for one that Zeros doesn't name", async () => {
    const older = await setup(null); await older.carrier.connected(LAPTOP);
    await older.ask(LAPTOP, { kind: "places" }); await older.ask(LAPTOP, { kind: "send", draft: draft(TOWER) });
    expect([older.read.mock.calls, older.deliver.mock.calls]).toEqual([[], []]);
    const s = await setup(); s.owners.delete(LAPTOP); await s.carrier.connected(LAPTOP);
    expect([(await s.ask(LAPTOP, { kind: "places" })).answer(), (await s.ask(LAPTOP, { kind: "send", draft: draft(TOWER) })).answer()]).toEqual([{ unlisted: true }, { sent: { state: "elsewhere" } }]);
    expect(s.deliver).not.toHaveBeenCalled();
  });

  it("asks a computer again while its line stands, until it says whether its agents hand work on", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); onTestFinished(() => { vi.useRealTimers(); });
    const s = await setup(), opens = () => s.read.mock.calls.filter(([, operation]) => operation === "handout.open").length, answers = s.read.getMockImplementation()!;
    s.offered.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("lost"));
    s.read.mockImplementationOnce(async () => ({ ok: false, reason: "no-answer" }) as never);
    void s.carrier.connected(LAPTOP); await tick();
    expect((await s.ask(LAPTOP, { kind: "places" })).answer()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000); expect([s.offered.mock.calls.length, opens()]).toEqual([2, 0]);
    // It offers it now, but its waiting questions didn't arrive.
    await vi.advanceTimersByTimeAsync(2_000); expect([s.offered.mock.calls.length, opens()]).toEqual([3, 1]);
    await vi.advanceTimersByTimeAsync(5_000); expect([s.offered.mock.calls.length, opens()]).toEqual([4, 2]);
    expect((await s.ask(LAPTOP, { kind: "places" })).answer()!.places).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(600_000); expect(s.offered).toHaveBeenCalledTimes(4);
    const id = LAPTOP.slice(0, 8); expect(s.said).toEqual([`${id} hears later that this app carries work: what it offers couldn't be read.`, `${id} hears later that this app carries work: it didn't take it.`]);
    // After a pause the same: what was open stays open.
    s.read.mockImplementationOnce(async () => ({ ok: false, reason: "no-answer" }) as never).mockImplementation(answers);
    await s.carrier.again(LAPTOP); expect((await s.ask(LAPTOP, { kind: "places" })).answer()!.places).toHaveLength(4);
  });

  it("stops asking with the line, starts anew with the next one, and never asks an older computer twice", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); onTestFinished(() => { vi.useRealTimers(); });
    const s = await setup(); s.offered.mockResolvedValue(undefined); s.become(null);
    void s.carrier.connected(LAPTOP); await tick(); expect([s.offered.mock.calls.length, s.said]).toEqual([0, [`${LAPTOP.slice(0, 8)} hears later that this app carries work: nobody is signed in.`]]);
    s.become({ accountId: ME }); await vi.advanceTimersByTimeAsync(1_000); expect(s.offered).toHaveBeenCalledTimes(1); s.carrier.gone(LAPTOP);
    await vi.advanceTimersByTimeAsync(600_000); expect(s.offered).toHaveBeenCalledTimes(1);
    void s.carrier.connected(LAPTOP); await tick(); void s.carrier.connected(LAPTOP); await vi.advanceTimersByTimeAsync(1_000);
    expect(s.offered).toHaveBeenCalledTimes(4);
    // After 1, 2, 5 and 10 seconds, then every 30.
    s.offered.mockClear(); const at: number[] = [], from = 1; for (let second = from; second <= 80; second++) { await vi.advanceTimersByTimeAsync(1_000); if (s.offered.mock.calls.length > at.length) at.push(second); }
    expect(at).toEqual([2, 7, 17, 47, 77]);
    s.offered.mockResolvedValue(null); await vi.advanceTimersByTimeAsync(30_000); s.offered.mockClear();
    await vi.advanceTimersByTimeAsync(600_000); expect(s.offered).not.toHaveBeenCalled();
  });

  it("says once in the app's log why a computer hears of no others", async () => {
    const s = await setup(), id = LAPTOP.slice(0, 8); await s.carrier.connected(LAPTOP);
    const places = async () => { s.clock.now += 60_000; return (await s.ask(LAPTOP, { kind: "places" })).answer(); };
    s.zeros.mockRejectedValueOnce(new Error("private words")).mockResolvedValueOnce(undefined); s.owners.delete(LAPTOP);
    expect([await places(), await places(), await places(), await places()]).toEqual([{ away: true }, { away: true }, { unlisted: true }, { unlisted: true }]);
    s.owners.set(LAPTOP, null); expect((await places())!.places).toHaveLength(4);
    s.computers.mockRejectedValueOnce(new TypeError("private words")); await places();
    expect(s.said).toEqual([`${id} can't be told of other computers: Zeros' list couldn't be read.`, `${id} can't be told of other computers: Zeros' list doesn't have it.`, `${id} can't be told of other computers: TypeError.`]);
  });

  it("asks Zeros once a minute at most, however often a computer asks, and sooner only for one that is new", async () => {
    const s = await setup(); await s.carrier.connected(OFFICE);
    expect(s.zeros).not.toHaveBeenCalled();
    const many = async () => { for (let n = 0; n < 40; n++) await s.ask(OFFICE, n % 2 ? { kind: "places" } : { kind: "send", draft: draft(LAB) }); };
    await many(); s.clock.now += 59_000; await many();
    expect(s.zeros).toHaveBeenCalledTimes(1);
    s.clock.now += 1_000; await many(); expect(s.zeros).toHaveBeenCalledTimes(2);
    // Added a moment ago: nobody waits a minute for it, and nobody can ask for one that isn't there without end.
    s.owners.delete(OFFICE); s.clock.now += 60_000; await many(); expect(s.zeros).toHaveBeenCalledTimes(3);
    s.owners.set(OFFICE, ORG); s.clock.now += 10_000; s.computers.mockClear();
    expect((await s.ask(OFFICE, { kind: "places" })).answer()!.places!.map(row => row.computer)).toEqual([LAB]);
    expect([s.zeros.mock.calls.length, s.computers.mock.calls.length]).toEqual([4, 1]);
    // Several of its chats at the same moment get one answer.
    await Promise.all([s.ask(OFFICE, { kind: "places" }), s.ask(OFFICE, { kind: "places" })]);
    expect(s.computers).toHaveBeenCalledTimes(2);
    s.become({ accountId: randomUUID() }); await s.carrier.connected(OFFICE); await s.ask(OFFICE, { kind: "places" });
    expect(s.zeros).toHaveBeenCalledTimes(5);
  });

  it("goes nowhere while Zeros can't be reached, and asks again soon", async () => {
    const s = await setup(); await s.carrier.connected(LAPTOP); s.zeros.mockRejectedValue(new Error("offline"));
    const named = async () => { const answer = (await s.ask(LAPTOP, { kind: "places" })).answer()!; return answer.places?.length ?? answer; };
    // It says so. An empty list would say that there are none.
    expect([await named(), await named(), s.zeros.mock.calls.length]).toEqual([{ away: true }, { away: true }, 1]);
    s.zeros.mockResolvedValue(new Map(s.owners)); s.clock.now += 10_000;
    expect([await named(), s.zeros.mock.calls.length]).toEqual([4, 2]);
  });

  it("says at once that it can't read the list, instead of leaving that computer to wait", async () => {
    const s = await setup(); await s.carrier.connected(LAPTOP); s.computers.mockRejectedValueOnce(new Error("signed out"));
    expect((await s.ask(LAPTOP, { kind: "places" })).answer()).toEqual({ away: true });
    expect((await s.ask(LAPTOP, { kind: "places" })).answer()!.places).toHaveLength(4);
  });

  it("names every other computer to one of the person's own, and to an organization's only that organization's", async () => {
    const s = await setup(); await s.carrier.connected(LAPTOP); await s.carrier.connected(OFFICE);
    const named = async (hostId: string) => (await s.ask(hostId, { kind: "places" })).answer()!.places!.map(row => row.computer);
    expect([await named(LAPTOP), await named(OFFICE)]).toEqual([[TOWER, OFFICE, LAB, FAR], [LAB]]);
    // Zeros' list decides, and one that it doesn't name isn't there.
    s.owners.delete(LAB); s.clock.now += 60_000;
    expect(await named(OFFICE)).toEqual([]);
  });

  it("hands on what an own computer sends, with the person and that computer as this app knows them, and only says what became of it", async () => {
    const s = await setup(), work = draft(TOWER); await s.carrier.connected(LAPTOP);
    const { answer } = await s.ask(LAPTOP, { kind: "send", draft: work });
    expect(s.deliver.mock.calls).toEqual([[expect.objectContaining({ handoverId: work.handoverId, startedBy: { accountId: ME, name: null, chat: expect.objectContaining({ computerId: LAPTOP }) }, from: expect.objectContaining({ chat: expect.objectContaining({ computerId: LAPTOP, chatId: work.from.chatId }) }) }), false, { own: true }]]);
    expect(answer()).toEqual({ sent: { state: "ask" } });
    await s.carrier.connected(OFFICE); await s.ask(OFFICE, { kind: "send", draft: draft(LAB) });
    expect(s.deliver.mock.lastCall).toEqual([expect.anything(), false, { own: false }]);
  });

  it.each([["from an organization's computer to the person's own", OFFICE, TOWER], ["from one organization to another", OFFICE, FAR], ["from a computer to itself", LAPTOP, LAPTOP], ["to one that this app doesn't know", LAPTOP, randomUUID()]])("doesn't carry %s", async (_, from, to) => {
    const s = await setup(); await s.carrier.connected(from);
    expect((await s.ask(from, { kind: "send", draft: draft(to) })).answer()).toEqual({ sent: { state: "elsewhere" } });
    await s.ask(from, { kind: "card", draft: draft(to), leftMs: 1_000 });
    expect([s.deliver.mock.calls, s.shown]).toEqual([[], []]);
  });

  it("does at most sixteen things at once for one computer, and shows no card for one that is offline", async () => {
    const s = await setup(); await s.carrier.connected(LAPTOP);
    let answer!: (sent: HandoverSent) => void; s.deliver.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    for (let n = 0; n < 20; n++) void s.ask(LAPTOP, { kind: "send", draft: draft(TOWER) });
    await tick(); expect(s.deliver).toHaveBeenCalledTimes(16);
    answer({ state: "unknown" }); await tick();
    expect((await s.ask(LAPTOP, { kind: "send", draft: draft(TOWER) })).answer()).toEqual({ sent: { state: "unknown" } });
    s.rows[1]!.online = false;
    await s.ask(LAPTOP, { kind: "card", draft: draft(TOWER), leftMs: 1_000 });
    expect(s.shown).toEqual([]);
  });

  it("asks another computer how work stands, or stops it there, in the name of the line that asks and only where its work may go", async () => {
    const s = await setup(), handoverId = randomUUID(); await s.carrier.connected(LAPTOP); await s.carrier.connected(OFFICE);
    const about = async (from: string, computerId: string, what: object = { kind: "state", known: "running", waitMs: 5_000 }) => (await s.ask(from, { computerId, handoverId, ...what })).answer();
    const reads = () => s.read.mock.calls.filter(([, operation]) => operation.startsWith("agent."));
    expect([await about(LAPTOP, TOWER), await about(LAPTOP, TOWER, { kind: "stop" })]).toEqual([{ standing: { state: "running", reason: null, chat: null, result: null } }, { stop: "ended" }]);
    expect(reads()).toEqual([[TOWER, "agent.handoverState", { kind: "host", hostId: TOWER }, { handoverId, from: LAPTOP, known: "running", waitMs: 5_000 }], [TOWER, "agent.handoverStop", { kind: "host", hostId: TOWER }, { handoverId, from: LAPTOP }]]);
    s.read.mockClear();
    expect([await about(OFFICE, TOWER), await about(OFFICE, FAR), await about(LAPTOP, LAPTOP), await about(LAPTOP, randomUUID())]).toEqual(Array(4).fill({ away: true }));
    s.rows[1]!.online = false; expect(await about(LAPTOP, TOWER)).toEqual({ away: true });
    // A sender that the computer names itself doesn't exist.
    expect(await about(LAPTOP, LAB, { kind: "stop", from: OFFICE })).toBeUndefined();
    expect(reads()).toEqual([]);
  });

  it("says which work is over, wherever it went, and leaves out what it can't say now", async () => {
    const s = await setup(), other = { workspaceId: randomUUID(), chatId: randomUUID() }, cloud = { workspaceId: randomUUID(), chatId: randomUUID() }; await s.carrier.connected(LAPTOP); await s.carrier.connected(OFFICE);
    expect(s.read.mock.calls[0]).toEqual([LAPTOP, "handout.open", { kind: "host", hostId: LAPTOP }, { follows: true, ends: true, goOn: true }]);
    const states = ["running", "queued", "needs_answer", "done", "failed", "stopped", "refused", "dropped"].map(state => ({ state, id: randomUUID() })), gone = randomUUID(), work = (handoverId: string, computerId: string, chat = other) => ({ handoverId, computerId, ...chat });
    const answers = s.read.getMockImplementation()!;
    s.read.mockImplementation(async (hostId, operation, at, params) => {
      if (operation !== "agent.handoverState") return answers(hostId, operation, at, params);
      const state = states.find(row => row.id === params.handoverId)?.state;
      return { ok: true, result: { standing: state ? { state, reason: null, chat: null, result: null, ...("ends" in params && { endedAt: state === "done" ? 7 : null }) } : null } } as never;
    });
    const over = async (from: string, list: object[]) => (await s.ask(from, { kind: "over", work: list })).answer() as unknown as { over: { handoverId: string; ended: string | null; endedAt: number | null }[] };
    s.rows[3]!.online = false;
    expect(await over(LAPTOP, [...states.map(({ id }) => work(id, TOWER)), work(gone, TOWER), work(randomUUID(), LAB), work(randomUUID(), randomUUID())])).toEqual({ over: [[null, null], [null, null], [null, null], ["completed", 7], ["failed", null], ["nothing", null], ["nothing", null], ["nothing", null], ["nothing", null]]
      .map(([ended, endedAt], at) => ({ handoverId: states[at]?.id ?? gone, ended, endedAt })) });
    // An older computer takes no word that it doesn't know, and an organization's is asked for nobody else.
    s.dates.mockResolvedValue(false); s.read.mockClear(); expect(await over(LAPTOP, [work(states[3]!.id, TOWER)])).toEqual({ over: [{ handoverId: states[3]!.id, ended: "completed", endedAt: null }] });
    expect(s.read.mock.calls[0]).toEqual([TOWER, "agent.handoverState", { kind: "host", hostId: TOWER }, { handoverId: states[3]!.id, from: LAPTOP, known: null, waitMs: 0 }]);
    expect(await over(OFFICE, [work(states[3]!.id, TOWER)])).toEqual({ over: [] });
    // In Cloud, one question for each chat, and a Stop counts whatever its state says.
    const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()]; s.cloud.read.mockImplementation(async at => at.chatId === cloud.chatId ? { state: "error", revision: "1", messages: [], endedAt: 9 } : { state: "working", revision: "1", messages: [], endedAt: null, stopped: true });
    expect(await over(LAPTOP, [work(first, "cloud", cloud), work(second, "cloud", cloud), work(third, "cloud")])).toEqual({ over: [{ handoverId: first, ended: "failed", endedAt: 9 }, { handoverId: second, ended: "failed", endedAt: 9 }, { handoverId: third, ended: "nothing", endedAt: null }] });
    expect(s.cloud.read.mock.calls.map(([at, whole, by]) => [at, whole, by])).toEqual([[cloud, false, { organization: null, computer: LAPTOP }], [other, false, { organization: null, computer: LAPTOP }]]);
    s.cloud.read.mockRejectedValue(new HandoverRefused("That work isn't here.", true)); expect(await over(LAPTOP, [work(first, "cloud")])).toEqual({ over: [{ handoverId: first, ended: "nothing", endedAt: null }] });
    s.cloud.read.mockRejectedValue(new HandoverRefused("Cloud is busy right now.")); expect(await over(LAPTOP, [work(first, "cloud"), work(states[4]!.id, TOWER)])).toMatchObject({ over: [{ ended: "failed" }] });
    // Switched off, nobody looks any further.
    s.read.mockClear(); s.on.mockResolvedValue(false); expect(await over(LAPTOP, [work(states[3]!.id, TOWER)])).toEqual({ over: [], results: false }); expect(s.read.mock.calls.map(([, operation]) => operation)).toEqual(["handout.answer"]);
  });

  it("says that it can follow work only to a computer that knows of it", async () => {
    for (const follows of [true, false]) {
      const s = await setup({ follows, cloud: false, ends: false, goOn: false }); await s.carrier.connected(LAPTOP);
      expect(s.read.mock.calls[0]).toEqual([LAPTOP, "handout.open", { kind: "host", hostId: LAPTOP }, follows ? { follows: true } : {}]);
    }
  });

  it("takes no yes from the computer, and no document that names another person or computer", async () => {
    const s = await setup(), work = draft(TOWER); await s.carrier.connected(LAPTOP);
    for (const what of [{ kind: "send", draft: work, agreed: true }, { kind: "send", draft: { ...work, startedBy: { accountId: randomUUID() } } }, { kind: "send", draft: { ...work, from: { ...work.from, computerId: OFFICE } } }]) await s.ask(LAPTOP, what);
    expect(s.deliver).not.toHaveBeenCalled();
  });

  it("shows its own card, and sends exactly what it showed once that computer lets it go", async () => {
    const s = await setup(), work = draft(TOWER); await s.carrier.connected(LAPTOP);
    const { askId, answer } = await s.ask(LAPTOP, { kind: "card", draft: work, leftMs: 5_000 });
    expect(s.shown).toEqual([{ askId, hostId: LAPTOP, draft: { from: work.from, to: work.to, text: work.text }, computer: s.rows[1]!.name, repository: "website", goesOn: "computer", until: 6_000 }]);
    s.deliver.mockResolvedValue({ state: "started", workspaceId: TOWER, chatId: LAB, computer: "tower" });
    expect(await Promise.all([s.carrier.press(askId, true), s.carrier.press(askId, true)])).toEqual(["taken", "taken"]);
    await tick();
    expect(s.deliver.mock.calls).toEqual([[expect.objectContaining({ handoverId: work.handoverId, text: work.text }), true, { own: true }]]);
    expect([answer(), s.over]).toEqual([{ sent: { state: "started", workspaceId: TOWER, chatId: LAB } }, [askId]]);
  });

  it("says on the card that the chat goes on by itself only where that computer can do so, and while Zeros lets it", async () => {
    for (const [offers, on, goesOn] of [[{ follows: true, cloud: true, ends: true, goOn: true }, true, "computer"], [{ follows: true, cloud: true, ends: true, goOn: true }, false, undefined], [{ follows: true, cloud: true, ends: false, goOn: true }, true, undefined]] as const) {
      const s = await setup(offers); s.on.mockResolvedValue(on); await s.carrier.connected(LAPTOP);
      await s.ask(LAPTOP, { kind: "card", draft: draft(TOWER), leftMs: 5_000 });
      expect(s.shown.map(card => card.goesOn)).toEqual([goesOn]);
    }
  });

  it("sends nothing after a no, when that computer doesn't let it go, or when another app was first", async () => {
    const s = await setup(); await s.carrier.connected(LAPTOP);
    const card = async () => (await s.ask(LAPTOP, { kind: "card", draft: draft(TOWER), leftMs: 5_000 })).askId;
    const no = await card(); expect(await s.carrier.press(no, false)).toBe("taken");
    const settled = await card(); s.carrier.frame(LAPTOP, { type: "handout", over: settled }); expect(await s.carrier.press(settled, true)).toBe("over");
    s.refuse(); const late = await card(); expect(await s.carrier.press(late, true)).toBe("over"); await tick();
    expect([s.deliver.mock.calls, s.over]).toEqual([[], [no, settled, late]]);
  });

  it("keeps the card when no answer came, so that the person can press again", async () => {
    const s = await setup(); await s.carrier.connected(LAPTOP);
    const { askId } = await s.ask(LAPTOP, { kind: "card", draft: draft(TOWER), leftMs: 5_000 });
    s.read.mockRejectedValueOnce(new Error("no answer"));
    expect([await s.carrier.press(askId, true), s.over, s.deliver.mock.calls]).toEqual(["again", [], []]);
    expect(await s.carrier.press(askId, true)).toBe("taken"); await tick();
    expect(s.deliver).toHaveBeenCalledOnce();
  });

  it("asks again after a pause what waits, and shows a card that is there once", async () => {
    const s = await setup(); await s.carrier.connected(LAPTOP);
    const waits = { askId: randomUUID(), kind: "card" as const, draft: draft(TOWER), leftMs: 5_000 }; s.wait([waits]);
    await s.carrier.again(LAPTOP); await tick(); await s.carrier.again(LAPTOP); await tick(); await s.carrier.again(OFFICE);
    expect([s.shown.map(card => card.askId), s.over]).toEqual([[waits.askId], []]);
  });

  it("shows what already waited when it connects, eight at most, and takes the cards away with the line or the account", async () => {
    const s = await setup(); s.wait(Array.from({ length: 8 }, () => ({ askId: randomUUID(), kind: "card" as const, draft: draft(TOWER), leftMs: 5_000 })));
    await s.carrier.connected(LAPTOP); await tick();
    await s.ask(LAPTOP, { kind: "card", draft: draft(TOWER), leftMs: 5_000 });
    expect(s.shown).toHaveLength(8);
    s.carrier.gone(LAPTOP);
    expect(s.over).toEqual(s.shown.map(card => card.askId));
    await s.carrier.connected(LAPTOP); await tick(); s.become({ accountId: randomUUID() });
    await s.ask(LAPTOP, { kind: "send", draft: draft(TOWER) });
    expect(s.deliver).not.toHaveBeenCalled();
  });

  it("shows a question of that computer whether its agents may go on beside eight cards, brings back only the person's word, and hands nothing on", async () => {
    const s = await setup(), asks = () => ({ kind: "goOn", workspaceId: randomUUID(), chatId: randomUUID(), times: 50 });
    s.wait(Array.from({ length: 8 }, () => ({ askId: randomUUID(), kind: "card" as const, draft: draft(TOWER), leftMs: 5_000 }))); await s.carrier.connected(LAPTOP); await tick();
    expect(s.read.mock.calls[0]).toEqual([LAPTOP, "handout.open", { kind: "host", hostId: LAPTOP }, { follows: true, ends: true, goOn: true }]);
    const one = asks(), { askId, answer } = await s.ask(LAPTOP, one); expect(s.goOns).toEqual([{ askId, hostId: LAPTOP, workspaceId: one.workspaceId, chatId: one.chatId, times: 50 }]);
    s.carrier.frame(LAPTOP, { type: "handout", ask: { askId, ...one } }); expect(s.goOns).toHaveLength(1);
    s.read.mockRejectedValueOnce(new Error("no answer")); expect([await s.carrier.press(askId, true), s.over]).toEqual(["again", []]);
    expect([await s.carrier.press(askId, true), await s.carrier.press(askId, true), s.over]).toEqual(["taken", "over", [askId]]); await tick();
    expect(s.read.mock.calls.filter(([, operation]) => operation === "handout.press").map(([hostId, , , params]) => [hostId, params])).toEqual(Array(2).fill([LAPTOP, { askId, yes: true }]));
    expect([s.deliver.mock.calls, answer()]).toEqual([[], undefined]);
    // Another app was first, that computer takes it back, or the line ends.
    s.refuse(); const late = (await s.ask(LAPTOP, asks())).askId; expect([await s.carrier.press(late, false), await s.carrier.press((await s.ask(LAPTOP, asks())).askId, true)]).toEqual(["taken", "over"]);
    const gone = (await s.ask(LAPTOP, asks())).askId; s.carrier.frame(LAPTOP, { type: "handout", over: gone }); expect(s.over.at(-1)).toBe(gone);
    for (let i = 0; i < 10; i++) await s.ask(LAPTOP, asks()); expect([s.goOns.length, s.shown.length]).toEqual([4 + 8, 8]);
    s.carrier.gone(LAPTOP); expect(s.over).toHaveLength(4 + 16);
  });

  it("doesn't tell an older computer that it asks this", async () => {
    const s = await setup({ follows: true, cloud: true, ends: true, goOn: false }); await s.carrier.connected(LAPTOP);
    expect(s.read.mock.calls[0]![3]).toEqual({ follows: true, ends: true });
  });

  describe("to Cloud", () => {
    const project = `${ORG}/web`, chat = { workspaceId: randomUUID(), chatId: randomUUID() };
    const work = (change: Partial<HandoutDraft> = {}) => { const { to } = draft(TOWER); return draft(TOWER, { to: { ...to, at: { at: "cloud" }, projectId: project } as HandoutDraft["to"], ...change }); };
    const asks: HandoverSent = { state: "ask", computer: "Cloud", repository: "web", owner: "Acme" };

    it("names it to the person's own computer, to an organization's for that one alone, and to an older one never", async () => {
      const s = await setup(); for (const at of [LAPTOP, OFFICE]) { await s.carrier.connected(at); await s.ask(at, { kind: "places" }); }
      expect(s.computers.mock.calls.map(([carried]) => [carried!.cloud, carried!.may("cloud")])).toEqual([[{ organization: null }, true], [{ organization: ORG }, true]]);
      const older = await setup({ follows: true, cloud: false, ends: false, goOn: true }); await older.carrier.connected(LAPTOP); await older.ask(LAPTOP, { kind: "places" });
      expect(older.computers.mock.calls[0]![0]!.cloud).toBeUndefined();
      for (const what of [{ kind: "send", draft: work() }, { kind: "card", draft: work(), leftMs: 60_000 }, { kind: "stop", computerId: "cloud", handoverId: randomUUID() }, { kind: "read", ...chat, messages: true, after: null, known: null, waitMs: 0 }])
        await older.ask(LAPTOP, what);
      expect(older.answers.slice(1).map(row => row.answer)).toEqual([{ sent: { state: "elsewhere" } }, { away: true }, { away: true }]);
      expect([older.deliver.mock.calls, older.cloud.stop.mock.calls, older.cloud.read.mock.calls, older.shown]).toEqual([[], [], [], []]);
      // One that Zeros doesn't name could be anybody's.
      const unknown = await setup(); unknown.owners.delete(OFFICE); await unknown.carrier.connected(OFFICE);
      expect((await unknown.ask(OFFICE, { kind: "send", draft: work() })).answer()).toEqual({ sent: { state: "elsewhere" } });
    });

    it("asks with Zeros' names for the project and whose it is, and sends only within the asking computer's organization", async () => {
      const s = await setup(), sent = work(); await s.carrier.connected(OFFICE);
      // Nobody can allow this for good yet, whatever comes with the answer.
      s.deliver.mockResolvedValue({ ...asks, always: "web" } as never);
      const { askId } = await s.ask(OFFICE, { kind: "card", draft: sent, leftMs: 60_000 });
      expect(s.shown).toEqual([{ askId, hostId: OFFICE, draft: { from: sent.from, to: sent.to, text: sent.text }, computer: "Cloud", repository: "web", owner: "Acme", goesOn: "computer", until: 61_000 }]);
      s.deliver.mockResolvedValue({ state: "started", computer: "Cloud", organizationId: ORG, ...chat });
      expect(await s.carrier.press(askId, true)).toBe("taken"); await tick();
      expect(s.deliver.mock.calls.map(call => (call as unknown[]).slice(1))).toEqual([[false, { own: false, cloud: { organization: ORG } }], [true, { own: false, cloud: { organization: ORG } }]]);
      const [handover] = s.deliver.mock.calls[1] as unknown as [{ startedBy: object; from: object; to: object }];
      expect(handover).toMatchObject({ startedBy: { accountId: ME }, from: { chat: { at: "computer", computerId: OFFICE } }, to: { at: { at: "cloud" }, projectId: project } });
      // The chat's ID there names its organization too.
      expect(s.answers.at(-1)!.answer).toEqual({ sent: { state: "started", organizationId: ORG, ...chat } });
    });

    it("shows no card for work that Zeros refuses or that began meanwhile, and one with less in it when Zeros can't be asked", async () => {
      for (const [said, cards] of [[{ state: "refused", reason: "no-access" }, 0], [{ state: "started", computer: "Cloud", organizationId: ORG, ...chat }, 0], [{ state: "failed", message: "Cloud didn't answer." }, 1]] as const) {
        const s = await setup(); await s.carrier.connected(LAPTOP); s.deliver.mockResolvedValue(said as HandoverSent);
        await s.ask(LAPTOP, { kind: "card", draft: work(), leftMs: 60_000 });
        expect(s.shown.map(({ computer, repository }) => [computer, repository]), said.state).toEqual(Array.from({ length: cards }, () => ["Cloud", null]));
      }
    });

    it("tells how a chat there stands and what it said, for the asking computer's organization, and holds a question only as long as asked", async () => {
      const s = await setup(), read = { kind: "read", ...chat, messages: true, after: "m1", known: null, waitMs: 0 }; await s.carrier.connected(OFFICE);
      const there: HandoverChat = { state: "idle", revision: "2", messages: [{ id: "m2", role: "assistant", text: "All pass.", createdAt: 5 }] }; s.cloud.read.mockResolvedValue(there);
      expect((await s.ask(OFFICE, read)).answer()).toEqual({ chat: there });
      expect(s.cloud.read.mock.calls[0]).toEqual([chat, true, { organization: ORG, computer: OFFICE }, { after: "m1", signal: expect.any(AbortSignal) }]);
      s.cloud.read.mockImplementation((_at, _whole, _by, { signal } = {}) => new Promise((_, reject) => { signal!.addEventListener("abort", () => reject(new Error("over"))); }));
      const held = await s.ask(OFFICE, { ...read, messages: false, after: null, known: "working", waitMs: 20 });
      expect(s.cloud.read.mock.calls.at(-1)![3]).toMatchObject({ known: "working" });
      await vi.waitFor(() => expect(held.answer()).toEqual({ chat: { state: "working", revision: "", messages: [] } }));
      s.cloud.read.mockRejectedValue(new HandoverRefused("That work isn't here.", true)); expect((await s.ask(OFFICE, read)).answer()).toEqual({ chat: null });
      s.cloud.read.mockRejectedValue(new HandoverRefused("Cloud is busy right now.")); expect((await s.ask(OFFICE, read)).answer()).toEqual({ away: true });
    });

    it("brings only as much of a chat as one answer may, and says that there is more", async () => {
      const s = await setup(); await s.carrier.connected(LAPTOP);
      const long = (id: string, length: number) => ({ id, role: "assistant" as const, text: "a".repeat(length), createdAt: 1 });
      s.cloud.read.mockResolvedValue({ state: "idle", revision: "9", messages: [long("a", 100_000), ...["b", "c", "d", "e"].map(id => long(id, 60_000))] });
      const { chat: told } = (await s.ask(LAPTOP, { kind: "read", ...chat, messages: true, after: null, known: null, waitMs: 0 })).answer()!;
      expect([told!.more, told!.messages.map(({ id, text, cut }) => [id, text.length, cut])]).toEqual([true, [["a", 65_536, true], ["b", 60_000, undefined], ["c", 60_000, undefined], ["d", 60_000, undefined]]]);
    });

    it("stops work there by its number, and never claims an end that nobody confirmed", async () => {
      const s = await setup(), handoverId = randomUUID(), stop = async () => (await s.ask(OFFICE, { kind: "stop", computerId: "cloud", handoverId })).answer(); await s.carrier.connected(OFFICE);
      s.cloud.stop.mockResolvedValueOnce({ result: "person-since" }); expect(await stop()).toEqual({ stop: "person-since" });
      expect(s.cloud.stop.mock.calls[0]).toEqual([handoverId, { organization: ORG, computer: OFFICE }]);
      s.cloud.stop.mockRejectedValueOnce(new HandoverRefused("That work isn't here.", true)); expect(await stop()).toEqual({ stop: null });
      s.cloud.stop.mockRejectedValueOnce(new HandoverRefused("Cloud didn't answer. The work there may still be running.")); expect(await stop()).toEqual({ away: true });
      s.cloud.entitled = false; expect(await stop()).toEqual({ away: true });
    });
  });
});
