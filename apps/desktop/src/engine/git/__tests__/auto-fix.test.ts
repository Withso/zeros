import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeZerosDb, setZerosDbPathForTesting } from "../../db";
import { getAutoFix, listAutoFix } from "../../db/pr-auto-fix";
import { AutoFix, type AutoFixChat, type AutoFixNote, type AutoFixSent } from "../auto-fix";
import { GitError } from "../errors";
import type { PrCheck } from "../github";
import { prCheckCounts } from "../pr-check-counts";
import type { PullRequestReading } from "../pull-request-batch";
import { PullRequestWatch, type FailedChecksNotice, type WatchedWorkspace } from "../pull-request-watch";

// The real reader, the real switch and a real database. GitHub, Git and the chats are made up.

const MINUTE = 60_000, KEY = "o/r#42";
const sha = (letter: string) => letter.repeat(40);
const check = (name: string, conclusion: string | null, extra: Partial<PrCheck> = {}): PrCheck => ({
  name, status: conclusion ? "completed" : "in_progress", conclusion, detailsUrl: `https://github.com/o/r/actions/runs/1/job/${name.length}`,
  startedAt: null, completedAt: null, required: false, ...extra,
});
const workspace = (id: string, prNumber = 42, extra: Partial<WatchedWorkspace> = {}): WatchedWorkspace => ({
  id, branch: "fix", path: `/work/${id}`, repoRoot: "/repo", organizationId: null, placement: "local", prNumber, prState: "ready", prTitle: "PR",
  prUrl: `https://github.com/o/r/pull/${prNumber}`, ...extra,
} as WatchedWorkspace);

interface Chat extends AutoFixChat { workspaceId: string }

