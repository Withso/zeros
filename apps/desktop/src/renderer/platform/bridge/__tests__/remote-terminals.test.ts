import { describeWorkbenchFailure } from "../../../shell/workbench/tab-status-model";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { WorkspaceScope } from "@zeros/protocol/workspace-client";
import { RuntimeClient } from "../ws-client";
import { WorkspaceRuntimeClient, type CloudPeer } from "../workspace-runtime-client";
import { RemoteHostBridge, type RemoteHostCommands, type RemoteHostView } from "../remote-host-bridge";
import {
  bridgePtyClear, bridgePtyCreate, bridgePtyKill, bridgePtyResize, bridgePtyTerminals, bridgePtyWrite, subscribeBridgePtyData, subscribeBridgePtyExit, watchRemoteTerminalView,
} from "../pty-bridge";
import { setRemoteRouter } from "../remote-router";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WS = "22222222-2222-4222-8222-222222222222";
const target = { hostId: HOST, workspaceId: WS };
const key = remoteWorkspaceKey(target);
const tab = remoteScopedId(target, "pty-1");
const shellId = (n: number) => `66666666-6666-4666-8666-${String(n).padStart(12, "0")}`;
const row = { workspaceId: WS, branch: "zeros/fix", title: null, status: "ready", repository: { repositoryId: "web", name: "web" } };
const scope: WorkspaceScope = {
  placement: "remote", accountId: "acct_1", owner: "personal", ownerId: "acct_1", projectId: "web", repositoryId: "web", workspaceId: WS, chatId: WS,
  hostId: HOST, profileId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", deviceId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", grantEpoch: 1, pairingId: "alias",
  bindingGeneration: 3, accessRevision: "grant-1",
};
const view = (change: Partial<RemoteHostView> = {}): RemoteHostView => ({
  hostId: HOST, name: "studio", hostKeyFingerprint: "SHA256:host", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected: true, state: null,
  grant: { repositories: { web: ["read", "edit", "terminal"] } }, pairing: "a".repeat(32), ...change,
});
type Answer = { ok: boolean; reason?: string; result?: unknown; operationId?: string };
type Params = { terminalId: string; after?: number; data: string; cols: number; rows: number };

/** Answers as engine/host/terminals.ts does, and echoes what is typed. */
class Computer {
  readonly shells = new Map<string, string>();
  readonly changes: [string, Partial<Params>][] = [];
  refuse: string | undefined;
  answer: ((operation: string, run: () => Answer) => Answer | Promise<Answer>) | undefined;
  private opened = 0;
  readonly operate = vi.fn(async (_host: string, operation: string, _destination: unknown, params: Params): Promise<Answer> => {
    this.changes.push([operation, params]);
    const run = () => ({ operationId: crypto.randomUUID(), ...this.run(operation, params) });
    return this.answer ? this.answer(operation, run) : run();
  });
  readonly read = vi.fn(async (_host: string, operation: string, _destination: unknown, params: Partial<Params>): Promise<Answer> => {
    expect(operation).toBe("PTY_LIST");
    if (this.refuse) return { ok: false, reason: this.refuse };
    if (!params.terminalId) return { ok: true, result: { terminals: [...this.shells.keys()].map(terminalId => ({ terminalId })) } };
    const output = this.shells.get(params.terminalId);
    if (output === undefined) return { ok: false, reason: "failed" };
    const after = params.after ?? 0, page = output.slice(after, after + 32_768);
    return { ok: true, result: { terminalId: params.terminalId, output: page, next: after + page.length, gap: false } };
  });
  private run(operation: string, { terminalId, data }: Params): Answer {
    if (operation === "PTY_CREATE") {
      const id = shellId(++this.opened);
      this.shells.set(id, "$ ");
      return { ok: true, result: { terminalId: id } };
    }
    if (!this.shells.has(terminalId)) return { ok: false, reason: "failed" };
    if (operation === "PTY_WRITE" && data !== undefined) this.shells.set(terminalId, this.shells.get(terminalId)! + data);
    if (operation === "PTY_KILL") this.shells.delete(terminalId);
    return { ok: true, result: { terminalId } };
  }
}

