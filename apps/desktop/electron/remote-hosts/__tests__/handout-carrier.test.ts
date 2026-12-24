import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { HandoutAsk, HandoutCard, HandoutDraft } from "../../../shared/agent-handout";
import type { HandoverComputer, HandoverSent } from "../../../shared/agent-handover";
import type { AgentHandoverControl } from "../agent-handover-control";
import { HandoutCarrier } from "../handout-carrier";

const ME = randomUUID(), LAPTOP = randomUUID(), TOWER = randomUUID(), OFFICE = randomUUID(), LAB = randomUUID(), ORG = randomUUID(), OTHER_ORG = randomUUID(), FAR = randomUUID();
const draft = (computerId: string, change: Partial<HandoutDraft> = {}): HandoutDraft => ({ handoverId: randomUUID(), beganIn: null, from: { workspaceId: randomUUID(), chatId: randomUUID(), title: null, depth: 0, mode: "ask" }, handOns: 1, personAt: 1,
  to: { kind: "new-chat", at: { at: "computer", computerId }, projectId: "web", workspace: { kind: "new", name: null, baseBranch: null }, provider: "claude", model: null, effort: null, name: null, mode: "ask" }, text: "Run the benchmarks", ...change });
const tick = () => new Promise(resolve => setImmediate(resolve));

/** LAPTOP and TOWER are the person's own, OFFICE and LAB belong to one organization, FAR to another. */
async function setup(offers: { follows: boolean } | null = { follows: true }) {
  const clock = { now: 1_000 };
  let person: { accountId: string } | null = { accountId: ME }, go = true, waiting: HandoutAsk[] = [];
  const owners = new Map<string, string | null>([[LAPTOP, null], [TOWER, null], [OFFICE, ORG], [LAB, ORG], [FAR, OTHER_ORG]]);
  const answers: { hostId: string; askId: string; answer: { places?: HandoverComputer[]; sent?: { state: string }; standing?: object; stop?: string; away?: true } }[] = [], shown: HandoutCard[] = [], over: string[] = [];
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
  const carrier = new HandoutCarrier({ hosts: { list: () => rows, read: read as never }, person: () => person, offers: async () => offers, owners: zeros, now: () => clock.now,
    control: { deliver, computers }, cards: { show: card => { shown.push(card); }, over: id => { over.push(id); } } });
  const ask = async (hostId: string, what: object) => { const askId = randomUUID(); carrier.frame(hostId, { type: "handout", ask: { askId, ...what } }); await tick(); return { askId, answer: () => answers.find(row => row.askId === askId)?.answer }; };
  return { carrier, clock, zeros, computers, owners, rows, deliver, read, answers, shown, over, ask, wait: (asks: HandoutAsk[]) => { waiting = asks; }, refuse: () => { go = false; }, become: (next: typeof person) => { person = next; } };
}

describe("an app that carries work for another computer", () => {
  it("never answers an older computer, and carries nothing for one that Zeros doesn't name", async () => {
    const older = await setup(null); await older.carrier.connected(LAPTOP);
    await older.ask(LAPTOP, { kind: "places" }); await older.ask(LAPTOP, { kind: "send", draft: draft(TOWER) });
    expect([older.read.mock.calls, older.deliver.mock.calls]).toEqual([[], []]);
    const s = await setup(); s.owners.delete(LAPTOP); await s.carrier.connected(LAPTOP);
    expect([(await s.ask(LAPTOP, { kind: "places" })).answer(), (await s.ask(LAPTOP, { kind: "send", draft: draft(TOWER) })).answer()]).toEqual([{ places: [] }, { sent: { state: "elsewhere" } }]);
    expect(s.deliver).not.toHaveBeenCalled();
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
    const named = async () => (await s.ask(LAPTOP, { kind: "places" })).answer()!.places!.length;
    expect([await named(), await named(), s.zeros.mock.calls.length]).toEqual([0, 0, 1]);
    s.zeros.mockResolvedValue(new Map(s.owners)); s.clock.now += 10_000;
    expect([await named(), s.zeros.mock.calls.length]).toEqual([4, 2]);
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

  it("says that it can follow work only to a computer that knows of it", async () => {
    for (const follows of [true, false]) {
      const s = await setup({ follows }); await s.carrier.connected(LAPTOP);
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
    expect(s.shown).toEqual([{ askId, hostId: LAPTOP, draft: { from: work.from, to: work.to, text: work.text }, computer: s.rows[1]!.name, repository: "website", until: 6_000 }]);
    s.deliver.mockResolvedValue({ state: "started", workspaceId: TOWER, chatId: LAB, computer: "tower" });
    expect(await Promise.all([s.carrier.press(askId, true), s.carrier.press(askId, true)])).toEqual(["taken", "taken"]);
    await tick();
    expect(s.deliver.mock.calls).toEqual([[expect.objectContaining({ handoverId: work.handoverId, text: work.text }), true, { own: true }]]);
    expect([answer(), s.over]).toEqual([{ sent: { state: "started", workspaceId: TOWER, chatId: LAB } }, [askId]]);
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
});