function harness(workspaces = [workspace("ws")]) {
  const chats = new Map<string, Chat>(), told = new Map<string, string>();
  const chat = (id: string, extra: Partial<Chat> = {}) => { chats.set(id, { state: "ready", turnId: null, working: false, workspaceId: "ws", ...extra }); return chats.get(id)!; };
  chat("chat");
  const h = {
    workspaces, chats, chat, connection: 1 as number | null, down: false, reads: 0,
    head: sha("a"), checks: [check("test", null)] as PrCheck[], prState: "ready" as PullRequestReading["pr"]["state"],
    branch: "fix" as string | null, fork: false, pushed: sha("a") as string | null, commits: new Map<string, string[]>(),
    sent: [] as AutoFixNote[], notices: [] as FailedChecksNotice[], changed: vi.fn(),
    answer: (() => "told") as (note: AutoFixNote) => AutoFixSent | Promise<AutoFixSent>,
    whileReading: null as null | (() => void), turns: 0,
    fix: null as unknown as AutoFix, watch: null as unknown as PullRequestWatch,
  };
  const make = () => {
    const fix: AutoFix = new AutoFix({
      workspace: (id) => h.workspaces.find((row) => row.id === id) ?? null,
      checkout: async () => ({ branch: h.branch, publish: null }),
      assertCanPush: async () => { if (h.fork) throw new GitError({ code: "VALIDATION_FAILED", message: "This pull request's branch is in a fork." }); },
      pushedHead: async () => h.pushed,
      chat: (id) => h.chats.get(id) ?? { state: "gone", turnId: null, working: false },
      chatWorkspace: (id) => h.chats.get(id)?.workspaceId ?? null,
      turnCommits: (_chat, turnId) => h.commits.get(turnId) ?? [],
      newTurnId: () => `turn-${++h.turns}`,
      look: (key) => h.watch.lookNow(key),
      want: (key) => h.watch.want(key),
      send: async (note) => {
        if (!note.wanted()) return "later";
        const answer = await h.answer(note);
        if (answer === "told") {
          h.sent.push(note);
          const target = h.chats.get(note.chatId)!;
          if (!note.join) Object.assign(target, { turnId: note.turnId, working: true });
        }
        return answer;
      },
      changed: h.changed,
      log: () => {},
    });
    h.fix = fix;
    h.watch = new PullRequestWatch({
      autoFix: fix,
      workspaces: () => h.workspaces, connection: () => h.connection,
      read: async ({ numbers }) => {
        h.reads += 1;
        if (h.down) throw new GitError({ code: "NETWORK_ERROR", message: "offline" });
        h.whileReading?.();
        return new Map(numbers.map((number) => [number, {
          pr: { number, url: `https://github.com/o/r/pull/${number}`, title: "PR", state: h.prState, headSha: h.head, baseBranch: "main",
            mergeableState: "blocked", isMergeable: true, mergedAt: null, reviewDecision: null },
          checks: { checks: h.checks, deployments: [], ...prCheckCounts(h.checks) },
          failedAt: new Map(h.checks.flatMap((row) => row.conclusion ? [[row.name, Date.now()] as [string, number]] : [])),
          requiredNames: h.checks.filter((row) => row.required).map((row) => row.name),
        } as PullRequestReading]));
      },
      requiredNames: async () => new Set(), discover: async () => {}, pushedHead: async () => h.pushed,
      record: (row, pr) => { const differs = row.prState !== pr.state; row.prState = pr.state; return differs; }, rowsChanged: () => {},
      toldCommit: (id) => told.get(id) ?? null, tellCommit: (id, commit) => { told.set(id, commit); }, count: (counter, run) => { counter.requests += 1; return run(); },
      limits: () => ({}), clockOffset: () => 0, notify: (notice) => { h.notices.push(notice); }, changed: () => {}, log: () => {},
    });
    h.fix.start();
    h.watch.start();
  };
  /** The engine is gone and a new one opens the same database. */
  const restart = () => { h.watch.stop(); h.fix.stop(); make(); };
  const on = (extra: { workspaceId?: string; chatId?: string; prNumber?: number } = {}) =>
    h.fix.set({ workspaceId: "ws", prNumber: 42, chatId: "chat", on: true, ...extra });
  const off = (extra: { workspaceId?: string } = {}) => h.fix.set({ workspaceId: "ws", prNumber: 42, chatId: null, on: false, ...extra });
  const row = () => getAutoFix(KEY);
  const fail = (...names: string[]) => { h.checks = (names.length ? names : ["test"]).map((name) => check(name, "failure")); };
  const runs = () => { h.checks = [check("test", null)]; };
  /** The turn in the chat ends, after it pushed or not. */
  const turnEnds = async ({ push, kind = null, chatId = "chat" }: { push?: string; kind?: string | null; chatId?: string } = {}) => {
    const target = h.chats.get(chatId)!, turnId = target.turnId!;
    if (push) { h.head = h.pushed = push; runs(); }
    Object.assign(target, { turnId: null, working: false });
    h.fix.turnEnded({ chatId, turnId, failureKind: kind });
    h.watch.turnEnded("ws");
    await vi.advanceTimersByTimeAsync(20_000);
  };
  /** Someone pushes outside the agent's turn; Git's watcher tells. */
  const push = async (head: string) => {
    h.head = h.pushed = head;
    runs();
    h.fix.branchMoved(["ws"]);
    h.watch.branchMoved(["ws"]);
    await vi.advanceTimersByTimeAsync(20_000);
  };
  make();
  return Object.assign(h, { restart, on, off, row, fail, runs, turnEnds, push });
}
const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * MINUTE);
/** Zeros starts, looks once, and the person switches Auto-fix on while the checks run. */
async function running(workspaces?: WatchedWorkspace[]) {
  const h = harness(workspaces);
  await minutes(1);
  await h.on();
  await minutes(1);
  return h;
}
/** The first check failed and its note started a turn in the chat. */
async function fixing() {
  const h = await running();
  h.fail();
  await minutes(3);
  expect(h.sent).toHaveLength(1);
  return h;
}

