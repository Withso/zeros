import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentHandoverOver } from "@zeros/protocol/agent-handover-result";
import { cloudSessionId } from "../../../../shared/cloud-session-id";
import type { HandoverChat } from "../../../../shared/agent-handover";
import { closeZerosDb, setZerosDbPathForTesting } from "../../db/index";
import { localElsewhere } from "../../db/local-orchestration";
import { ElsewhereResults, RESULT_ROUNDS, type ResultsDeps } from "../results";

const MIN = 60_000, DAY = 24 * 60 * MIN, START = Date.UTC(2026, 11, 25);
const CLOUD = cloudSessionId({ organizationId: randomUUID(), workspaceId: randomUUID(), chatId: "chat" }), TOWER = `remote:${randomUUID()}:${randomUUID()}:${randomUUID()}`, LAPTOP = `remote:${randomUUID()}:${randomUUID()}:${randomUUID()}`;
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-results-"));
  setZerosDbPathForTesting(path.join(dir, "zeros.db"));
  vi.useFakeTimers({ now: START });
});
afterEach(() => {
  vi.useRealTimers();
  closeZerosDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

type There = { state: HandoverChat["state"]; endedAt: number | null; off?: boolean; nothing?: boolean } | "silent";
function setup() {
  const there = new Map<string, There>(), ready = { is: "now" as ReturnType<ResultsDeps["ready"]> }, answers = { tell: "delivered" as "delivered" | "not_delivered" | "unknown", on: true };
  const deps = {
    look: vi.fn(async (sessionId: string, { requestId }: { chatId: string; requestId: string }) => {
      const now = there.get(`${sessionId}/${requestId}`) ?? there.get(sessionId) ?? "silent";
      if (now === "silent") throw new Error("Nobody answers");
      return now;
    }),
    ready: vi.fn(() => ready.is), on: vi.fn(async () => answers.on), tell: vi.fn(async (_chatId: string, _over: readonly AgentHandoverOver[]) => answers.tell), held: vi.fn(), settled: vi.fn(),
  };
  const make = () => { const made = new ElsewhereResults(deps); onTestFinished(() => made.close()); return made; };
  let results = make();
  const works = (sessionId: string) => there.set(sessionId, { state: "working", endedAt: null });
  const over = (sessionId: string, endedAt: number | null = Date.now(), state: HandoverChat["state"] = "idle") => there.set(sessionId, { state, endedAt });
  return { there, ready, answers, deps, works, over, get results() { return results; }, restart: () => { results.close(); results = make(); return results; },
    told: () => deps.tell.mock.calls.map(([chatId, rows]) => [chatId, ...rows.map(row => `${row.sessionId === CLOUD ? "cloud" : row.sessionId === TOWER ? "tower" : "laptop"} ${row.ended}`)]) };
}
const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * MIN);

describe("work elsewhere that is over", () => {
  it("is looked at once a minute in Cloud while it runs, and tells its chat once", async () => {
    const s = setup();
    await minutes(5);
    expect(s.deps.look).not.toHaveBeenCalled();
    s.works(CLOUD); s.results.started("me", "one", CLOUD);
    await minutes(3);
    expect([s.deps.look.mock.calls.length, s.told()]).toEqual([3, []]);
    s.over(CLOUD);
    await minutes(10);
    expect([s.deps.look.mock.calls.length, s.told()]).toEqual([4, [["me", "cloud completed"]]]);
  });

  it("is asked of a computer as soon as a turn ended there, and that turn may have been a person's own", async () => {
    const s = setup();
    s.works(TOWER); s.results.started("me", "one", TOWER);
    await s.results.ended(TOWER);
    s.over(TOWER, null, "needs_answer"); await s.results.ended(TOWER);
    expect(s.told()).toEqual([]);
    s.over(TOWER, null, "error");
    await s.results.ended(LAPTOP);
    expect(s.told()).toEqual([]);
    await s.results.ended(TOWER); await s.results.ended(TOWER);
    expect(s.told()).toEqual([["me", "tower failed"]]);
  });

  it("is told also when its end came before anyone here knew that it began", async () => {
    const s = setup();
    // The answer to the start was lost, and the work was short.
    s.over(TOWER); await s.results.ended(TOWER);
    s.results.started("me", "one", TOWER);
    await minutes(1);
    expect(s.told()).toEqual([["me", "tower completed"]]);
  });

  it("is told also when the chat there waited for further work and never went on", async () => {
    const s = setup();
    s.works(TOWER); s.results.started("me", "one", TOWER);
    await s.results.ended(TOWER);
    // The person stopped what it waited for, so no turn begins or ends there.
    s.over(TOWER);
    await minutes(1);
    expect([s.told(), vi.getTimerCount()]).toEqual([[["me", "tower completed"]], 0]);
  });

  it("isn't taken for over with the work before it, when it was sent while that place was being asked", async () => {
    const s = setup(); let answer!: () => void;
    s.results.started("me", "one", TOWER);
    s.deps.look.mockImplementationOnce(() => new Promise(resolve => { answer = () => resolve({ state: "idle", endedAt: null }); }));
    const reading = s.results.ended(TOWER);
    s.works(TOWER); s.results.started("me", "two", TOWER);
    answer(); await reading;
    expect(localElsewhere("open").map(row => row.requestId)).toEqual(["two"]);
    s.over(TOWER, null); await minutes(1);
    expect(s.told()).toHaveLength(2);
  });

  it("isn't told to an agent that has heard so, by reading or by its own stop, but to another chat that asked", async () => {
    const s = setup();
    s.results.started("me", "one", TOWER); s.results.started("other", "one", TOWER);
    s.results.heard("me", TOWER);
    s.over(TOWER);
    await s.results.ended(TOWER);
    expect(s.told()).toEqual([["other", "tower completed"]]);
  });

  it("waits until its chat's own turn is over, and comes as one for all that ended by then", async () => {
    const s = setup();
    s.ready.is = "later";
    for (const [request, session] of [["one", TOWER], ["two", TOWER], ["three", LAPTOP]] as const) s.results.started("me", request, session);
    s.over(TOWER); await s.results.ended(TOWER);
    s.over(LAPTOP); await s.results.ended(LAPTOP);
    expect(s.told()).toEqual([]);
    s.ready.is = "now";
    await s.results.idle("me"); await s.results.idle("me");
    expect(s.told()).toEqual([["me", "tower completed", "laptop completed"]]);
  });

  it("starts nothing after the person's Stop, in an archived chat, or a day later", async () => {
    const s = setup();
    s.results.started("stopped", "one", TOWER); s.results.stopped("stopped");
    s.results.started("archived", "one", LAPTOP); s.ready.is = "never";
    s.over(TOWER); s.over(LAPTOP);
    await s.results.ended(TOWER); await s.results.ended(LAPTOP);
    s.ready.is = "now";
    await s.results.idle("archived");
    // It ended while no app was open.
    s.results.started("late", "one", TOWER); s.over(TOWER, START - DAY - 1);
    await s.results.back(() => true);
    // It ended in time, but its chat worked for more than a day.
    s.results.started("busy", "one", TOWER); s.over(TOWER); s.ready.is = "later";
    await s.results.ended(TOWER);
    vi.setSystemTime(START + DAY + 1); s.ready.is = "now";
    await s.results.idle("busy");
    expect([s.told(), localElsewhere("open"), localElsewhere("over")]).toEqual([[], [], []]);
  });

  it("is caught up after a restart when that place says when it ended, and never without that", async () => {
    const s = setup();
    s.results.started("me", "one", TOWER); s.results.started("unknown", "one", LAPTOP);
    s.over(TOWER, START + MIN); s.over(LAPTOP, null);
    vi.setSystemTime(START + 60 * MIN);
    await s.restart().back(() => true);
    expect(s.told()).toEqual([["me", "tower completed"]]);
    expect(localElsewhere("dropped").map(row => row.chatId)).toEqual(["unknown"]);
  });

  it("isn't told of work that a person stopped there, or that never began, also when they write there afterwards", async () => {
    const s = setup();
    for (const [chat, session] of [["a", TOWER], ["b", CLOUD]] as const) { s.results.started(chat, "one", session); s.there.set(session, { state: "idle", endedAt: START, nothing: true }); }
    await s.results.ended(TOWER); await minutes(1);
    expect([s.told(), localElsewhere("dropped").length, vi.getTimerCount()]).toEqual([[], 2, 0]);
    // Cloud still says so while the person's own turn runs there.
    s.results.started("c", "one", CLOUD); s.there.set(CLOUD, { state: "working", endedAt: null, nothing: true }); await minutes(1);
    expect(localElsewhere("dropped")).toHaveLength(3);
    s.over(TOWER); await s.results.ended(TOWER); await s.results.back(() => true); await s.results.idle("a");
    expect(s.told()).toEqual([]);
  });

  it("is told of the piece that was done when a person stopped only the next one, and once for both", async () => {
    const s = setup();
    s.results.started("me", "done", TOWER); s.results.started("me", "stopped", TOWER); s.results.started("me", "failed", TOWER);
    s.there.set(`${TOWER}/done`, { state: "idle", endedAt: START }); s.there.set(`${TOWER}/stopped`, { state: "idle", endedAt: START, nothing: true }); s.there.set(`${TOWER}/failed`, { state: "error", endedAt: START });
    await s.results.ended(TOWER);
    expect([s.told(), localElsewhere("dropped").map(row => row.requestId)]).toEqual([[["me", "tower failed"]], ["stopped"]]);
    expect(localElsewhere("told").map(row => row.requestId)).toEqual(["done", "failed"]);
    // Cloud says it once, for the whole chat.
    s.deps.look.mockClear(); s.results.started("me", "x", CLOUD); s.results.started("me", "y", CLOUD); s.over(CLOUD); await minutes(1);
    expect(s.deps.look).toHaveBeenCalledTimes(1);
  });

  it("needs no time from a place whose end this app hears itself, or has just seen at work", async () => {
    const s = setup();
    s.results.started("me", "one", TOWER); s.works(CLOUD); s.results.started("me", "two", CLOUD);
    await minutes(5);
    s.over(TOWER, null); await s.results.ended(TOWER);
    expect(s.told()).toEqual([["me", "tower completed"]]);
    s.over(CLOUD, null); await minutes(1);
    expect(s.told().slice(1)).toEqual([["me", "cloud completed"]]);
  });

  it("starts nothing while Zeros has it off, and tells once it's on again within the day", async () => {
    const s = setup();
    for (const [chat, session] of [["me", CLOUD], ["later", TOWER]] as const) { s.results.started(chat, "one", session); s.there.set(session, { state: "idle", endedAt: START + MIN, off: true }); }
    await minutes(10); await s.results.ended(TOWER);
    expect([s.told(), localElsewhere("open").length]).toEqual([[], 2]);
    s.over(CLOUD, START + MIN); await minutes(1);
    expect(s.told()).toEqual([["me", "cloud completed"]]);
    await minutes(24 * 60);
    s.over(TOWER, START + MIN); await s.results.back(() => true);
    expect([s.told().length, localElsewhere("open")]).toEqual([1, []]);
  });

  it("asks once right before it goes on, and only then", async () => {
    const s = setup();
    s.results.started("me", "one", TOWER); s.over(TOWER); s.ready.is = "later";
    await s.results.ended(TOWER);
    expect(s.deps.on).not.toHaveBeenCalled();
    s.ready.is = "now"; s.answers.on = false;
    await s.results.idle("me");
    expect([s.deps.on.mock.calls.length, s.told()]).toEqual([1, []]);
    // Nothing starts where the person began to write, or pressed Stop, while Zeros was asked.
    s.answers.on = true; s.deps.on.mockImplementationOnce(async () => { s.ready.is = "later"; return true; });
    await s.results.idle("me");
    s.results.started("other", "one", LAPTOP); s.over(LAPTOP); s.ready.is = "now"; s.deps.on.mockImplementationOnce(async () => { s.results.stopped("other"); return true; });
    await s.results.ended(LAPTOP);
    expect(s.told()).toEqual([]);
    // What waited is told once the app is back, and only by the engine that runs now.
    const before = s.results, now = s.restart(); s.ready.is = "never"; await before.idle("me"); s.ready.is = "now";
    expect([s.told(), localElsewhere("over").length]).toEqual([[], 1]);
    await now.back(() => true);
    expect(s.told()).toEqual([["me", "tower completed"]]);
  });

  it("comes never rather than twice when nobody can say whether the turn began, and again when it surely didn't", async () => {
    const s = setup();
    s.results.started("me", "one", TOWER); s.over(TOWER);
    s.answers.tell = "not_delivered"; await s.results.ended(TOWER);
    s.answers.tell = "unknown"; await s.results.idle("me");
    s.answers.tell = "delivered"; await s.results.idle("me"); await s.restart().idle("me");
    expect(s.told()).toHaveLength(2);
  });

  it("tries again at the minute's look what couldn't start, less and less often, until it does", async () => {
    const s = setup(), tried = () => s.deps.tell.mock.calls.length;
    s.results.started("me", "one", TOWER); s.over(TOWER); s.answers.tell = "not_delivered";
    await s.results.ended(TOWER);
    const after = async (count: number) => { await minutes(count); return tried(); };
    expect([tried(), await after(1), await after(1), await after(1), await after(3), await after(1)]).toEqual([1, 2, 2, 3, 3, 4]);
    // The chat's own next rest, or the app coming back, doesn't wait for that.
    await s.results.idle("me"); await s.results.back(() => true);
    expect(tried()).toBe(6);
    s.answers.tell = "delivered"; await minutes(65);
    expect([tried(), localElsewhere("over")]).toEqual([7, []]);
    await minutes(120);
    expect(tried()).toBe(7);
    // The next one that can't start, and one after the person has written, begin again with a minute.
    s.answers.tell = "not_delivered"; s.results.started("me", "two", TOWER); await s.results.ended(TOWER);
    expect([tried(), await after(1), await after(2), await after(1)]).toEqual([8, 9, 10, 10]);
    s.results.person("me");
    expect(await after(1)).toBe(11);
  });

  it("begins at the next minute's look where only that chat's readiness was missing", async () => {
    const s = setup();
    s.results.started("me", "one", TOWER); s.over(TOWER); s.ready.is = "later"; await s.results.ended(TOWER); await minutes(5);
    expect(s.told()).toEqual([]);
    s.ready.is = "now"; await minutes(1);
    expect(s.told()).toEqual([["me", "tower completed"]]);
    // A day later nobody tries any more.
    s.results.started("me", "two", TOWER); s.answers.tell = "not_delivered"; await s.results.ended(TOWER); await minutes(26 * 60);
    const tried = s.deps.tell.mock.calls.length; await minutes(26 * 60);
    expect(tried).toBeGreaterThan(20);
    expect([s.deps.tell.mock.calls.length, localElsewhere("over")]).toEqual([tried, []]);
  });

  it("lets a Stop win that comes while the turn is being started", async () => {
    const s = setup();
    s.results.started("me", "one", TOWER); s.over(TOWER);
    s.deps.tell.mockImplementationOnce(async () => { s.results.stopped("me"); return "not_delivered"; });
    await s.results.ended(TOWER); await s.results.idle("me");
    expect(s.told()).toHaveLength(1);
  });

  it("stays open while nobody answers, and is let go after a day of silence", async () => {
    const s = setup();
    s.results.started("me", "one", CLOUD);
    await minutes(30);
    s.works(CLOUD);
    await minutes(1);
    s.there.set(CLOUD, "silent");
    await minutes(24 * 60 - 1);
    expect(localElsewhere("open")).toHaveLength(1);
    await minutes(2);
    const asked = s.deps.look.mock.calls.length;
    await minutes(60);
    expect([localElsewhere("open"), s.deps.look.mock.calls.length, s.told()]).toEqual([[], asked, []]);
  });

  it("holds its chat open for that day and no longer, whoever still looks after a restart", async () => {
    const s = setup();
    s.results.started("me", "one", CLOUD); s.restart();
    await minutes(24 * 60 - 1);
    expect([s.results.waits("me"), s.deps.settled.mock.calls]).toEqual([true, []]);
    await minutes(1);
    expect([s.results.waits("me"), localElsewhere("open").length]).toEqual([false, 1]);
    s.results.arm(); await minutes(1);
    expect([s.deps.settled.mock.calls, localElsewhere("open")]).toEqual([[["me"]], []]);
  });

  it(`asks the person after ${RESULT_ROUNDS} times without them, and goes on once they write`, async () => {
    const s = setup();
    const round = async (at: number) => { s.results.started("me", `r${at}`, TOWER); s.over(TOWER); await s.results.ended(TOWER); };
    for (let at = 0; at < RESULT_ROUNDS; at++) await round(at);
    expect([s.told().length, s.deps.held.mock.calls]).toEqual([RESULT_ROUNDS, []]);
    await round(RESULT_ROUNDS);
    expect([s.told().length, s.deps.held.mock.calls]).toEqual([RESULT_ROUNDS, [["me", RESULT_ROUNDS]]]);
    s.results.person("me");
    await s.results.idle("me");
    expect(s.told()).toHaveLength(RESULT_ROUNDS + 1);
  });
});
