import { TURN_CONTINUATION_PREAMBLE } from "@zeros/protocol/turn-continuation";
import { createHash } from "node:crypto";
import { LocalRuntimeClocks } from "../../../local-runtime-idle";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BackgroundTasksUpdate } from "@zeros/protocol/agent-events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cursorStandIn, type Turn } from "../../../../host/__tests__/cursor-stand-in";
import { resetLoginShellPathForTests } from "../../shared/login-shell-path";
import { HostExecutionBoundary } from "../../../containment/host-boundary";
import { CursorBackgroundShells } from "../background-shells";
import { AgentGateway } from "../../../gateway";

/** Local's real gateway, process boundary and Cursor SDK, against a server on this computer that plays the model. */
/** The model gives most commands a title, and Cursor writes it into the head of its record. */
const TITLE = "Start the \"dev\" server";

describe.skipIf(process.platform === "win32")("a background command of Cursor's in Local, with its real SDK", () => {
  let clocks: LocalRuntimeClocks;
  let root: string, checkout: string, gateway: AgentGateway;
  let server: Awaited<ReturnType<typeof cursorStandIn>>;
  let play: (turn: Turn, chat: string) => Promise<unknown>;
  let rows: Map<string, BackgroundTasksUpdate>;

  beforeEach(async () => {
    // Not under /tmp, which Cursor keeps for itself.
    root = await realpath(await mkdtemp("/var/tmp/zeros-cursor-background-"));
    checkout = path.join(root, "checkout");
    await Promise.all(["home", "checkout"].map(name => mkdir(path.join(root, name))));
    rows = new Map();
    server = await cursorStandIn(async turn => {
      await play(turn, turn.text.split("\n").at(-1)!);
      turn.say("done");
    });
    for (const [name, value] of Object.entries({ SHELL: "/bin/sh", HOME: path.join(root, "home"), ZEROS_USER_SETTINGS_DIR: path.join(root, "settings"), ZEROS_DATA_DIR: path.join(root, "data"),
      NO_PROXY: "127.0.0.1", CURSOR_BACKEND_URL: server.url, CURSOR_API_KEY: "key_synthetic-test-only" })) vi.stubEnv(name, value);
    clocks = new LocalRuntimeClocks();
    gateway = new AgentGateway({ localRuntimeClocks: clocks, localRuntimeIdle: () => true, projectRoot: checkout, executionBoundary: new HostExecutionBoundary({ projectRoot: checkout }), events: {
      onSessionUpdate: (_agent, { sessionId, update }) => { if (update.sessionUpdate === "background_tasks_update") rows.set(sessionId, update); }, onPermissionRequest: () => {}, onQuestionRequest: () => {}, onAgentStderr: () => {}, onAgentExit: () => {},
    } });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await gateway.dispose();
    for (const chat of ["one", "two", "three", "retry-one", "retry-two"]) for (const pid of await pids(chat)) try { process.kill(pid, "SIGKILL"); } catch { /* It ended. */ }
    vi.unstubAllEnvs();
    resetLoginShellPathForTests();
    await server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  /** The command's own shell, and the program it started. */
  const pids = async (chat: string) => (await readFile(path.join(root, chat), "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
  const running = async (chat: string) => (await pids(chat)).map(pid => { try { process.kill(pid, 0); return true; } catch { return false; } });
  const started = (chat: string) => vi.waitFor(async () => expect(await running(chat)).toEqual([true, true]), { timeout: 10_000 });
  const gone = (chat: string) => vi.waitFor(async () => expect(await running(chat)).toEqual([false, false]), { timeout: 5_000 });

  async function retireWhenIdle(sessionId: string, [id, eligible, confirm, retire]: Parameters<LocalRuntimeClocks["arm"]>) {
    expect(id).toBe(sessionId);
    // Model discovery can start while the checkpoint is being read. Retry the whole idle check as the clock does.
    await vi.waitUntil(async () => {
      if (!eligible() || !await confirm() || !eligible()) return false;
      clocks.cancel(id);
      retire();
      return true;
    }, { timeout: 10_000 });
  }

  it("resumes the saved checkpoint in a fresh Local SDK host through the gateway", async () => {
    const armed = vi.spyOn(clocks, "arm");
    const answer = { role: "assistant", content: "saved answer" };
    const saved = createHash("sha256").update(JSON.stringify(answer)).digest();
    const history: boolean[] = [];
    play = async turn => {
      history.push(turn.request.includes(saved));
      turn.keep([answer]);
    };
    const { sessionId } = await gateway.newSession("cursor", { cwd: checkout });
    const send = () => gateway.prompt("cursor", sessionId, [{ type: "text", text: "continue" }]);
    expect(await send()).toMatchObject({ stopReason: "end_turn" });
    await retireWhenIdle(sessionId, armed.mock.calls.at(-1)!);
    expect(await send()).toMatchObject({ stopReason: "end_turn" });
    expect(history).toEqual([false, true]);
  }, 60_000);

  it.each([[false, true], [true, true], [true, false]])(
    "continues a saved Stop in a new SDK host (prior answer %s, native continuation %s)", async (prior, retry) => {
    const armed = vi.spyOn(clocks, "arm");
    let reached!: () => void;
    const started = new Promise<void>(resolve => { reached = resolve; });
    const turns: Buffer[] = [];
    let continuation = false;
    play = async (turn, word) => {
      if (word === "first") turns.push(turn.keepTurn(turn.text, [], "prior answer"));
      else if (word === "stop-here") {
        turns.push(turn.keepTurn(turn.text, turns));
        reached();
        await new Promise(() => {});
      } else continuation = (retry ? !turn.text : word === "resume-once") && turns.every(id => turn.request.includes(id));
    };
    const { sessionId } = await gateway.newSession("cursor", { cwd: checkout });
    const send = (text: string) => gateway.prompt("cursor", sessionId, [{ type: "text", text }]);
    expect(armed).not.toHaveBeenCalled();
    if (prior) expect(await send("first")).toMatchObject({ stopReason: "end_turn" });
    armed.mockClear();
    const pending = send("stop-here");
    await started;
    await gateway.cancel("cursor", sessionId);
    expect(await pending).toMatchObject({ stopReason: "cancelled" });
    expect(armed).toHaveBeenCalled();
    await retireWhenIdle(sessionId, armed.mock.calls.at(-1)!);
    expect(await send((retry ? TURN_CONTINUATION_PREAMBLE : "") + "resume-once")).toMatchObject({ stopReason: "end_turn" });
    expect(continuation).toBe(true);
  }, 60_000);

  it("rejects a cancelled run that only inherited its predecessor's checkpoint", async () => {
    const armed = vi.spyOn(clocks, "arm");
    let reached!: () => void;
    const started = new Promise<void>(resolve => { reached = resolve; });
    play = async (turn, word) => {
      if (word === "first") turn.keepTurn(turn.text, [], "prior answer");
      else { reached(); await new Promise(() => {}); }
    };
    const { sessionId } = await gateway.newSession("cursor", { cwd: checkout });
    const send = (text: string) => gateway.prompt("cursor", sessionId, [{ type: "text", text }]);
    await send("first");
    armed.mockClear();
    const pending = send("stop");
    await started;
    await gateway.cancel("cursor", sessionId);
    expect(await pending).toMatchObject({ stopReason: "cancelled" });
    const [, eligible, confirm] = armed.mock.calls.at(-1)!;
    await vi.waitFor(() => expect(eligible()).toBe(true), { timeout: 10_000 });
    expect(await confirm()).toBe(false);
  }, 60_000);

  const starts = [
    // The model starts it in the background, or the SDK moves it there when its time is up.
    ["started there", (turn: Turn, command: string) => turn.exec("backgroundShell", { 1: command, 2: checkout, 4: { 1: false }, 7: TITLE }), 1],
    ["moved there", (turn: Turn, command: string) => turn.exec("shellStream", { 1: command, 2: checkout, 3: 500, 8: { 1: false }, 13: 2, 15: TITLE }, 7), 7],
  ] as const;

  it.each(starts)("%s, outlives its turn and Stop, and ends with its chat or the engine", async (_name, start, outcome) => {
    let stopHere = (): void => {};
    const waiting = () => new Promise<void>(resolve => { stopHere = resolve; });
    let reached = waiting();
    play = async (turn, word) => {
      const [chat, then] = word.split(" ") as [string, string | undefined];
      if (then !== "again") expect((await start(turn, `sleep 600 & printf '%s\\n' $$ $! > '${path.join(root, chat)}'; wait`)).outcome).toBe(outcome);
      if (!then) return;
      stopHere();
      await new Promise(() => {});
    };
    const chats = new Map<string, string>();
    const send = async (chat: string, then = "") => {
      if (!chats.has(chat)) {
        const { sessionId } = await gateway.newSession("cursor", { cwd: checkout });
        await gateway.setMode("cursor", sessionId, "agent");
        chats.set(chat, sessionId);
      }
      return gateway.prompt("cursor", chats.get(chat)!, [{ type: "text", text: then ? `${chat} ${then}` : chat }]);
    };
    const stopped = async (chat: string, then: string) => {
      reached = waiting();
      const turn = send(chat, then);
      await reached;
      await gateway.cancel("cursor", chats.get(chat)!);
      expect(await turn).toMatchObject({ stopReason: "cancelled" });
    };

    for (const chat of ["one", "two"]) {
      expect(await send(chat)).toMatchObject({ stopReason: "end_turn" });
      await started(chat);
    }
    await stopped("one", "again");
    await stopped("three", "stop");
    // Stopped right after it began, "three" may not have written its process IDs yet.
    await started("three");
    expect(await running("one")).toEqual([true, true]);

    await gateway.endSession("cursor", chats.get("one")!, { failClosed: true });
    await gone("one");
    expect(await running("two")).toEqual([true, true]);

    await gateway.dispose();
    await gone("two");
    await gone("three");
  }, 60_000);

  it.each(starts)("%s, has a row in its own chat only, with its output, until it is stopped or ends", async (kind, start) => {
    const began = Date.now();
    // The terminal folder is shared. Observe only the reader created for this
    // chat, including unsuccessful reads. Never print a path, PID or command.
    const scanners = new Map<string, CursorBackgroundShells>();
    const scans = vi.spyOn(CursorBackgroundShells.prototype, "look");
    type Reader = { folder: string; record(file: string, fresh?: boolean): Promise<unknown> };
    const prototype = CursorBackgroundShells.prototype as unknown as Reader;
    const record = prototype.record;
    const reads = new Map<Reader, Map<string, number>>();
    vi.spyOn(prototype, "record").mockImplementation(function (this: Reader, name, fresh) {
      const times = reads.get(this) ?? new Map<string, number>();
      reads.set(this, times);
      times.set(name, Date.now() - began);
      return record.call(this, name, fresh);
    });
    const file = (chat: string) => path.join(root, chat);
    play = async (turn, word) => {
      if (word === "one" || word === "retry-one") await start(turn, `trap '' TERM; echo 'said "one"'; sh -c 'trap "" TERM; while :; do sleep 0.1; done' & printf '%s\\n' $$ $! > '${file(word)}'; wait; wait`);
      if (word === "two" || word === "retry-two") await start(turn, `sh -c 'while [ ! -e "${file("enough")}" ]; do sleep 0.1; done' & printf '%s\\n' $$ $! > '${file(word)}'; wait; echo over`);
    };
    const chats = new Map<string, string>();
    for (const chat of ["one", "two", "three"]) {
      const before = new Set(scans.mock.contexts);
      const { sessionId } = await gateway.newSession("cursor", { cwd: checkout });
      await gateway.setMode("cursor", sessionId, "agent");
      chats.set(chat, sessionId);
      expect(await gateway.prompt("cursor", sessionId, [{ type: "text", text: chat }])).toMatchObject({ stopReason: "end_turn" });
      const scanner = scans.mock.contexts.find(item => !before.has(item));
      if (scanner instanceof CursorBackgroundShells) scanners.set(chat, scanner);
    }
    const row = (chat: string) => rows.get(chats.get(chat)!), output = (chat: string, taskId: string) => gateway.readBackgroundTaskOutput("cursor", chats.get(chat)!, taskId);
    const commands = new Map<string, string>();
    const check = async (chat: string, command: string) => {
      await started(command);
      try {
        await vi.waitFor(() => expect(row(chat)).toMatchObject({
          waiting: true, tasks: [{ taskType: "cursor_shell", command: expect.stringContaining(file(command)) }],
        }), { timeout: 15_000 });
      } catch {
        const scanner = scanners.get(chat), reader = scanner as unknown as Reader | undefined;
        const records = [];
        if (reader) for (const name of await readdir(reader.folder).catch(() => [])) {
          if (!/^\d+\.txt$/.test(name)) continue;
          const entry = path.join(reader.folder, name);
          const text = await readFile(entry, "utf8").catch(() => "");
          const header = text.split("\n---\n", 1)[0]!;
          if (!header.includes(file(command))) continue;
          const created = (await stat(entry).catch(() => null))?.birthtimeMs;
          const lastReadMs = reads.get(reader)?.get(name);
          records.push({ writtenMs: created && Math.round(created - began), complete: text.includes("\n---\n") && header.startsWith("---\n"),
            pid: /^pid:/m.test(header), read: lastReadMs !== undefined, lastReadMs });
        }
        return { elapsedMs: Date.now() - began, written: !!records.length, records,
          accepted: !!scanner?.tasks.some(t => t.command?.includes(file(command))), delivered: !!row(chat) };
      }
    };
    for (const chat of ["one", "two"]) {
      commands.set(chat, chat);
      const first = await check(chat, chat);
      if (!first) continue;
      // Cursor can hand off a foreground command before its PID arrives.
      // Only that fixture failure gets one new command in the same chat.
      const [entry] = first.records;
      if (kind !== "moved there" || first.records.length !== 1 || !entry?.complete || !entry.read || entry.pid || first.accepted || first.delivered)
        throw new Error("Background row missing " + JSON.stringify(first));
      const retry = "retry-" + chat;
      commands.set(chat, retry);
      expect(await gateway.prompt("cursor", chats.get(chat)!, [{ type: "text", text: retry }])).toMatchObject({ stopReason: "end_turn" });
      const second = await check(chat, retry);
      if (second) throw new Error("Background row missing " + JSON.stringify({ first, second }));
    }
    expect(row("three")).toBeUndefined();
    const [one, two] = ["one", "two"].map(chat => row(chat)!.tasks[0]!.taskId) as [string, string];
    expect(await output("one", one)).toEqual({ taskId: one, output: 'said "one"\n', totalBytes: 11, truncated: false });

    // Another chat can neither read nor end it. Both programs ignore the first request to end.
    await expect(output("two", one)).rejects.toThrow();
    await expect(gateway.stopBackgroundTask("cursor", chats.get("two")!, one)).rejects.toThrow();
    await gateway.stopBackgroundTask("cursor", chats.get("one")!, one);
    expect([await running(commands.get("one")!), await running(commands.get("two")!)]).toEqual([[false, false], [true, true]]);
    expect(row("one")).toMatchObject({ waiting: false, tasks: [] });

    await writeFile(file("enough"), "");
    await vi.waitFor(() => expect(row("two")).toMatchObject({ waiting: false, tasks: [] }), { timeout: 10_000 });
    await vi.waitFor(async () => expect(await output("two", two)).toMatchObject({ output: "over\n" }), { timeout: 5_000 });
  }, 60_000);
});