let dir: string;
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-01-01T12:00:00Z") });
  dir = mkdtempSync(join(tmpdir(), "zeros-auto-fix-"));
  setZerosDbPathForTesting(join(dir, "zeros.db"));
});
afterEach(() => { vi.useRealTimers(); closeZerosDb(); setZerosDbPathForTesting(null); rmSync(dir, { recursive: true, force: true }); });

describe("a check fails while Auto-fix is on", () => {
  it("tells the chat that was open once and starts its turn, however many checks fail on that commit", async () => {
    const h = await fixing();
    expect(h.sent[0]).toMatchObject({ chatId: "chat", turnId: "turn-1", join: false, prNumber: 42, owner: "o", repo: "r", headSha: sha("a"), branch: "fix", checks: [{ name: "test" }] });
    h.fail("test", "lint", "e2e");
    await minutes(10);
    await h.turnEnds();
    await minutes(30);
    expect(h.sent).toHaveLength(1);
    expect(h.row()).toMatchObject({ tries: 1, toldHead: sha("a"), toldState: "ended" });
  });

  it("does nothing without the switch, and nothing for a check that doesn't block merging", async () => {
    const h = harness();
    h.fail();
    await minutes(5);
    expect(h.sent).toEqual([]);
    h.checks = [check("must", "success", { required: true }), check("optional", "failure")];
    await h.on();
    await minutes(5);
    expect(h.sent).toEqual([]);
    expect(h.row()).toMatchObject({ tries: 0, toldHead: null });
  });

  it("tells about a check that had already failed when it is switched on", async () => {
    const h = harness();
    h.fail();
    await minutes(5);
    await h.on();
    await minutes(1);
    expect(h.sent).toHaveLength(1);
  });

  it("joins the turn that runs", async () => {
    const h = await running();
    Object.assign(h.chat("chat"), { turnId: "mine", working: true });
    h.fail();
    await minutes(3);
    expect(h.sent).toEqual([expect.objectContaining({ join: true, turnId: "mine" })]);
    expect(h.row()).toMatchObject({ toldTurnId: "mine", toldState: "told", tries: 1 });
  });

  it("keeps looking every two minutes also when everything has passed, until the pull request closes", async () => {
    const h = await running();
    h.checks = [check("test", "success")];
    await minutes(4);
    const before = h.reads;
    await minutes(20);
    expect(h.reads - before).toBeGreaterThanOrEqual(9);
    h.prState = "merged";
    await minutes(3);
    expect(h.row()).toBeNull();
    const after = h.reads;
    await minutes(20);
    expect(h.reads).toBe(after);
  });
});

describe("right before it is sent", () => {
  it.each([
    ["a newer commit is there", (h: Awaited<ReturnType<typeof running>>) => { h.head = sha("b"); h.runs(); }],
    ["the check passed after all", (h: Awaited<ReturnType<typeof running>>) => { h.checks = [check("test", "success")]; }],
    ["the check runs again", (h: Awaited<ReturnType<typeof running>>) => { h.runs(); }],
    ["the pull request was merged", (h: Awaited<ReturnType<typeof running>>) => { h.prState = "merged"; }],
    ["the person switched it off", (h: Awaited<ReturnType<typeof running>>) => { void h.off(); }],
    ["the person pressed Stop", (h: Awaited<ReturnType<typeof running>>) => { h.fix.stopped("chat"); }],
    ["another branch was checked out", (h: Awaited<ReturnType<typeof running>>) => { h.branch = "main"; }],
  ])("asks GitHub again and sends nothing when %s", async (_name, change) => {
    const h = await running();
    h.fail();
    let reads = 0;
    // The look that finds the failure is the first, the question right before the note the second.
    h.whileReading = () => { if (++reads === 2) change(h); };
    await minutes(3);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(h.sent).toEqual([]);
  });

  it("waits for the next look when GitHub doesn't answer", async () => {
    const h = await running();
    h.fail();
    let reads = 0;
    h.whileReading = () => { if (++reads === 2) throw new GitError({ code: "NETWORK_ERROR", message: "offline" }); };
    while (reads < 2) await vi.advanceTimersByTimeAsync(1_000);
    expect(h.sent).toEqual([]);
    expect(h.row()).toMatchObject({ toldHead: null, tries: 0 });
    await minutes(10);
    expect(h.sent).toHaveLength(1);
  });

  it("tells about the newer commit when that one failed too", async () => {
    const h = await running();
    h.fail();
    let reads = 0;
    h.whileReading = () => { if (++reads === 2) h.head = sha("b"); };
    await minutes(3);
    expect(h.sent.map((note) => note.headSha)).toEqual([sha("b")]);
  });

  it("drops the note when the switch goes off while the agent still starts", async () => {
    const h = await running();
    h.fail();
    h.answer = async (note) => { await h.off(); return note.wanted() ? "told" : "later"; };
    await minutes(3);
    expect(h.sent).toEqual([]);
    expect(h.row()).toBeNull();
  });
});

