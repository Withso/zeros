import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentHandover } from "@zeros/protocol/agent-handover";
import { AGENT_HANDOVER_SERVER_LIMITS, agentHandoverAnswerMessage, type AgentHandoverAnswer, type AgentHandoverReport } from "@zeros/protocol/agent-handover-server";
import type { RemoteGrant } from "@zeros/protocol/remote-host";
import { generateDeviceKey } from "../device-keys";
import { askHandoversAt, HandoverRequests, HandoversNotAnswered, type AskHandovers } from "../handover-requests";
import { hostMigrations } from "../host-db";
import { handoverEnd, type HandoverCutOff, type HandoverStanding } from "../handovers";
import { ServerHandovers } from "../server-handovers";

const HOUR = 60 * 60_000;
const standing = (state: HandoverStanding["state"], chat: HandoverStanding["chat"], more: Partial<HandoverStanding> = {}): HandoverStanding =>
  ({ state, reason: null, chat, result: null, personSince: false, senderStopped: false, endedAt: null, ...more });

/**
 * One computer's record of handed over work, with an adapter that asks first and starts after a yes from its one app. `take`
 * also waits for what runs beside the questions; a yes waits for `hold` while it is set, and finds that the work has `ended`.
 */
function computer() {
  const db = new Database(":memory:");
  onTestFinished(() => { db.close(); });
  db.exec(hostMigrations().find(migration => migration.version === 28)!.sql);
  const hostId = randomUUID(), key = generateDeviceKey().signer, started: string[] = [];
  const state: { knowsPeople: boolean; now: number; hold: Promise<void> | null; ended: HandoverStanding | null; work: Map<string, HandoverStanding> } = { knowsPeople: true, now: Date.now(), hold: null, ended: null, work: new Map() };
  const grant: RemoteGrant = { hostId, profileId: randomUUID(), controllerId: randomUUID(), epoch: 1, repositories: { web: ["run-agent"] }, issuedAt: 1 };
  const inbox = new ServerHandovers(db, {
    adapter: {
      handoverApp: () => ({ hostId, profileId: grant.profileId, controllerId: grant.controllerId, grantEpoch: 1 }),
      mayAnswerHandover: app => app.controllerId === grant.controllerId, knowsPeople: () => state.knowsPeople,
      passedOn: async (_operationId, handover, _app, agreed) => {
        if (!agreed) return { state: "ask" };
        await state.hold;
        if (stopped.has(handover.handoverId)) return { state: "unavailable" };
        if (state.ended) return state.work.set(handover.handoverId, state.ended), { state: "dropped", ...state.ended.chat! };
        started.push(handover.handoverId);
        state.work.set(handover.handoverId, standing("running", { workspaceId: "there", chatId: handover.handoverId }));
        return { state: "started", workspaceId: "there", chatId: handover.handoverId };
      },
      handoverStanding: handoverId => state.work.get(handoverId) ?? null,
      stopHandover: async handoverId => {
        const now = state.work.get(handoverId);
        if (!now) return stopped.add(handoverId), { stop: "ended", standing: null };
        return now.personSince ? { stop: "person-since", standing: now } : { stop: "ended", standing: { ...now, state: "stopped", senderStopped: true } };
      },
      handoverRepositories: async () => ({ disabled: false, repositories: [], agents: [] }),
    },
    controllers: {
      byDeviceKey: deviceKey => deviceKey === key.publicKey ? { controllerId: grant.controllerId } as never : undefined,
      grant: id => id === grant.controllerId ? grant : undefined,
      activeControllerIds: () => [grant.controllerId],
    },
  }, () => state.now), stopped = new Set<string>();
  const take = async (items: unknown[], ending?: () => boolean) => {
    const changed = await inbox.take(items, ending);
    await Promise.all((inbox as unknown as { working: Map<string, Promise<void>> }).working.values());
    return changed;
  };
  const handover = (): AgentHandover => {
    const cloud = { at: "cloud" as const, workspaceId: randomUUID(), chatId: "lead" };
    return {
      version: 1, handoverId: randomUUID(), sentBy: "agent", startedBy: { accountId: randomUUID(), name: null, chat: cloud },
      from: { chat: cloud, title: "Benchmarks", depth: 0, mode: "ask" }, handOns: 1, personAt: Date.now(),
      to: { kind: "chat", chat: { at: "computer", computerId: hostId, workspaceId: "there", chatId: "chat" } }, text: "Run the benchmarks",
    };
  };
  const yes = (work: AgentHandover, challenge: string, signer = key, signedAt = Date.now()): AgentHandoverAnswer => {
    const said = { decision: "yes" as const, challenge, signedAt, deviceKey: signer.publicKey };
    return { ...said, signature: signer.sign(agentHandoverAnswerMessage(said, work)) };
  };
  const last = (handoverId: string) => inbox.unsent().filter(report => report.kind === "handover" && report.handoverId === handoverId).at(-1) as Extract<AgentHandoverReport, { kind: "handover" }> | undefined;
  return { inbox, take, key, started, handover, yes, last, state, db };
}