let computer: Computer, bridge: RemoteHostBridge, runtime: WorkspaceRuntimeClient;
let elsewhere: ReturnType<typeof vi.fn>[];
let shown: string, ends: string[];
beforeEach(() => {
  vi.useFakeTimers();
  computer = new Computer();
  const no = vi.fn(async () => ({ ok: false, reason: "not-available" }));
  bridge = new RemoteHostBridge({
    active: () => true, now: () => 1_000,
    commands: {
      list: no, connect: no, answer: no, pending: no, resync: no, uncertain: no, checkStatus: no, retry: no, dismiss: no,
      open: vi.fn(async () => ({ ok: true, result: { scope, workspace: row } })), operations: async () => ({ ok: false, reason: "not-available" }),
      read: computer.read, operate: computer.operate,
    } as unknown as RemoteHostCommands,
  });
  bridge.apply({ kind: "hosts", enabled: true, hosts: [view()] });
  setRemoteRouter(bridge);
  const invoke = vi.fn(), openPeer = vi.fn();
  vi.stubGlobal("window", { __ZEROS_NATIVE__: { invoke, on: () => () => {} } });
  elsewhere = [invoke, openPeer, ...(["request", "requestConnected", "send"] as const).map(name => vi.spyOn(RuntimeClient.prototype, name) as never)];
  runtime = new WorkspaceRuntimeClient({ open: openPeer as unknown as () => Promise<CloudPeer>, workspaces: () => [] });
  shown = ""; ends = [];
  subscribeBridgePtyData(runtime, event => { if (event.sessionId === tab) shown += event.data; });
  subscribeBridgePtyExit(runtime, event => ends.push(event.sessionId));
});
afterEach(() => {
  for (const call of elsewhere) expect(call).not.toHaveBeenCalled();
  setRemoteRouter(null);
  bridge.close();
  runtime.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const open = (sessionId = tab, size = { cols: 80, rows: 24 }) => bridgePtyCreate(runtime, { sessionId, cwd: key, ...size });
const soon = () => vi.advanceTimersByTimeAsync(200);
const writes = () => computer.changes.filter(([operation]) => operation === "PTY_WRITE").map(([, params]) => params.data);

describe("a terminal on a paired computer", () => {
  it.each([
    ["workspace-terminal-limit", "Four terminals are open in this workspace. Close one and try again."],
    ["host-terminal-limit", "Too many terminals are open on studio. Close one and try again."],
    ["host-run-limit", "Too many commands are running on studio. Stop one and try again."],
    ["host-operation-failed", "Couldn't load the terminal."], // Older computer.
  ])("offers a retry after %s without displaying arbitrary host text", async (code, message) => {
    computer.answer = () => ({ ok: false, reason: "failed", error: { code, message: "untrusted" } });
    const error = await open().catch(error => error);
    expect(describeWorkbenchFailure("terminal", error)).toMatchObject({ tone: "error", action: "Retry", message });
    computer.answer = undefined;
    expect(await open()).toMatchObject({ sessionId: tab });
  });

  it("opens there, shows what it prints, and takes typing, a new size and closing", async () => {
    const stop = watchRemoteTerminalView(tab, true);
    expect(await open()).toMatchObject({ sessionId: tab, cwd: key, cols: 80, rows: 24 });
    await soon();
    expect(shown).toBe("$ ");
    bridgePtyWrite(runtime, { sessionId: tab, data: "ls\r", inputSource: "user" });
    bridgePtyResize(runtime, { sessionId: tab, cols: 900, rows: 1 });
    await soon();
    expect(shown).toBe("$ ls\r");
    bridgePtyKill(runtime, { sessionId: tab });
    await soon();
    const terminalId = shellId(1);
    expect(computer.changes).toEqual([
      ["PTY_CREATE", { cols: 80, rows: 24 }], ["PTY_WRITE", { terminalId, data: "ls\r" }],
      ["PTY_RESIZE", { terminalId, cols: 500, rows: 2 }], ["PTY_KILL", { terminalId }],
    ]);
    for (const [host, , destination] of computer.operate.mock.calls) expect([host, destination]).toEqual([HOST, { kind: "workspace", ...target }]);
    expect(ends).toEqual([]);
    stop();
  });

  it("sends typing in order, one write at a time, without splitting a character", async () => {
    await open();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    computer.answer = async (_operation, run) => { await held; return run(); };
    const long = `${"x".repeat(8191)}😀tail`;
    for (const data of ["a", "b", long]) bridgePtyWrite(runtime, { sessionId: tab, data });
    await soon();
    expect(writes()).toEqual(["a"]);
    release();
    await soon();
    expect(writes().slice(1).join("")).toBe(`b${long}`);
    for (const data of writes()) {
      expect(data!.length).toBeLessThanOrEqual(8192);
      expect(data).not.toMatch(/[\uD800-\uDFFF]/u);
    }
  });

  it.each(["current", "older"])("clears up to what was shown, in turn with typing, on a computer with %s Zeros", async version => {
    watchRemoteTerminalView(tab, true);
    await open();
    await soon();
    computer.answer = (operation, run) => version === "older" && operation === "PTY_WRITE" && !("data" in computer.changes.at(-1)![1])
      ? { ok: false, reason: "invalid-params" } : run();
    bridgePtyWrite(runtime, { sessionId: tab, data: "ls\r" });
    bridgePtyClear(runtime, { sessionId: tab });
    bridgePtyWrite(runtime, { sessionId: tab, data: "pwd\r" });
    await soon();
    const terminalId = shellId(1);
    expect(computer.changes.slice(1)).toEqual([["PTY_WRITE", { terminalId, data: "ls\r" }],
      ["PTY_WRITE", { terminalId, clear: 2 }], ["PTY_WRITE", { terminalId, data: "pwd\r" }]]);
    expect(shown).toBe("$ ls\rpwd\r");
  });

  it("never sends a write again when its reply was lost, nor what was typed after it", async () => {
    await open();
    computer.answer = (_operation, run) => { run(); return { ok: false, reason: "uncertain", operationId: crypto.randomUUID() }; };
    bridgePtyWrite(runtime, { sessionId: tab, data: "rm " });
    bridgePtyWrite(runtime, { sessionId: tab, data: "-r build\r" });
    await soon();
    computer.answer = undefined;
    bridgePtyWrite(runtime, { sessionId: tab, data: "pwd\r" });
    await soon();
    expect(writes()).toEqual(["rm ", "pwd\r"]);
  });

  it("reads output only while it is shown, and then shows what it missed", async () => {
    await open();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(computer.read).not.toHaveBeenCalled();
    computer.shells.set(shellId(1), "$ built\n");
    const stop = watchRemoteTerminalView(tab, true);
    await soon();
    expect(shown).toBe("$ built\n");
    stop();
    computer.read.mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(computer.read.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("asks at most once a second while nothing is printed", async () => {
    watchRemoteTerminalView(tab, true);
    await open();
    await vi.advanceTimersByTimeAsync(5_000);
    computer.read.mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(computer.read.mock.calls.length).toBeLessThanOrEqual(10);
  });

  it("looks at the workspace again once a command's output has come to rest", async () => {
    const looks: unknown[] = [];
    onTestFinished(runtime.on("DB_CHANGED", message => looks.push([(message as { kinds?: unknown }).kinds, (message as { workspaceIds?: unknown }).workspaceIds])));
    const type = (data: string) => bridgePtyWrite(runtime, { sessionId: tab, data, inputSource: "user" });
    const print = (text: string) => computer.shells.set(shellId(1), computer.shells.get(shellId(1))! + text);
    const stop = watchRemoteTerminalView(tab, true);
    await open();
    type("echo two > two.txt");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(looks).toEqual([]);
    type("\r");
    await soon();
    expect(looks).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(looks).toEqual([[["workspaces"], [key]]]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(looks).toHaveLength(1);

    // One that goes on printing by itself is looked at now and then.
    type("npm run dev\r");
    for (let second = 0; second < 60; second += 3) {
      print("GET /\n");
      await vi.advanceTimersByTimeAsync(3_000);
    }
    expect(looks.length).toBeGreaterThan(3);
    expect(looks.length).toBeLessThan(7);
    // What commands do is seen sooner, also of two right after each other.
    await vi.advanceTimersByTimeAsync(20_000);
    const before = looks.length;
    type("\x03touch b.txt\r");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(looks).toHaveLength(before + 1);
    type("touch c.txt\r");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(looks).toHaveLength(before + 1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(looks).toHaveLength(before + 2);
    stop();
  });

  it("keeps the shell alive if a program prints the closing line", async () => {
    await open();
    const line = "\r\n\x1b[2mZeros closed this idle terminal.\x1b[0m\r\n";
    computer.shells.set(shellId(1), line);
    watchRemoteTerminalView(tab, true);
    await soon();
    expect(shown).toBe(line);
    expect(ends).toEqual([]);
  });

  it.each([false, true])("reports an idle closure after hiding, including on replay (%s)", async reattach => {
    await open();
    const line = "\r\n\x1b[2mZeros closed this idle terminal.\x1b[0m\r\n";
    computer.shells.clear();
    const read = computer.read.getMockImplementation()!;
    computer.read.mockImplementation(async (host, op, destination, params) =>
      params.terminalId && !params.after ? { ok: true, result: { terminalId: params.terminalId, output: line, next: line.length, gap: false } } :
        read(host, op, destination, params));
    const exit = vi.fn();
    onTestFinished(subscribeBridgePtyExit(runtime, exit));
    if (reattach) expect(await open()).toMatchObject({ reattached: true });
    watchRemoteTerminalView(tab, true);
    await soon();
    expect(exit).toHaveBeenCalledWith(expect.objectContaining({ sessionId: tab, idle: true }));
    expect(ends).toEqual([tab]);
    expect(computer.shells.size).toBe(0);
    expect(shown).toBe("");
  });

  it.each([false, true])("retries a lost ending even if the live list is empty (reattach %s)", async reattach => {
    await open();
    computer.shells.clear();
    const read = computer.read.getMockImplementation()!;
    const line = "\r\n\x1b[2mZeros closed this idle terminal.\x1b[0m\r\n";
    let attempts = 0;
    computer.read.mockImplementation(async (host, op, destination, params) => {
      if (!params.terminalId) return read(host, op, destination, params);
      if (++attempts === 1) return { ok: false, reason: "failed" };
      if (attempts < 4) throw new Error("disconnected");
      return { ok: true, result: { terminalId: params.terminalId, output: line, next: line.length, gap: false } };
    });
    const exit = vi.fn();
    onTestFinished(subscribeBridgePtyExit(runtime, exit));
    if (reattach) expect(await open()).toMatchObject({ reattached: true });
    watchRemoteTerminalView(tab, true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ends).toEqual([tab]);
    expect(exit).toHaveBeenCalledWith(expect.objectContaining({ sessionId: tab, idle: true }));
    expect(computer.changes.filter(([op]) => op === "PTY_CREATE")).toHaveLength(1);
  });

  it("reattaches to a shell that exited normally without replacing it", async () => {
    await open();
    computer.shells.clear();
    expect(await open()).toMatchObject({ reattached: true });
    watchRemoteTerminalView(tab, true);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(ends).toEqual([tab]);
    expect(computer.shells.size).toBe(0);
  });

  it("says when the shell ended, keeps its tab, and opens another only when asked", async () => {
    watchRemoteTerminalView(tab, true);
    await open();
    computer.shells.clear();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(ends).toEqual([tab]);
    expect(await bridgePtyTerminals(runtime, key)).toMatchObject([{ sessionId: tab, exited: true }]);
    expect(() => bridgePtyWrite(runtime, { sessionId: tab, data: "x" })).toThrow();
    expect(computer.shells.size).toBe(0);
    expect(await open()).not.toHaveProperty("reattached");
    expect(await bridgePtyTerminals(runtime, key)).toEqual([{ sessionId: tab, workspaceId: key, cwd: key, createdAt: 0 }]);
  });

  it("shows again a shell this window did not open, all pages of it", async () => {
    computer.shells.set(shellId(9), "y".repeat(70_000));
    const [listed] = await bridgePtyTerminals(runtime, key);
    expect(listed!.sessionId).toBe(remoteScopedId(target, shellId(9)));
    expect(await open(listed!.sessionId)).toMatchObject({ reattached: true, replay: "y".repeat(70_000) });
    expect(computer.changes).toEqual([["PTY_RESIZE", { terminalId: shellId(9), cols: 80, rows: 24 }]]);
  });

  it("lists a shell once while its opening is still on the way", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    computer.answer = async (_operation, run) => { const answer = run(); await held; return answer; };
    const opening = open(), listing = bridgePtyTerminals(runtime, key);
    await soon();
    release();
    await opening;
    expect((await listing).map(row => row.sessionId)).toEqual([tab]);
  });

  it("closes the shell when its tab was closed before it opened", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    computer.answer = async (_operation, run) => { const answer = run(); await held; return answer; };
    const opening = open();
    await soon();
    bridgePtyKill(runtime, { sessionId: tab });
    release();
    await opening;
    await soon();
    expect(computer.shells.size).toBe(0);
    computer.shells.set(shellId(9), "$ ");
    const again = remoteScopedId(target, shellId(9)), showing = open(again);
    bridgePtyKill(runtime, { sessionId: again });
    await showing;
    await soon();
    expect(computer.shells.size).toBe(0);
  });

  it("opens none, and says why, when the computer refuses", async () => {
    computer.answer = () => ({ ok: false, reason: "capability-not-granted" });
    await expect(open()).rejects.toMatchObject({ code: "REMOTE_REFUSED", reason: "capability-not-granted" });
    expect(() => bridgePtyWrite(runtime, { sessionId: tab, data: "x" })).toThrow();
    await expect(bridgePtyCreate(runtime, { sessionId: tab, cwd: `${key}/src`, cols: 80, rows: 24 })).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    await expect(bridgePtyCreate(runtime, { sessionId: tab, cwd: "/Users/me/web", cols: 80, rows: 24 })).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    expect(computer.shells.size).toBe(0);
  });

  it("ends when access is taken away, and waits through a lost connection", async () => {
    watchRemoteTerminalView(tab, true);
    await open();
    await soon();
    bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ connected: false })] });
    computer.read.mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(computer.read).not.toHaveBeenCalled();
    expect(ends).toEqual([]);
    bridge.apply({ kind: "hosts", enabled: true, hosts: [view()] });
    computer.shells.set(shellId(1), "$ still here");
    await soon();
    expect(shown).toBe("$ still here");
    computer.refuse = "capability-not-granted";
    await vi.advanceTimersByTimeAsync(3_000);
    expect(ends).toEqual([tab]);
  });

  it("stops everything when the feature goes off", async () => {
    watchRemoteTerminalView(tab, true);
    await open();
    bridge.close();
    computer.read.mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(computer.read).not.toHaveBeenCalled();
    expect(() => bridgePtyWrite(runtime, { sessionId: tab, data: "x" })).toThrow();
  });
});

it("reads full terminal pages from an older computer without the idle wait", async () => {
  await open();
  const text = "x".repeat(3 * 32_768) + "end";
  computer.shells.set(shellId(1), text);
  const stop = watchRemoteTerminalView(tab, true);
  await vi.advanceTimersByTimeAsync(10);
  stop();
  expect(shown.length).toBe(text.length);
  expect(shown === text).toBe(true);
});

it("attaches after one buffer even if the program keeps printing during replay", async () => {
  const text = "x".repeat(10 * 32_768) + "end";
  computer.shells.set(shellId(9), text);
  const [listed] = await bridgePtyTerminals(runtime, key);
  const attached = await open(listed!.sessionId);
  expect(attached?.replay?.length).toBe(256 * 1024);
  expect(computer.read.mock.calls.at(-1)?.[3]).toMatchObject({ after: 7 * 32_768 });
});