describe("three tries", () => {
  it("pauses when the third fix in a row fails, with one notification in place of the usual one", async () => {
    const h = await fixing();
    for (const [index, head] of ["b", "c"].entries()) {
      await h.turnEnds({ push: sha(head) });
      h.fail();
      await minutes(3);
      expect(h.sent).toHaveLength(index + 2);
    }
    expect(h.row()).toMatchObject({ tries: 3, pausedAt: null });
    await h.turnEnds({ push: sha("d") });
    h.notices.length = 0;
    h.fail();
    await minutes(3);
    expect(h.sent).toHaveLength(3);
    expect(h.row()).toMatchObject({ pausedAt: expect.any(Number) });
    expect(h.fix.list()).toEqual([{ workspaceId: "ws", prNumber: 42, chatId: "chat", paused: true }]);
    expect(h.notices).toEqual([expect.objectContaining({ commit: `${KEY}@${sha("d")}`, prNumber: 42, paused: true })]);
    await minutes(60);
    h.restart();
    await minutes(10);
    expect(h.sent).toHaveLength(3);
    expect(h.notices).toHaveLength(1);
  });

  const paused = async () => {
    const h = await fixing();
    for (const head of ["b", "c", "d"]) { await h.turnEnds({ push: sha(head) }); h.fail(); await minutes(3); }
    expect(h.row()?.pausedAt).not.toBeNull();
    h.sent.length = 0;
    return h;
  };

  it("goes on with three new tries after a push by the person", async () => {
    const h = await paused();
    await h.push(sha("e"));
    expect(h.row()).toMatchObject({ pausedAt: null, tries: 0 });
    h.fail();
    await minutes(3);
    expect(h.sent).toHaveLength(1);
    expect(h.row()).toMatchObject({ tries: 1 });
  });

  it("goes on with three new tries after a pass, also one of the same commit", async () => {
    const h = await paused();
    h.checks = [check("test", "success")];
    await minutes(3);
    expect(h.row()).toMatchObject({ pausedAt: null, tries: 0 });
    // A re-run that fails is still that commit.
    h.fail();
    await minutes(10);
    expect(h.sent).toEqual([]);
  });

  it("goes on with three new tries when the person switches it on again", async () => {
    const h = await paused();
    await h.on();
    await minutes(1);
    expect(h.sent).toHaveLength(1);
    expect(h.row()).toMatchObject({ pausedAt: null, tries: 1 });
  });

  it("doesn't count the tries before a push by the person", async () => {
    const h = await fixing();
    await h.turnEnds({ push: sha("b") });
    h.fail();
    await minutes(3);
    expect(h.row()).toMatchObject({ tries: 2 });
    await h.turnEnds();
    await h.push(sha("c"));
    h.fail();
    await minutes(3);
    expect(h.sent).toHaveLength(3);
    expect(h.row()).toMatchObject({ tries: 1 });
  });

  it("doesn't take a run that is only partly known for a pass", async () => {
    const h = await fixing();
    await h.turnEnds({ push: sha("b") });
    h.checks = [check("quick", "success"), check("test", null)];
    await minutes(5);
    expect(h.row()).toMatchObject({ tries: 1 });
    h.checks = [check("quick", "success"), check("test", "success")];
    await minutes(3);
    expect(h.row()).toMatchObject({ tries: 0 });
  });
});

