import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { TerminalCommandEnd } from "@zeros/protocol/terminal-command";
import type { PtyDataEvent, PtyExitEvent } from "../../pty";
import { bridgePtyCommand, bridgePtyCreate, bridgePtyKill, bridgePtyStopCommand, subscribeBridgePtyData, subscribeBridgePtyExit, watchRemoteCommand } from "../pty-bridge";
import { RemoteHostBridge, type RemoteHostCommands, type RemoteHostView } from "../remote-host-bridge";
import { setRemoteRouter, type RemoteRouter } from "../remote-router";
import { RemoteTerminals } from "../remote-terminals";
import { WorkspaceRuntimeClient } from "../workspace-runtime-client";
import { RuntimeClient } from "../ws-client";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", WS = "22222222-2222-4222-8222-222222222222", ID = "66666666-6666-4666-8666-000000000001";
const target = { hostId: HOST, workspaceId: WS }, cwd = remoteWorkspaceKey(target), sessionId = remoteScopedId(target, ID);
const size = { cols: 90, rows: 18 };
const PAGE = 32_768;

/** One terminal that started with a command, as the host answers for it. */
let output: string, waits: "pending" | "silent" | undefined, dropped: number, end: TerminalCommandEnd | undefined, gone: boolean, denied: string | undefined, online: boolean;
let changes: [string, Record<string, unknown>][], limit: string | undefined;
/** What the computer says of a start whose answer got lost. */
let lost: (() => { ok: boolean; reason?: string; result?: unknown }) | undefined, paired: boolean, asks: number;
let terminals: RemoteTerminals, runtime: WorkspaceRuntimeClient, seen: PtyDataEvent[], ends: PtyExitEvent[], reads: number;
const refusal = (reason: string) => import("../remote-unavailable").then(({ RemoteRefusedError }) => { throw new RemoteRefusedError(reason); });