describe("work handed over to two computers at once", () => {
  it("asks on each with its own number, and takes on each only the yes meant for it", async () => {
    const one = computer(), two = computer(), first = one.handover(), second = two.handover();
    await Promise.all([one.take([{ kind: "handover", handover: first, leftMs: HOUR / 4 }]), two.take([{ kind: "handover", handover: second, leftMs: HOUR / 4 }])]);
    const [mine, theirs] = [one.last(first.handoverId)!.challenge!, two.last(second.handoverId)!.challenge!];
    expect([one.last(first.handoverId)!.state, two.last(second.handoverId)!.state, mine === theirs]).toEqual(["asking", "asking", false]);
    // Each computer's yes, offered to the other: one doesn't know that work, and the other refuses a key it never paired.
    await two.take([{ kind: "answer", handover: first, answer: one.yes(first, mine) }]);
    expect(two.inbox.unsent().at(-1)).toEqual({ kind: "unknown", handoverId: first.handoverId });
    await one.take([{ kind: "answer", handover: first, answer: one.yes(first, theirs) }]);
    expect(one.last(first.handoverId)).toMatchObject({ counter: 2, state: "asking", challenge: mine, refusedAnswer: { reason: "signature" } });
    await one.take([{ kind: "answer", handover: first, answer: two.yes(first, mine, two.key) }]);
    expect(one.last(first.handoverId)).toMatchObject({ counter: 3, state: "asking", challenge: mine, refusedAnswer: { reason: "app" } });
    await Promise.all([one.take([{ kind: "answer", handover: first, answer: one.yes(first, mine) }]), two.take([{ kind: "answer", handover: second, answer: two.yes(second, theirs) }])]);
    expect([one.started, two.started]).toEqual([[first.handoverId], [second.handoverId]]);
  });

  it("starts work once when two yeses arrive together", async () => {
    const one = computer(), work = one.handover();
    await one.take([{ kind: "handover", handover: work, leftMs: HOUR / 4 }]);
    const challenge = one.last(work.handoverId)!.challenge!, now = Date.now();
    await one.take([{ kind: "answer", handover: work, answer: one.yes(work, challenge, one.key, now) }, { kind: "answer", handover: work, answer: one.yes(work, challenge, one.key, now + 1) }]);
    expect([one.started, one.last(work.handoverId)!.state]).toEqual([[work.handoverId], "running"]);
  });
});