describe("whose commit it is", () => {
  it("is the agent's when a turn of Auto-fix recorded making it", async () => {
    const h = await fixing();
    h.commits.set("turn-1", [sha("b")]);
    h.pushed = null;
    h.head = sha("b");
    await h.turnEnds();
    h.fail();
    await minutes(3);
    expect(h.row()).toMatchObject({ tries: 2 });
  });

  it("is the agent's while its turn still runs, and the note joins that turn", async () => {
    const h = await fixing();
    h.head = h.pushed = sha("b");
    h.fail();
    await minutes(3);
    expect(h.sent[1]).toMatchObject({ join: true, turnId: "turn-1", headSha: sha("b") });
    expect(h.row()).toMatchObject({ tries: 2 });
  });

  it("is the agent's when it goes on in the background after its turn, until the person writes", async () => {
    const h = await fixing();
    await h.turnEnds();
    h.chats.get("chat")!.working = true;
    await h.push(sha("b"));
    h.chats.get("chat")!.working = false;
    h.fail();
    await minutes(3);
    expect(h.row()).toMatchObject({ tries: 2 });
    await h.turnEnds();
    h.fix.personWrote("chat");
    Object.assign(h.chats.get("chat")!, { turnId: "mine", working: true });
    await h.push(sha("c"));
    await h.turnEnds();
    h.fail();
    await minutes(3);
    expect(h.row()).toMatchObject({ tries: 1 });
  });
});

describe("what is not a try", () => {
  it.each(["rate-limited", "auth-required", "verification-required"])("a turn that ends with %s, and that commit isn't repeated", async (kind) => {
    const h = await fixing();
    await h.turnEnds({ kind });
    await minutes(30);
    expect(h.sent).toHaveLength(1);
    expect(h.row()).toMatchObject({ tries: 0, toldState: "skipped", pausedAt: null });
    await h.push(sha("b"));
    h.fail();
    await minutes(3);
    expect(h.sent).toHaveLength(2);
  });

  it("counts a turn that pushed before the limit came", async () => {
    const h = await fixing();
    await h.turnEnds({ kind: "rate-limited", push: sha("b") });
    expect(h.row()).toMatchObject({ tries: 1 });
  });

  it("a start that the agent refuses for its account, and that commit isn't repeated", async () => {
    const h = await running();
    const asked = vi.fn();
    h.answer = () => { asked(); return "refused"; };
    h.fail();
    await minutes(30);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(h.row()).toMatchObject({ tries: 0, toldHead: sha("a"), toldState: "skipped" });
  });

  it("a start that fails otherwise: it tries three times for that commit, then leaves it", async () => {
    const h = await running();
    const asked = vi.fn();
    h.answer = () => { asked(); return "failed"; };
    h.fail();
    await minutes(30);
    expect(asked).toHaveBeenCalledTimes(3);
    expect(h.row()).toMatchObject({ tries: 0, toldState: "skipped" });
  });

  it("never sends again when nobody knows whether the note arrived", async () => {
    const h = await running();
    const asked = vi.fn();
    h.answer = () => { asked(); return "unknown"; };
    h.fail();
    await minutes(30);
    h.restart();
    await minutes(10);
    expect(asked).toHaveBeenCalledTimes(1);
  });
});