beforeEach(() => {
  vi.useFakeTimers();
  output = ""; waits = undefined; dropped = 0; end = undefined; gone = false; denied = undefined; online = true; changes = []; limit = undefined; lost = undefined; paired = true; asks = 0; seen = []; ends = []; reads = 0;
  terminals = new RemoteTerminals({
    host: () => paired ? { name: "studio" } : undefined,
    checkStatus: async () => { asks++; return lost!(); },
    connected: () => online,
    hostAgents: {} as never,
    terminal: async (_key, params) => {
      if (denied) return refusal(denied);
      if (!("terminalId" in params) || !params.terminalId) return { terminals: gone ? [] : [{ terminalId: ID }] };
      if (gone) return refusal("failed");
      if (!("command" in params)) return { terminalId: ID, output: params.after ? "" : `${output}$ `, next: output.length + 2, gap: false };
      reads++;
      const after = params.after ?? 0, from = Math.max(after, dropped), page = output.slice(from - dropped, from - dropped + PAGE), next = from + page.length;
      return { terminalId: ID, output: page, next, gap: after < dropped, ...(waits && { start: waits }), ...(end && next === dropped + output.length && { ended: end }) };
    },
    operate: async (_destination, operation, params) => {
      changes.push([operation, params]);
      if (limit) return { ok: false, reason: "failed", error: { code: limit } };
      if (gone) return { ok: false, reason: "failed" };
      if (lost) return { ok: false, reason: "uncertain", operationId: "sent-1" };
      return { ok: true, result: { terminalId: ID } };
    },
  });
  setRemoteRouter({ terminals, connected: () => online, claims: () => true } as unknown as RemoteRouter);
  vi.spyOn(RuntimeClient.prototype, "requestConnected").mockRejectedValue(new Error("never the Local engine"));
  runtime = new WorkspaceRuntimeClient({ open: vi.fn() as never, workspaces: () => [] });
  subscribeBridgePtyData(runtime, event => seen.push(event));
  subscribeBridgePtyExit(runtime, event => ends.push(event));
});
afterEach(() => {
  terminals.close();
  setRemoteRouter(null);
  runtime.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const run = (command = "pnpm test") => bridgePtyCommand(runtime, { sessionId: remoteScopedId(target, "pty-1"), cwd, ...size, command: { run: command } });
const find = () => bridgePtyCommand(runtime, { sessionId, cwd, ...size, command: { attach: true } });
const print = (data: string) => { output += data; };
const pass = (ms = 1_500) => vi.advanceTimersByTimeAsync(ms);

describe("a command on a paired computer", () => {
  it("starts under the computer's own name for the terminal, and is read only while somebody looks", async () => {
    expect(await run()).toEqual({ sessionId, state: { output: "", start: "pending" } });
    expect(changes).toEqual([["PTY_CREATE", { ...size, command: "pnpm test" }]]);
    print("one\r\n");
    await pass();
    expect([seen, reads]).toEqual([[], 0]);
    const leave = watchRemoteCommand(sessionId, true);
    await pass();
    print("two\r\n");
    await pass();
    expect(seen).toEqual(["one\r\n", "two\r\n"].map(data => ({ sessionId, data, command: true, aside: true })));
    leave();
    await pass();
    const before = reads;
    print("three\r\n");
    await pass();
    expect([seen.length, reads]).toEqual([2, before]);
  });

  it("is asked for now and then while nobody looks, so that its computer knows that somebody waits", async () => {
    await run();
    const before = reads;
    print("one\r\n");
    await pass(60 * 60_000);
    expect(reads - before).toBeGreaterThan(1);
    expect(reads - before).toBeLessThan(12);
    expect(seen.map(({ data }) => data)).toEqual(["one\r\n"]);
    end = { exitCode: 0 };
    await pass(60 * 60_000);
    expect(seen.at(-1)).toMatchObject({ commandEnd: { exitCode: 0 } });
  });

  it("isn't given up by its computer while the app is open, with nothing of it on the screen", async () => {
    // A day without a question ends it there.
    let asked = Date.now(), longest = 0;
    await run();
    for (let hour = 0; hour < 72; hour++) {
      const before = reads;
      await pass(60 * 60_000);
      if (reads > before) asked = Date.now();
      longest = Math.max(longest, Date.now() - asked);
    }
    expect(longest).toBe(0);
  });

  it("shows what is printed also to who looked before the computer answered", async () => {
    print("one\r\n");
    const leave = watchRemoteCommand(sessionId, true);
    await pass();
    expect(await find()).toEqual({ sessionId, state: { output: "one\r\n" } });
    print("two\r\n");
    await pass();
    expect(seen.map(({ data }) => data)).toEqual(["two\r\n"]);
    leave();
    await pass();
    const before = reads;
    await pass();
    expect(reads).toBe(before);
  });

  it("finds out what became of a start whose answer got lost, once the computer is back", async () => {
    let state: object = { state: "accepted" };
    lost = () => ({ ok: true, result: state });
    online = false;
    const start = run();
    await pass(10 * 60_000);
    expect(asks).toBe(0);
    online = true;
    await pass(10_000);
    state = { state: "succeeded", result: { terminalId: ID } };
    await pass(10_000);
    expect(await start).toEqual({ sessionId, state: { output: "", start: "pending" } });
    expect(changes).toHaveLength(1);
  });

  it.each([
    ["it never got there", () => { lost = () => ({ ok: true, result: { state: "unconfirmed" } }); }],
    ["it failed", () => { lost = () => ({ ok: true, result: { state: "failed", error: { code: "failed" } } }); }],
    ["the person may no longer ask", () => { lost = () => ({ ok: false, reason: "revoked" }); }],
    ["the computer isn't paired any more", () => { paired = online = false; }],
    ["this app lets go of it", () => { online = false; terminals.close(); }],
  ])("gives such a start up when %s", async (_what, change) => {
    lost = () => ({ ok: false, reason: "uncertain" });
    const start = run();
    await pass();
    change();
    await pass(10_000);
    expect(await start).toMatchObject({ refused: expect.any(String) });
    const before = asks;
    await pass(60_000);
    expect(asks).toBe(before);
  });

  it("says that the shell hasn't run it yet, and that it starts, also without a word", async () => {
    waits = "silent";
    expect(await find()).toEqual({ sessionId, state: { output: "", start: "silent" } });
    const stop = watchRemoteCommand(sessionId, true);
    await pass();
    expect(seen).toEqual([]);
    waits = undefined;
    await pass(3_000);
    expect(seen).toEqual([{ sessionId, data: "", command: true, aside: true }]);
    stop();
  });

  it("says how it ended after everything it printed, then stops asking", async () => {
    await run();
    const leave = watchRemoteCommand(sessionId, true);
    print("x".repeat(PAGE + 10));
    end = { exitCode: 1 };
    await pass();
    expect(seen.map(({ data, commandEnd }) => [data.length, commandEnd])).toEqual([[PAGE, undefined], [10, undefined], [0, { exitCode: 1 }]]);
    const before = reads;
    await pass(10_000);
    expect(reads).toBe(before);
    leave();
  });

  it("starts the output over where the computer no longer has what follows", async () => {
    await run();
    const leave = watchRemoteCommand(sessionId, true);
    print("old\r\n");
    await pass();
    dropped = 1_000; output = "new\r\n";
    await pass();
    expect(seen.at(-1)).toEqual({ sessionId, data: "new\r\n", command: true, clear: true, aside: true });
    leave();
  });

  it("finds one again with all its output, also after its end, and says when it is gone", async () => {
    print("y".repeat(PAGE * 2 + 5));
    end = { exitCode: 0 };
    expect(await find()).toEqual({ sessionId, state: { output, end } });
    dropped = 7;
    expect(await find()).toEqual({ sessionId, state: { output, truncated: true, end } });
    gone = true;
    expect(await find()).toEqual({ refused: "not-found" });
    gone = false; denied = "revoked";
    expect(await find()).toEqual({ refused: "not-found" });
    denied = "not-connected";
    expect(await find()).toEqual({ refused: "unanswered" });
    expect(changes).toEqual([]);
  });

  it("goes on where it was after a lost connection", async () => {
    await run();
    const leave = watchRemoteCommand(sessionId, true);
    print("a");
    await pass();
    online = false;
    print("b");
    await pass(60_000);
    expect(seen.map(({ data }) => data)).toEqual(["a"]);
    online = true;
    terminals.accessChanged(HOST, true);
    await pass();
    expect(seen.map(({ data }) => data)).toEqual(["a", "b"]);
    expect(ends).toEqual([]);
    leave();
  });

  it.each([["the computer has no such terminal any more", () => { gone = true; }], ["the person's right ended", () => { denied = "revoked"; }],
    ["the computer isn't paired any more", () => terminals.accessChanged(HOST, false)]])("says so when %s", async (_what, change) => {
    await run();
    const leave = watchRemoteCommand(sessionId, true);
    await pass();
    change();
    await pass(5_000);
    expect(ends).toEqual([{ sessionId, exitCode: null, signal: null, reason: "not-found", aside: true }]);
    leave();
  });

  it("stops the command, ends its terminal, and passes on why it couldn't start", async () => {
    await run();
    bridgePtyStopCommand(runtime, { sessionId });
    bridgePtyKill(runtime, { sessionId });
    await pass();
    expect(changes.slice(1)).toEqual([["PTY_KILL", { terminalId: ID, stop: true }], ["PTY_KILL", { terminalId: ID }]]);
    limit = "workspace-run-limit";
    expect(await run()).toEqual({ refused: "failed", message: "Sixteen commands are running in this workspace. Stop one and try again." });
  });

  it("becomes an ordinary terminal with everything printed there, or says that it is gone", async () => {
    await run();
    print("done\r\n");
    const show = () => bridgePtyCreate(runtime, { sessionId, cwd, ...size, show: true });
    expect(await show()).toMatchObject({ sessionId, reattached: true, replay: "done\r\n$ " });
    expect(changes.slice(1, 2)).toEqual([["PTY_CREATE", { ...size, terminalId: ID }]]);
    bridgePtyKill(runtime, { sessionId });
    gone = true;
    expect(await show()).toMatchObject({ sessionId, missing: true });
  });
});

describe("whether a paired computer runs commands", () => {
  const view = (change: Partial<RemoteHostView> = {}) => ({
    hostId: HOST, name: "studio", hostKeyFingerprint: "SHA256:host", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected: true, state: null,
    grant: { repositories: { web: ["read", "terminal"] } }, pairing: "a".repeat(32), organizationId: null, ...change,
  } as RemoteHostView);
  async function may(revision: number, host = view()) {
    const row = { workspaceId: WS, branch: "zeros/fix", title: "Fix the login", status: "ready", repository: { repositoryId: "web", name: "web" } };
    const bridge = new RemoteHostBridge({ active: () => true, now: () => 1_000, commands: {
      list: async () => ({ enabled: true, hosts: [host] }), resync: async () => ({ ok: true }), history: async () => ({ ok: true, result: { chats: [], hosts: [] } }),
      read: async (_host: string, operation: string) => operation === "workspace.list" ? { ok: true, result: { workspaces: [row] } } : { ok: false, reason: "not-available" },
      operations: async () => ({ ok: true, result: { operations: [{ operation: "PTY_CREATE", revision, state: "available" }] } }),
    } as unknown as RemoteHostCommands });
    bridge.apply({ kind: "hosts", enabled: true, hosts: [host] });
    const off = bridge.rows.subscribe(() => {});
    await vi.waitFor(() => expect(bridge.rows.view()).toHaveLength(1));
    const said = [bridge.mayChange(cwd, "PTY_CREATE")];
    bridge.apply({ kind: "hosts", enabled: true, hosts: [{ ...host, connected: false }] });
    said.push(bridge.mayChange(cwd, "PTY_CREATE"));
    off();
    return said;
  }
  beforeEach(() => { vi.useRealTimers(); });

  it("does with a current Zeros and the right to use its terminal, and says when it is away", async () => {
    expect(await may(2)).toEqual(["yes", "not-connected"]);
  });
  it("doesn't with an older one, which would open a plain terminal instead", async () => {
    expect(await may(1)).toEqual([null, null]);
  });
  it("doesn't for a person who may only read there", async () => {
    expect(await may(2, view({ grant: { repositories: { web: ["read"] } } } as Partial<RemoteHostView>))).toEqual([null, null]);
  });
});
