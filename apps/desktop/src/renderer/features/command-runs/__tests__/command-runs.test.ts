import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { TerminalCommandState } from "@zeros/protocol/terminal-command";
import type { PtyCommandReply } from "../../../platform/pty";
import { commandBlockKey, CommandRuns, type CommandBlock, type CommandPorts, type SavedCommandRun } from "../command-runs";

const block: CommandBlock = { source: "chat", part: "reply", index: 0, text: "pnpm test" }, key = commandBlockKey(block);
const FOLDER = "/repo", place = { folder: FOLDER, cwd: FOLDER }, size = { cols: 90, rows: 18 };
const HOST = { hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", workspaceId: "22222222-2222-4222-8222-222222222222" }, THERE = remoteWorkspaceKey(HOST);

type Asked = Parameters<CommandPorts["command"]>[0] & { answer(reply: PtyCommandReply): Promise<void> };
/** Terminals as the engine has them, answered by hand. */
class World {
  asked: Asked[] = [];
  stopped: string[] = [];
  hidden = new Map<string, string>();
  ended: string[] = [];
  saved: SavedCommandRun[] = [];
  online = true;
  gone = false;
  followers = new Map<string, (resumed: boolean) => void>();
  woken: { ready(ready: boolean): Promise<void>; signal: AbortSignal }[] = [];
  readonly runs = new CommandRuns({
    command: args => new Promise(resolve => { this.asked.push({ ...args, answer: async reply => { resolve(reply); await tick(); } }); }),
    stop: id => { this.stopped.push(id); },
    session: (cwd, name) => cwd === THERE ? remoteScopedId(HOST, name) : name,
    online: () => this.online,
    gone: () => this.gone,
    follow: (cwd, listener) => { this.followers.set(cwd, listener); return () => { this.followers.delete(cwd); }; },
    wake: (_cwd, signal) => new Promise(resolve => { this.woken.push({ signal, ready: async ready => { resolve(ready); await tick(); } }); }),
    hidden: {
      add: (id, cwd) => { this.hidden.set(id, cwd); },
      forget: id => { this.hidden.delete(id); },
      end: id => { this.hidden.delete(id); this.ended.push(id); },
    },
    save: runs => { this.saved = JSON.parse(JSON.stringify(runs)); },
  });
  get last() { return this.asked.at(-1)!; }
  async connection(online: boolean, resumed = false) {
    this.online = online;
    for (const listener of [...this.followers.values()]) listener(resumed);
    await tick();
  }
}
const tick = () => vi.advanceTimersByTimeAsync(0);
const answered = (sessionId: string, state: Partial<TerminalCommandState> = {}): PtyCommandReply => ({ sessionId, state: { output: "", ...state } });

let world: World;
beforeEach(() => { vi.useFakeTimers(); world = new World(); });
afterEach(() => { world.runs.dispose(); vi.useRealTimers(); });

const run = () => world.runs.get(key);
const printed = () => world.runs.output(key)?.read().data;
const data = (text: string, sessionId = run()!.sessionId!) => world.runs.data({ sessionId, data: text, command: true });
const end = (exitCode: number | null, stopped?: true) => world.runs.data({ sessionId: run()!.sessionId!, data: "", commandEnd: { exitCode, ...(stopped && { stopped }) } });
async function running(output = "") {
  world.runs.start(block, place, size);
  await tick();
  await world.last.answer(answered(world.last.sessionId, { output }));
}

describe("a run whose shell never gets to it", () => {
  const passes = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const waiting = async (start: TerminalCommandState["start"]) => {
    const asked = world.asked.length;
    await passes(5_000);
    expect(world.asked).toHaveLength(asked + 1);
    expect(world.last.command).toEqual({ attach: true });
    await world.last.answer(answered(run()!.sessionId!, { start }));
  };
  beforeEach(async () => {
    world.runs.start(block, place, size);
    await tick();
    await world.last.answer(answered(world.last.sessionId, { start: "pending" }));
  });

  it("says that it didn't start once the shell is silent, and leaves its terminal to open, close or run again", async () => {
    await waiting("pending");
    expect(run()).toMatchObject({ phase: "running" });
    await waiting("silent");
    expect(run()).toMatchObject({ phase: "failed", message: "The command didn't start" });
    expect(run()!.closed).toBeUndefined();
    const asked = world.asked.length, sessionId = run()!.sessionId!;
    await passes(60_000);
    expect(world.asked).toHaveLength(asked);
    expect([...world.hidden.keys()]).toEqual([sessionId]);
    world.runs.start(block, place, size);
    expect(world.ended).toEqual([sessionId]);
    expect(run()).toMatchObject({ phase: "starting" });
    expect(run()!.message).toBeUndefined();
  });

  it("shows it when it starts after all, such as after an answer in its terminal", async () => {
    await waiting("silent");
    const { sessionId } = world.runs.open(key)!;
    world.runs.data({ sessionId: sessionId!, data: "a word of the shell" });
    expect(run()).toMatchObject({ phase: "failed" });
    const asked = world.asked.length;
    data("");
    await tick();
    data("one\r\n");
    await tick();
    expect(world.asked).toHaveLength(asked + 1);
    await world.last.answer(answered(sessionId!, { output: "one\r\n" }));
    expect(run()).toMatchObject({ phase: "running", printed: true, opened: true });
    expect(run()!.message).toBeUndefined();
    data("two\r\n");
    end(0);
    expect(printed()).toBe("one\r\ntwo\r\n");
    expect(run()).toMatchObject({ phase: "ended", end: { exitCode: 0 } });
  });

  it("says so as well when the shell left before it, whichever way that is heard", async () => {
    const unstarted = { end: { exitCode: null, unstarted: true as const } };
    world.runs.data({ sessionId: run()!.sessionId!, data: "", commandEnd: unstarted.end });
    expect(run()).toMatchObject({ phase: "failed", message: "The command didn't start" });
    world.runs.start(block, place, size);
    await tick();
    await world.last.answer(answered(world.last.sessionId, unstarted));
    expect(run()).toMatchObject({ phase: "failed", message: "The command didn't start" });
  });

  it("hears of a start that came while its computer was away", async () => {
    await waiting("silent");
    await world.connection(false);
    expect(run()).toMatchObject({ phase: "failed", message: "The command didn't start" });
    await world.connection(true);
    await world.last.answer(answered(run()!.sessionId!, { output: "one\r\n", end: { exitCode: 0 } }));
    expect(run()).toMatchObject({ phase: "ended", end: { exitCode: 0 } });
    expect(printed()).toBe("one\r\n");
    expect(world.followers.size).toBe(0);
  });

  it("asks no more once it has started, was stopped, or its terminal is gone", async () => {
    await waiting(undefined);
    const asked = world.asked.length;
    await passes(60_000);
    expect(world.asked).toHaveLength(asked);
    world.runs.stop(key);
    end(null, true);
    world.runs.start(block, place, size);
    await tick();
    await world.last.answer(answered(world.last.sessionId, { start: "silent" }));
    world.runs.exit({ sessionId: run()!.sessionId!, exitCode: 0, signal: null });
    expect(run()).toMatchObject({ phase: "failed", closed: true });
  });
});

describe("a run", () => {
  it("shows what the command prints and how it ended, and nothing of the shell", async () => {
    world.runs.start(block, place, size, { at: 5 });
    expect(run()).toMatchObject({ phase: "starting", at: 5 });
    await tick();
    expect(world.last).toMatchObject({ cwd: FOLDER, ...size, command: { run: "pnpm test" } });
    expect(world.last.sessionId).toMatch(/^pty-[0-9a-f]{8}-/);
    await world.last.answer(answered(world.last.sessionId));
    expect(run()).toMatchObject({ phase: "running" });
    expect(run()!.printed).toBeUndefined();
    world.runs.data({ sessionId: run()!.sessionId!, data: "Last login: today\r\n" });
    data("one\r\n");
    expect(run()!.printed).toBe(true);
    data("two\r\n");
    expect(printed()).toBe("one\r\ntwo\r\n");
    end(1);
    expect(run()).toMatchObject({ phase: "ended", end: { exitCode: 1 } });
    data("$ ");
    expect(printed()).toBe("one\r\ntwo\r\n");
  });

  it("takes everything printed before the answer from the answer, once", async () => {
    world.runs.start(block, place, size);
    await tick();
    world.runs.data({ sessionId: world.last.sessionId, data: "early", command: true });
    await world.last.answer(answered(world.last.sessionId, { output: "early", end: { exitCode: 0 } }));
    expect([printed(), run()!.phase]).toEqual(["early", "ended"]);
  });

  it("ignores a second click while it runs, and runs again in the same place once it ended", async () => {
    await running("old");
    world.runs.start(block, place, size);
    await tick();
    expect(world.asked).toHaveLength(1);
    const first = run()!.sessionId!;
    end(0);
    world.runs.start(block, place, size);
    await tick();
    expect(world.asked).toHaveLength(2);
    expect(world.ended).toEqual([first]);
    expect(printed()).toBe("");
    expect(world.last.sessionId).not.toBe(first);
  });

  it("leaves a terminal alone that somebody opened, also when the block runs again", async () => {
    await running();
    const first = run()!.sessionId!;
    expect(world.runs.open(key)).toMatchObject({ sessionId: first });
    expect(world.hidden.has(first)).toBe(false);
    end(0);
    world.runs.start(block, place, size);
    await tick();
    expect(world.ended).toEqual([]);
    expect(world.last.sessionId).not.toBe(first);
    expect(run()!.opened).toBeUndefined();
  });

  it("is a plain block again once it is closed, and can't be closed while it runs", async () => {
    await running();
    world.runs.close(key);
    expect(run()).toBeDefined();
    const { sessionId } = run()!;
    end(0);
    world.runs.close(key);
    expect([run(), world.ended]).toEqual([undefined, [sessionId]]);
  });

  it("keeps two blocks with the same command apart, and a changed text from the old one's output", async () => {
    await running("first");
    for (const other of [{ ...block, index: 1 }, { ...block, part: "other" }, { ...block, text: "pnpm test --watch" }]) {
      expect(world.runs.get(commandBlockKey(other))).toBeUndefined();
      expect(world.runs.output(commandBlockKey(other))).toBeUndefined();
    }
  });

  it("says why it couldn't start, and leaves nothing behind", async () => {
    world.runs.start(block, place, size);
    await tick();
    await world.last.answer({ refused: "failed", message: "Four terminals are open in this workspace. Close one and try again." });
    expect(run()).toMatchObject({ phase: "failed", message: "Four terminals are open in this workspace. Close one and try again." });
    expect(world.hidden.size).toBe(0);
    world.runs.start(block, place, size);
    await tick();
    await world.last.answer({ refused: "unanswered" });
    expect(run()).toMatchObject({ phase: "failed" });
    expect(world.ended).toEqual([world.last.sessionId]);
  });
});

describe("Stop", () => {
  it("asks once, says it, and shows that the command was stopped", async () => {
    await running();
    world.runs.stop(key);
    world.runs.stop(key);
    expect([run()!.phase, world.stopped]).toEqual(["stopping", [run()!.sessionId]]);
    data("^C");
    end(130, true);
    expect(run()).toMatchObject({ phase: "ended", end: { exitCode: 130, stopped: true } });
    expect(printed()).toBe("^C");
  });

  it("asks where the command stands when no end comes", async () => {
    await running();
    world.runs.stop(key);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(world.last.command).toEqual({ attach: true });
    await world.last.answer(answered(run()!.sessionId!, { output: "bye", end: { exitCode: null, stopped: true } }));
    expect([run()!.phase, printed()]).toEqual(["ended", "bye"]);
  });

  it("takes a start back that wasn't sent yet, but never the question what became of one", async () => {
    world.runs.start(block, place, size);
    await tick();
    const { signal } = world.last;
    expect(signal!.aborted).toBe(false);
    await world.connection(true, true);
    expect([world.asked.length, signal!.aborted]).toEqual([1, false]);
    world.runs.stop(key);
    expect(signal!.aborted).toBe(true);
  });

  it("ends one that hasn't started yet, whenever its terminal answers", async () => {
    world.runs.start(block, place, size);
    await tick();
    world.runs.stop(key);
    expect(run()).toMatchObject({ phase: "ended", end: { stopped: true } });
    expect(world.ended).toEqual([world.last.sessionId]);
    await world.last.answer(answered(world.last.sessionId));
    expect(run()).toMatchObject({ phase: "ended", end: { stopped: true } });

    const there = { ...block, index: 7 }, thereKey = commandBlockKey(there);
    world.ended = [];
    world.runs.start(there, { folder: THERE, cwd: THERE }, size);
    await tick();
    world.runs.stop(thereKey);
    const theirs = remoteScopedId(HOST, crypto.randomUUID());
    await world.last.answer(answered(theirs));
    expect(world.ended).toEqual([theirs]);
    expect(world.runs.get(thereKey)).toMatchObject({ phase: "ended" });
  });
});

describe("a lost connection", () => {
  it("says so, and shows everything once the computer answers again", async () => {
    await running("one");
    await world.connection(false);
    expect(run()).toMatchObject({ phase: "running", away: true });
    await world.connection(true);
    expect(world.last.command).toEqual({ attach: true });
    data("between");
    await world.last.answer(answered(run()!.sessionId!, { output: "one two", end: { exitCode: 0 } }));
    expect(run()).toMatchObject({ phase: "ended", end: { exitCode: 0 } });
    expect(run()!.away).toBeUndefined();
    expect(printed()).toBe("one two");
    expect(world.followers.size).toBe(0);
  });

  it("asks again until it gets an answer", async () => {
    await running();
    await world.connection(true, true);
    await world.last.answer({ refused: "unanswered" });
    expect(run()).toMatchObject({ away: true });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(world.asked).toHaveLength(3);
    await world.last.answer(answered(run()!.sessionId!, { output: "x" }));
    expect([run()!.away, printed()]).toEqual([undefined, "x"]);
  });

  it("knows no exit code when the terminal is gone afterwards, or its machine is off", async () => {
    await running();
    await world.connection(false);
    await world.connection(true);
    await world.last.answer({ refused: "not-found" });
    expect(run()).toMatchObject({ phase: "lost" });
    expect(world.hidden.size).toBe(0);
    world.runs.start(block, place, size);
    await tick();
    await world.last.answer(answered(world.last.sessionId));
    world.gone = true;
    await world.connection(false);
    expect(run()).toMatchObject({ phase: "lost" });
  });

  it("stops the command as soon as it can", async () => {
    await running();
    await world.connection(false);
    world.runs.stop(key);
    expect(world.stopped).toEqual([]);
    await world.connection(true);
    await world.last.answer(answered(run()!.sessionId!));
    expect(world.stopped).toEqual([run()!.sessionId]);
    expect(run()!.phase).toBe("stopping");
  });

  it("finds out whether a start got through", async () => {
    world.runs.start(block, place, size);
    await tick();
    world.online = false;
    await world.last.answer({ refused: "unanswered" });
    expect(run()).toMatchObject({ phase: "starting", away: true });
    await world.connection(true);
    await world.last.answer(answered(run()!.sessionId!, { output: "hi" }));
    expect([run()!.phase, printed()]).toEqual(["running", "hi"]);
  });

  it("asks again where only the way to it broke", async () => {
    await running("one\n");
    world.runs.exit({ sessionId: run()!.sessionId!, exitCode: null, signal: null, reason: "host-lost" });
    expect(run()!.phase).toBe("running");
    await tick();
    expect(world.last.command).toEqual({ attach: true });
    await world.last.answer(answered(run()!.sessionId!, { output: "one\ntwo\n" }));
    expect([run()!.phase, printed()]).toEqual(["running", "one\ntwo\n"]);
    end(0);
    world.runs.exit({ sessionId: run()!.sessionId!, exitCode: null, signal: null, reason: "host-lost" });
    expect(run()).toMatchObject({ phase: "ended", end: { exitCode: 0 } });
    expect(run()!.closed).toBeUndefined();
  });

  it("ends the box with its terminal", async () => {
    await running();
    world.runs.exit({ sessionId: run()!.sessionId!, exitCode: null, signal: null });
    expect(run()).toMatchObject({ phase: "lost", closed: true });
    world.runs.close(key);
    expect(world.ended).toEqual([]);
  });
});

describe("a workspace that sleeps", () => {
  it("runs once it is awake, or says that it couldn't", async () => {
    world.runs.start(block, place, size, { asleep: true });
    expect(run()).toMatchObject({ phase: "waiting" });
    expect(world.asked).toEqual([]);
    await world.woken[0]!.ready(true);
    expect(world.last.command).toEqual({ run: "pnpm test" });
    await world.last.answer(answered(world.last.sessionId, { end: { exitCode: 0 } }));
    world.runs.start(block, place, size, { asleep: true });
    await world.woken[1]!.ready(false);
    expect(run()).toMatchObject({ phase: "failed" });
  });

  it("runs nothing once it was stopped before", async () => {
    world.runs.start(block, place, size, { asleep: true });
    world.runs.stop(key);
    expect(world.woken[0]!.signal.aborted).toBe(true);
    await world.woken[0]!.ready(true);
    expect([world.asked, run()!.end]).toEqual([[], { exitCode: null, stopped: true }]);
  });
});

describe("after a reload", () => {
  const reload = async () => {
    const { saved } = world, before = run();
    world = new World();
    world.runs.restore(saved);
    await tick();
    return before!;
  };

  it("goes on with a running command under the same terminal, and starts none", async () => {
    await running("one");
    const before = await reload();
    expect(run()).toMatchObject({ phase: "running", away: true, sessionId: before.sessionId });
    expect(world.asked.map(({ command }) => command)).toEqual([{ attach: true }]);
    await world.last.answer(answered(before.sessionId!, { output: "one two" }));
    expect([run()!.away, printed()]).toEqual([undefined, "one two"]);
  });

  it("shows a finished one with its output, and drops one whose terminal is gone", async () => {
    await running("x");
    end(3);
    await reload();
    expect(run()).toMatchObject({ phase: "ended", end: { exitCode: 3 } });
    await world.last.answer(answered(run()!.sessionId!, { output: "x", end: { exitCode: 3 } }));
    expect(printed()).toBe("x");
    await reload();
    await world.last.answer({ refused: "not-found" });
    expect(run()).toBeUndefined();
  });

  it("says so when a running one is gone, and brings back none that never started", async () => {
    await running();
    await reload();
    await world.last.answer({ refused: "not-found" });
    expect(run()).toMatchObject({ phase: "lost" });
    await reload();
    expect(run()).toBeUndefined();
    world.runs.start(block, place, size, { asleep: true });
    await reload();
    expect(run()).toBeUndefined();
    world.runs.start(block, place, size);
    await tick();
    await reload();
    expect(world.asked.map(({ command }) => command)).toEqual([{ attach: true }]);
    await world.last.answer({ refused: "not-found" });
    expect(run()).toBeUndefined();
  });

  it("waits for its computer, and remembers whose hands the terminal is in", async () => {
    await running();
    world.runs.open(key);
    const { saved } = world;
    world = new World();
    world.online = false;
    world.runs.restore(saved);
    await tick();
    expect([world.asked, run()!.opened]).toEqual([[], true]);
    await world.connection(true);
    expect(world.asked).toHaveLength(1);
  });
});

it("ends what nobody opened when its text is gone", async () => {
  await running();
  const hiddenId = run()!.sessionId!;
  world.runs.forget(({ block: { source } }) => source === "other");
  expect(run()).toBeDefined();
  world.runs.forget(({ block: { source } }) => source === "chat");
  expect([run(), world.ended]).toEqual([undefined, [hiddenId]]);
  await running();
  world.runs.open(key);
  world.runs.forget(() => true);
  expect(world.ended).toEqual([hiddenId]);
});

it("keeps only the latest finished ones, and every running one", async () => {
  await running();
  for (let index = 1; index <= 60; index++) {
    world.runs.start({ ...block, index }, place, size);
    await tick();
    await world.last.answer(answered(world.last.sessionId, { end: { exitCode: 0 } }));
  }
  expect(run()).toMatchObject({ phase: "running" });
  expect(world.runs.get(commandBlockKey({ ...block, index: 5 }))).toBeUndefined();
  expect(world.runs.get(commandBlockKey({ ...block, index: 60 }))).toBeDefined();
  expect(world.saved).toHaveLength(50);
});

describe("a reply that is gone", () => {
  const at = 1_000, part = (id: string, createdAt: number, retracted?: true) => ({ id, createdAt, ...(retracted && { retracted }) });
  const began = async () => { world.runs.start(block, place, size, { at }); await tick(); await world.last.answer(answered(world.last.sessionId)); };

  it("ends what an edited or repeated one had started", async () => {
    await began();
    const { sessionId } = run()!;
    world.runs.prune("another", [part("a", 0), part("b", 2_000)]);
    world.runs.prune("chat", [part("ask", 900), part("reply", at), part("next", 2_000)]);
    expect(run()).toBeDefined();
    world.runs.prune("chat", [part("ask", 900), part("ask again", 2_000)]);
    expect([run(), world.ended]).toEqual([undefined, [sessionId]]);
  });

  it("ends what one had started that was taken back", async () => {
    await began();
    world.runs.prune("chat", [part("ask", 900), part("reply", at, true)]);
    expect(run()).toBeUndefined();
  });

  it("keeps what one had started that only isn't loaded", async () => {
    await began();
    world.runs.prune("chat", []);
    world.runs.prune("chat", [part("later", 1_500), part("last", 2_000)]);
    world.runs.prune("chat", [part("first", 100), part("second", 200)]);
    expect(run()).toBeDefined();
  });
});