describe("the chat can't take it", () => {
  it("keeps the note while the agent waits for the person, and sends it at the next look", async () => {
    const h = await running();
    h.chats.get("chat")!.state = "later";
    h.fail();
    await minutes(10);
    expect(h.sent).toEqual([]);
    expect(h.row()).toMatchObject({ toldHead: null, tries: 0 });
    h.chats.get("chat")!.state = "ready";
    await minutes(3);
    expect(h.sent).toHaveLength(1);
  });

  it("sends a kept note soon after the turn that was in the way ends", async () => {
    const h = await running();
    Object.assign(h.chats.get("chat")!, { state: "later", turnId: "mine", working: true });
    h.fail();
    await minutes(3);
    h.chats.get("chat")!.state = "ready";
    await h.turnEnds();
    expect(h.sent).toEqual([expect.objectContaining({ join: false })]);
  });

  it("starts nothing in plan mode or in a closed chat; the notification comes", async () => {
    const h = await running();
    h.chats.get("chat")!.state = "no-turn";
    h.fail();
    await minutes(10);
    expect(h.sent).toEqual([]);
    expect(h.notices).toHaveLength(1);
    expect(h.row()).toMatchObject({ toldState: "skipped", tries: 0 });
    // That commit is over, the next one isn't.
    h.chats.get("chat")!.state = "ready";
    await minutes(10);
    expect(h.sent).toEqual([]);
    await h.push(sha("b"));
    h.fail();
    await minutes(3);
    expect(h.sent).toHaveLength(1);
  });
});

describe("it ends", () => {
  it("with Stop in its chat, not with Stop in another one", async () => {
    const h = await fixing();
    h.fix.stopped("other");
    expect(h.row()).not.toBeNull();
    h.changed.mockClear();
    h.fix.stopped("chat");
    expect(h.row()).toBeNull();
    expect(h.changed).toHaveBeenCalled();
    await h.turnEnds({ push: sha("b") });
    h.fail();
    await minutes(10);
    expect(h.sent).toHaveLength(1);
  });

  it.each([
    ["closed", (h: Awaited<ReturnType<typeof running>>) => { h.prState = "closed"; }],
    ["archived or removed", (h: Awaited<ReturnType<typeof running>>) => { h.workspaces.length = 0; }],
    ["left for another branch", (h: Awaited<ReturnType<typeof running>>) => { h.branch = "main"; }],
    ["given another pull request", (h: Awaited<ReturnType<typeof running>>) => { h.workspaces[0] = workspace("ws", 43); }],
    ["without its chat", (h: Awaited<ReturnType<typeof running>>) => { h.chats.clear(); }],
  ])("when it is %s", async (_name, change) => {
    const h = await running();
    change(h);
    await minutes(3);
    expect(listAutoFix()).toEqual([]);
    expect(h.fix.list()).toEqual([]);
    h.fail();
    await minutes(10);
    expect(h.sent).toEqual([]);
  });

  it("not while a rebase has no branch checked out", async () => {
    const h = await running();
    h.branch = null;
    h.fail();
    await minutes(5);
    expect(h.sent).toEqual([]);
    h.branch = "fix";
    await minutes(3);
    expect(h.sent).toHaveLength(1);
  });
});