describe("what becomes of handed over work, and its sender's stop", () => {
  it("ends at once what is stopped while its yes is being taken, and that yes then starts nothing", async () => {
    const one = computer(), work = one.handover();
    await one.take([{ kind: "handover", handover: work, leftMs: HOUR / 4 }]);
    let release!: () => void;
    one.state.hold = new Promise(resolve => { release = resolve; });
    expect(await one.inbox.take([{ kind: "answer", handover: work, answer: one.yes(work, one.last(work.handoverId)!.challenge!) }])).toBe(false);
    expect(one.inbox.busy()).toBe(true);
    await one.inbox.take([{ kind: "stop", handoverId: work.handoverId }]);
    await vi.waitFor(() => expect(one.last(work.handoverId)).toMatchObject({ counter: 2, state: "stopped", chat: null, stop: "ended" }));
    release();
    await one.take([]);
    expect([one.started, one.last(work.handoverId)!.counter, one.inbox.busy()]).toEqual([[], 2, false]);
  });

  it("doesn't end a question as late while a yes that came in time is taken", async () => {
    const one = computer(), work = one.handover();
    await one.take([{ kind: "handover", handover: work, leftMs: HOUR / 4 }]);
    let release!: () => void;
    one.state.hold = new Promise(resolve => { release = resolve; });
    await one.inbox.take([{ kind: "answer", handover: work, answer: one.yes(work, one.last(work.handoverId)!.challenge!) }]);
    one.state.now += HOUR;
    expect([one.inbox.expire(), one.last(work.handoverId)!.state]).toEqual([false, "asking"]);
    release();
    await one.take([]);
    expect(one.last(work.handoverId)).toMatchObject({ counter: 2, state: "running" });
  });

  it("reports where begun work stands as it changes, its last answer cut to the limit, and that a person wrote since", async () => {
    const one = computer(), work = one.handover(), chat = { workspaceId: "there", chatId: work.handoverId };
    await one.take([{ kind: "handover", handover: work, leftMs: HOUR / 4 }]);
    await one.take([{ kind: "answer", handover: work, answer: one.yes(work, one.last(work.handoverId)!.challenge!) }]);
    expect(one.inbox.refresh()).toBe(false);
    one.state.work.set(work.handoverId, standing("needs_answer", chat));
    // Told by its number, it looks at that work only.
    expect([one.inbox.refresh(randomUUID()), one.inbox.refresh(work.handoverId), one.inbox.refresh(), one.last(work.handoverId)])
      .toMatchObject([false, true, false, { counter: 3, state: "needs_answer", chat }]);
    one.state.work.set(work.handoverId, standing("running", chat, { personSince: true }));
    await one.take([{ kind: "stop", handoverId: work.handoverId }]);
    expect(one.last(work.handoverId)).toMatchObject({ counter: 4, state: "running", stop: "person-since" });
    const { resultBytes } = AGENT_HANDOVER_SERVER_LIMITS;
    one.state.work.set(work.handoverId, standing("done", chat, { personSince: true, ...handoverEnd({ stopReason: "end_turn", answer: "é".repeat(resultBytes), whole: true }) }));
    one.inbox.refresh();
    const done = one.last(work.handoverId)!;
    expect([done.counter, done.state, done.stop, done.result!.cut, Buffer.byteLength(done.result!.text)]).toEqual([5, "done", "person-since", true, resultBytes]);
    // After its end nothing changes, and a stop only repeats that.
    one.state.work.set(work.handoverId, standing("failed", chat, { personSince: true }));
    await one.take([{ kind: "stop", handoverId: work.handoverId }]);
    expect([one.inbox.refresh(), one.last(work.handoverId)!.counter]).toEqual([false, 5]);
  });

  it("says that an answer it couldn't read whole was cut, however short, and gives none for a stopped turn", () => {
    expect([handoverEnd({ stopReason: "interrupted", answer: "Half", whole: false }), handoverEnd({ stopReason: "end_turn", answer: "All", whole: true }),
      handoverEnd({ stopReason: "cancelled", answer: "Looking", whole: true })]).toEqual([
      { state: "failed", reason: null, result: { text: "Half", cut: true } }, { state: "done", reason: null, result: { text: "All", cut: false } }, { state: "stopped", reason: null, result: null }]);
  });

  it("calls a turn stopped only when somebody stopped it, and keeps an answer that came all the same", () => {
    const end = (stopReason: string, cutOff: HandoverCutOff) => handoverEnd({ stopReason, answer: "Looking", whole: true }, cutOff), result = { text: "Looking", cut: false };
    expect([end("cancelled", "no-access"), end("cancelled", "unanswered"), end("cancelled", "other"), end("interrupted", "no-access"), end("end_turn", "no-access")]).toEqual([
      { state: "failed", reason: "no-access", result }, { state: "failed", reason: "unanswered", result }, { state: "failed", reason: null, result },
      { state: "failed", reason: "no-access", result }, { state: "done", reason: null, result }]);
  });

  it("reports why work ended: refused in its chat's queue without the chat, and cut off with what was written", async () => {
    const one = computer(), result = { text: "Half", cut: false };
    for (const [state, reason, wrote] of [["refused", "no-access", null], ["failed", "unanswered", result]] as const) {
      const work = one.handover();
      await one.take([{ kind: "handover", handover: work, leftMs: HOUR / 4 }]);
      await one.take([{ kind: "answer", handover: work, answer: one.yes(work, one.last(work.handoverId)!.challenge!) }]);
      const chat = { workspaceId: "there", chatId: work.handoverId };
      expect(one.last(work.handoverId)).toMatchObject({ counter: 2, state: "running", chat });
      one.state.work.set(work.handoverId, { ...standing(state, chat), reason, result: wrote });
      expect(one.inbox.refresh(work.handoverId)).toBe(true);
      expect(one.last(work.handoverId)).toMatchObject({ counter: 3, state, reason, chat: state === "refused" ? null : chat, result: wrote, stop: null });
      expect(one.inbox.refresh(work.handoverId)).toBe(false);
    }
    // Asked again about work that ended before this computer could say so.
    const work = one.handover(), chat = { workspaceId: "there", chatId: work.handoverId };
    await one.take([{ kind: "handover", handover: work, leftMs: HOUR / 4 }]);
    one.state.ended = standing("refused", chat, { reason: "no-access" });
    await one.take([{ kind: "answer", handover: work, answer: one.yes(work, one.last(work.handoverId)!.challenge!) }]);
    expect(one.last(work.handoverId)).toMatchObject({ counter: 2, state: "refused", reason: "no-access", chat: null });
  });
});