describe("never two turns for one failure", () => {
  it("with a second click and a second window", async () => {
    const h = harness();
    h.fail();
    await minutes(1);
    h.chat("second");
    await Promise.all([h.on(), h.on(), h.on({ chatId: "second" }), h.on()]);
    await minutes(10);
    expect(h.sent).toHaveLength(1);
    expect(listAutoFix()).toHaveLength(1);
  });

  it("when it is switched off and on while its turn runs", async () => {
    const h = await fixing();
    await h.off();
    expect(h.row()).toBeNull();
    await h.on();
    await minutes(10);
    expect(h.sent).toHaveLength(1);
    await h.turnEnds({ push: sha("b") });
    h.fail();
    await minutes(3);
    expect(h.sent).toHaveLength(2);
  });

  it("after a restart in the middle of its turn, whose push still counts as the agent's", async () => {
    const h = await fixing();
    h.head = h.pushed = sha("b");
    Object.assign(h.chats.get("chat")!, { turnId: null, working: false });
    h.runs();
    h.restart();
    await minutes(3);
    expect(h.sent).toHaveLength(1);
    h.fail();
    await minutes(3);
    expect(h.sent).toHaveLength(2);
    expect(h.row()).toMatchObject({ tries: 2 });
  });

  it("after a crash between the claim and the note", async () => {
    const h = await running();
    h.answer = () => new Promise(() => {});
    h.fail();
    await minutes(3);
    expect(h.row()).toMatchObject({ toldState: "claimed" });
    h.answer = () => "told";
    h.restart();
    await minutes(30);
    expect(h.sent).toEqual([]);
    await h.push(sha("b"));
    h.fail();
    await minutes(3);
    expect(h.sent).toHaveLength(1);
  });

  it("while an engine that outlives the desktop loses and finds it again", async () => {
    const h = await fixing();
    h.watch.stop();
    h.fix.stop();
    h.fix.start();
    h.watch.start();
    expect(h.row()).toMatchObject({ toldState: "told" });
    await minutes(5);
    expect(h.sent).toHaveLength(1);
  });

  it("with two workspaces that share the pull request: switching on in the second moves it there", async () => {
    const h = await running([workspace("ws"), workspace("two")]);
    h.chat("theirs", { workspaceId: "two" });
    await h.on({ workspaceId: "two", chatId: "theirs" });
    expect(h.fix.list()).toEqual([{ workspaceId: "two", prNumber: 42, chatId: "theirs", paused: false }]);
    // Off in the first one, where it already is off, doesn't touch the second.
    await h.off();
    h.fail();
    await minutes(5);
    expect(h.sent).toEqual([expect.objectContaining({ chatId: "theirs", workspace: expect.objectContaining({ id: "two" }) })]);
  });
});

describe("the switch", () => {
  it("looks once after sleep and sends one note at most", async () => {
    const h = await running();
    h.fail();
    h.reads = 0;
    vi.setSystemTime(Date.now() + 8 * 60 * MINUTE);
    await minutes(3);
    expect(h.sent).toHaveLength(1);
  });

  it("works the same for a workspace of an organization on this Mac, next to a personal one", async () => {
    const h = await running([workspace("ws"), workspace("org", 7, { organizationId: "org-1" })]);
    h.chat("org-chat", { workspaceId: "org" });
    await h.on({ workspaceId: "org", prNumber: 7, chatId: "org-chat" });
    h.fail();
    await minutes(3);
    expect(h.sent.map((note) => [note.chatId, note.prNumber]).sort()).toEqual([["chat", 42], ["org-chat", 7]]);
  });

  it("refuses what it can't do, and saves nothing", async () => {
    const h = harness();
    await minutes(1);
    h.chat("elsewhere", { workspaceId: "other" });
    await expect(h.on({ chatId: "elsewhere" })).rejects.toThrow();
    await expect(h.on({ chatId: "deleted" })).rejects.toThrow();
    await expect(h.on({ prNumber: 41 })).rejects.toThrow();
    await expect(h.on({ workspaceId: "cloud" })).rejects.toThrow();
    h.fork = true;
    await expect(h.on()).rejects.toThrow("This pull request's branch is in a fork.");
    h.fork = false;
    h.branch = null;
    await expect(h.on()).rejects.toThrow();
    h.branch = "fix";
    h.workspaces[0]!.prState = "merged";
    await expect(h.on()).rejects.toThrow();
    expect(listAutoFix()).toEqual([]);
    expect(h.changed).not.toHaveBeenCalled();
  });

  it("sends nothing while GitHub is signed out or the desktop is gone, and goes on afterwards", async () => {
    const h = await running();
    h.connection = null;
    h.watch.connectionChanged();
    h.fail();
    await minutes(10);
    expect(h.sent).toEqual([]);
    h.connection = 2;
    h.watch.connectionChanged();
    await minutes(1);
    expect(h.sent).toHaveLength(1);
  });
});