describe("work that a computer can't judge or read now", () => {
  it("is left without a word while nobody knows who may do what, and taken afterwards", async () => {
    const one = computer(), work = one.handover(), offered = { kind: "handover", handover: work, leftMs: HOUR / 4 };
    one.state.knowsPeople = false;
    expect([await one.take([offered]), one.inbox.unsent()]).toEqual([false, []]);
    one.state.knowsPeople = true;
    await one.take([offered]);
    const { challenge } = one.last(work.handoverId)!, answer = { kind: "answer", handover: work, answer: one.yes(work, challenge!) };
    one.state.knowsPeople = false;
    expect([await one.take([answer]), one.last(work.handoverId)!.counter]).toEqual([false, 1]);
    one.state.knowsPeople = true;
    await one.take([answer]);
    expect(one.last(work.handoverId)).toMatchObject({ counter: 2, state: "running" });
  });

  it("holds up no other when only a newer Zeros can read what was saved", async () => {
    const one = computer(), old = one.handover(), work = one.handover();
    await one.take([old, work].map(handover => ({ kind: "handover", handover, leftMs: HOUR / 4 })));
    one.db.prepare("UPDATE host_server_handovers SET report = json_set(report, '$.state', 'resting') WHERE handover_id = ?").run(old.handoverId);
    expect(one.inbox.unsent().map(report => report.kind === "handover" && report.handoverId)).toEqual([work.handoverId]);
    expect(await one.take([{ kind: "answer", handover: old, answer: one.yes(old, "A".repeat(43)) }])).toBe(false);
    expect(one.inbox.unsent()).toHaveLength(1);
  });

  it("is forgotten a day after its time, and nothing more is begun once the computer stops", async () => {
    const one = computer(), work = one.handover();
    vi.spyOn(one.inbox as unknown as { settle(): boolean }, "settle").mockReturnValue(false);
    await one.take([{ kind: "handover", handover: work, leftMs: HOUR / 4 }]);
    expect(one.inbox.open()).toBe(true);
    one.state.now += 26 * HOUR; one.inbox.expire();
    expect(one.inbox.open()).toBe(false);
    let taken = 0;
    await one.take([one.handover(), one.handover()].map(handover => ({ kind: "handover", handover, leftMs: HOUR / 4 })), () => taken++ > 0);
    expect(one.db.prepare("SELECT count(*) FROM host_server_handovers").pluck().get()).toBe(1);
  });
});

describe("how often the computer asks for handed over work", () => {
  afterEach(() => { vi.useRealTimers(); });

  /** A loop with a stand-in for the server and for the computer's record, on fake time. */
  function loop(server: Partial<AskHandovers>, inbox: Partial<{ open: boolean; unsent: AgentHandoverReport[]; changed: boolean; busy: boolean; broken: boolean }> = {}, takes = () => true) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const asked: Array<{ at: number; takes: boolean }> = [], reported: number[] = [], problems: string[] = [];
    let unsent = [...inbox.unsent ?? []];
    const requests = new HandoverRequests({
      take: async () => inbox.changed ?? false, refresh: () => false,
      expire: () => { if (inbox.broken) throw new Error("disk I/O error"); return false; }, busy: () => inbox.busy ?? false, open: () => inbox.open ?? false,
      unsent: () => unsent, sent: report => { unsent = unsent.filter(other => other !== report); },
    }, {
      ask: async (signed, signal) => {
        asked.push({ at: Date.now(), takes: (JSON.parse(signed.payload) as { takes: boolean }).takes });
        return server.ask ? server.ask(signed, signal) : { items: [] };
      },
      report: async (signed, signal) => {
        reported.push(Date.now());
        return server.report ? server.report(signed, signal) : "taken";
      },
    }, (_context, value) => ({ payload: JSON.stringify(value), keyId: "key", signature: "signature" }),
    { identity: { hostId: randomUUID(), profileId: randomUUID() }, takes, problem: reason => problems.push(reason), random: () => 0 });
    requests.start();
    onTestFinished(() => requests.stop());
    const gaps = (times: number[]) => times.slice(1).map((at, index) => at - times[index]!);
    return { requests, asked, reported, problems, gaps, unsent: () => unsent };
  }

  it("waits longer each time a report can't be sent, and asks for nothing before it went", async () => {
    let fails = 4;
    const report = { kind: "unknown", handoverId: randomUUID() } as const;
    const l = loop({ report: async () => { if (fails-- > 0) throw new TypeError("fetch failed"); return "taken"; } }, { unsent: [report] });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(l.gaps(l.reported).slice(0, 4)).toEqual([1_000, 3_000, 9_000, 27_000]);
    expect([l.asked.length > 0, l.asked[0]!.at >= l.reported[4]!, l.unsent(), l.problems]).toEqual([true, true, [], ["not-answered"]]);
  });

  it("sends a report Zeros has no use for only once, and says so once", async () => {
    const reports = [1, 2].map(() => ({ kind: "unknown", handoverId: randomUUID() }) as const);
    const l = loop({ report: async () => "conflict" }, { unsent: reports });
    await vi.advanceTimersByTimeAsync(1_000);
    expect([l.reported.length, l.unsent(), l.problems]).toEqual([2, [], ["conflict", "conflict"]]);
  });

  it("asks an older server, or for a person who may not connect computers, once an hour, and a paused one every 30 seconds", async () => {
    for (const [status, code, wait] of [[404, null, HOUR], [401, null, HOUR], [403, "remote_machines_not_available", HOUR], [503, "remote-access-paused", 30_000]] as const) {
      const l = loop({ ask: async () => { throw new HandoversNotAnswered(status, code); } });
      await vi.advanceTimersByTimeAsync(3 * HOUR + 1);
      expect(l.gaps(l.asked.map(({ at }) => at)).slice(0, 3)).toEqual([wait, wait, wait]);
      expect(l.problems).toHaveLength(1);
      await l.requests.stop();
      vi.useRealTimers();
    }
  });

  it("lets people choose work from Cloud only while Zeros last took its question", async () => {
    const pending: Array<{ resolve(said: unknown): void; reject(error: unknown): void }> = [];
    const l = loop({ ask: (_signed, signal) => new Promise((resolve, reject) => {
      pending.push({ resolve, reject });
      signal.addEventListener("abort", () => reject(new TypeError("aborted")), { once: true });
    }) });
    const before = l.requests.heard;
    const answer = async (said: unknown) => {
      await vi.advanceTimersByTimeAsync(0);
      const next = pending.shift()!;
      if (said instanceof Error) next.reject(said);
      else next.resolve(said);
      await vi.advanceTimersByTimeAsync(0);
      const heard = l.requests.heard;
      l.requests.askNow();
      return heard;
    };
    const none = { items: [] }, lost = new TypeError("fetch failed");
    expect([before, await answer(none), await answer(lost), await answer(new HandoversNotAnswered(503, "remote-access-paused")), await answer(new HandoversNotAnswered(404)),
      await answer(lost), await answer(none), await answer(new HandoversNotAnswered(403, "remote_machines_not_available")), await answer(none), await answer(new HandoversNotAnswered(401))])
      .toEqual([false, true, true, true, false, false, true, false, true, false]);
  });

  it("says once that its own record failed, waits longer each time, and asks as before once it reads again", async () => {
    const inbox = { broken: true }, l = loop({}, inbox);
    await vi.advanceTimersByTimeAsync(60_000);
    expect([l.asked, l.problems]).toEqual([[], ["broken"]]);
    inbox.broken = false;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect([l.asked.length > 0, l.problems, l.requests.heard]).toEqual([true, ["broken"], true]);
  });

  it("asks less and less often when the server answers at once with nothing it can take", async () => {
    const l = loop({ ask: async () => ({ items: [{ kind: "later" }] }) });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(l.gaps(l.asked.map(({ at }) => at)).slice(0, 6)).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000]);
    expect(Math.max(...l.gaps(l.asked.map(({ at }) => at)))).toBeLessThanOrEqual(5 * 60_000);
  });

  it("keeps asking every few seconds while it takes work beside the questions", async () => {
    const l = loop({ ask: async () => ({ items: [{ kind: "later" }] }) }, { busy: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(l.gaps(l.asked.map(({ at }) => at)).slice(0, 5)).toEqual([5_000, 5_000, 5_000, 5_000, 5_000]);
  });

  it("never loops on a reply it can't read", async () => {
    const l = loop({ ask: async () => ({ items: Array.from({ length: AGENT_HANDOVER_SERVER_LIMITS.items + 1 }, () => ({})) }) });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(l.asked.length).toBeLessThan(10);
    expect(l.problems).toEqual(["unreadable"]);
  });

  it("asks for nothing new while it takes no work, still hears about work that runs there, and asks at once when that changes", async () => {
    let takes = false;
    const quiet = loop({}, {}, () => takes);
    await vi.advanceTimersByTimeAsync(HOUR - 1);
    expect(quiet.asked).toEqual([{ at: expect.any(Number), takes: false }]);
    takes = true;
    quiet.requests.askNow();
    await vi.advanceTimersByTimeAsync(1);
    expect(quiet.asked.at(-1)).toMatchObject({ takes: true });
    await quiet.requests.stop();
    vi.useRealTimers();
    const open = loop({}, { open: true }, () => false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(open.asked.length).toBeGreaterThan(2);
    expect(open.asked.every(({ takes }) => !takes)).toBe(true);
  });
});

describe("the computer's line to the server for handed over work", () => {
  const signed = { payload: "{}", keyId: "key", signature: "signature" };
  const answering = (status: number, body?: unknown) => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetcher = (async (url: URL, init: RequestInit) => {
      calls.push({ url: url.toString(), init });
      return new Response(body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
    return { server: askHandoversAt("https://zeros.example", { fetcher }), calls };
  };
  const refusal = (code: string) => ({ error: { code } });

  it("asks only over HTTPS, or HTTP on this computer itself, and never follows a redirect", async () => {
    expect(() => askHandoversAt("http://zeros.example")).toThrow();
    expect(() => askHandoversAt("http://127.0.0.1:9")).not.toThrow();
    const { server, calls } = answering(200, { items: [] });
    expect(await server.ask(signed, new AbortController().signal)).toEqual({ items: [] });
    expect(calls).toMatchObject([{ url: "https://zeros.example/v1/remote-hosts/handovers", init: { method: "POST", redirect: "error" } }]);
  });

  it("reads an answer only up to its limit", async () => {
    const { server } = answering(200, " ".repeat(AGENT_HANDOVER_SERVER_LIMITS.replyBodyBytes + 1));
    await expect(server.ask(signed, new AbortController().signal)).rejects.toThrow("too large");
  });

  it("hears what each answer to a report means", async () => {
    const said = async (status: number, body?: unknown) => answering(status, body).server.report(signed, new AbortController().signal)
      .catch((error: unknown) => error instanceof HandoversNotAnswered ? [error.status, error.code] : "thrown");
    expect(await Promise.all([said(204), said(404), said(409, refusal("handover_conflict")), said(400), said(409, refusal("machine_clock_wrong")),
      said(403, refusal("machine_proof_invalid")), said(410), said(429), said(503, refusal("remote-access-paused"))]))
      .toEqual(["taken", "taken", "conflict", "conflict", [409, "machine_clock_wrong"], [403, "machine_proof_invalid"], [410, null], [429, null], [503, "remote-access-paused"]]);
  });
});
