// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CLOUD_TERMINAL_FRAME_EVENT } from "../../../../../shared/cloud-terminal";
import { DirectTerminals, type TerminalSocket } from "../../../../../electron/cloud-terminal/direct";
import { cloudScopedId, cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import { resetDirectTerminalsForTests } from "../../../platform/bridge/direct-terminals";
import { bridgePtyCommand, bridgePtyEnd, bridgePtyStopCommand, subscribeDirectPtyStreams } from "../../../platform/bridge/pty-bridge";
import { cloudIncoming, cloudOutgoing } from "../../../platform/bridge/cloud-runtime-wire";
import type { RuntimeClient } from "../../../platform/bridge/ws-client";
import { commandBlockKey, CommandRuns, type CommandBlock } from "../command-runs";
import { HiddenSessions } from "../hidden-sessions";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const folder = cloudWorkspaceKey(target), scope = { ...target, root: "/home/user/acme/app", engineWorkspaceId: "engine" };
const block: CommandBlock = { source: "chat", part: "reply", index: 0, text: "pnpm dev" }, key = commandBlockKey(block);
type Frame = Record<string, unknown> & { type: string; id: string; sessionId: string; command?: { run?: string } };

/** A cloud machine that hears both ways to it, with the app's own code on this side of each. */
let alive: Set<string>, ran: string[], heard: string[], grants: boolean, socket: { close(): void }, open: (() => void) | undefined;
let main: DirectTerminals, runs: CommandRuns, relayUp: boolean, answers: boolean, /** The connection died, and nobody noticed. */ dead: boolean;
const pass = (ms = 50) => vi.advanceTimersByTimeAsync(ms);
const written = () => localStorage.getItem("zeros:command-terminals:w");
const phase = () => runs.get(key)?.phase;
const start = () => runs.start(block, { folder, cwd: folder }, { cols: 80, rows: 18 });

function machine(way: string, frame: Frame): object | undefined {
  heard.push(`${way} ${frame.type}`);
  if (frame.type === "PTY_KILL") alive.delete(frame.sessionId);
  if (frame.type !== "PTY_CREATE") return undefined;
  if (frame.command?.run) { ran.push(frame.command.run); alive.add(frame.sessionId); }
  if (!answers) return undefined;
  return alive.has(frame.sessionId) ? { type: "PTY_CREATED", requestId: frame.id, sessionId: frame.sessionId, pid: 1, cwd: scope.root, cols: 80, rows: 18, command: { output: "ready\n" } }
    : { type: "PTY_EXIT", requestId: frame.id, sessionId: frame.sessionId, exitCode: null, signal: null, reason: "not-found" };
}

beforeEach(() => {
  vi.useFakeTimers();
  resetDirectTerminalsForTests();
  localStorage.clear();
  alive = new Set(); ran = []; heard = []; grants = relayUp = answers = true; dead = false; open = undefined;
  const listeners = new Map<string, (payload: unknown) => void>();
  const hear = (frame: object) => listeners.get(CLOUD_TERMINAL_FRAME_EVENT)?.({ workspaceId: target.workspaceId, frame });
  main = new DirectTerminals({
    grant: async () => { if (!grants) throw { status: 503, code: "cloud_workspace_unavailable" }; return { url: "https://machine.example/", portAuth: "port", grant: "grant" } as never; },
    dial: () => {
      const on = new Map<string, (value?: never) => void>();
      const dialed = { readyState: 1, close: () => { dialed.readyState = 3; on.get("close")?.(); }, terminate() {}, on: (event: string, listener: (value?: never) => void) => { on.set(event, listener); },
        send: (data: string) => { if (dead) return; const frame = JSON.parse(data) as Frame, answer = frame.type && machine("direct", frame); if (answer) setTimeout(() => on.get("message")!(JSON.stringify(answer) as never), 1); } };
      open = () => on.get("open")!();
      socket = dialed;
      return dialed as unknown as TerminalSocket;
    },
    frame: (_workspaceId, frame) => hear(frame), reconnected() {}, census() {}, log() {},
  });
  const invoke = async (command: string, args: { workspaceId: string; sessionId: string; frame: unknown; viewing: boolean }) =>
    command === "cloud_terminal_open" ? main.open(args) : command === "cloud_terminal_send" ? main.send(args.workspaceId, args.frame)
      : command === "cloud_terminal_detach" ? main.detach(args.workspaceId, args.sessionId) : undefined;
  Object.assign(window, { __ZEROS_NATIVE__: { invoke, on: (event: string, listener: (payload: unknown) => void) => { listeners.set(event, listener); return () => {}; } } });
  const relay = (frame: object) => {
    if (!relayUp) throw new Error("disconnected");
    const answer = machine("relay", cloudOutgoing(scope, { ...frame }) as Frame);
    return answer && cloudIncoming(scope, { ...answer });
  };
  const bridge = { cloudTerminalScope: () => scope, cloudEngineInstanceId: () => "engine", on: () => () => {}, send: relay,
    request: async (frame: object, { signal }: { signal?: AbortSignal } = {}) => { signal?.throwIfAborted(); return relay({ ...frame, id: "asked" }); }, requestConnected: async (frame: object) => relay({ ...frame, id: "asked" }) } as unknown as RuntimeClient;
  const hidden = new HiddenSessions({ storage: localStorage, online: () => relayUp, follow: () => () => {}, end: (sessionId, cwd) => bridgePtyEnd(bridge, { sessionId, cwd }) });
  hidden.own("w");
  runs = new CommandRuns({ command: args => bridgePtyCommand(bridge, args), stop: sessionId => void bridgePtyStopCommand(bridge, { sessionId }), session: (_cwd, name) => cloudScopedId(target, name),
    online: () => relayUp, gone: () => false, follow: () => () => {}, wake: async () => true, hidden, save() {} });
  subscribeDirectPtyStreams({ exit: event => runs.exit(event) });
});
afterEach(() => {
  runs.dispose();
  main.reset();
  delete (window as { __ZEROS_NATIVE__?: unknown }).__ZEROS_NATIVE__;
  vi.useRealTimers();
});

it.each([
  ["Stop", () => runs.stop(key), "ended"],
  ["a deleted chat", () => runs.forget(() => true), undefined],
])("never sends a command after %s while its connection still opens", async (_what, act, after) => {
  start();
  await pass();
  act();
  await pass();
  open!();
  await pass(20_000);
  expect([ran, alive.size, phase(), written()]).toEqual([[], 0, after, null]);
});

it("never sends one over the relay either, when that is what the connection comes to", async () => {
  start();
  await pass();
  runs.stop(key);
  await pass(20_000);
  expect([ran, phase()]).toEqual([[], "ended"]);
});

it("ends one that went out just before Stop", async () => {
  answers = false;
  start();
  await pass();
  open!();
  await pass();
  expect(ran).toEqual(["pnpm dev"]);
  runs.stop(key);
  await pass(20_000);
  expect([alive.size, runs.get(key)?.end]).toEqual([0, { exitCode: null, stopped: true }]);
  // Until it says so, nobody knows.
  expect(written()).not.toBeNull();
  answers = true;
  await pass(10_000);
  expect(written()).toBeNull();
});

async function running() {
  start();
  await pass();
  open!();
  await pass();
  expect([phase(), alive.size, heard]).toEqual(["running", 1, ["direct PTY_CREATE"]]);
}

it.each([
  ["Stop", () => runs.stop(key)],
  ["a deleted chat", () => runs.forget(() => true)],
])("ends one with %s also while its connection sleeps", async (_what, act) => {
  await running();
  main.setViewing(target.workspaceId, false);
  await pass(130_000);
  socket.close();
  await pass();
  act();
  await pass();
  expect(heard[1]).toBe("relay PTY_KILL");
  expect(alive.size).toBe(0);
});

it("ends one of a deleted chat also when its connection died and nobody noticed", async () => {
  await running();
  dead = true;
  runs.forget(() => true);
  await pass(30_000);
  expect([alive.size, written()]).toEqual([0, null]);
});

it("keeps what it couldn't end written down until it can", async () => {
  await running();
  main.setViewing(target.workspaceId, false);
  await pass(130_000);
  socket.close();
  relayUp = false;
  runs.forget(() => true);
  await pass();
  expect([alive.size, JSON.parse(written()!)]).toEqual([1, [expect.objectContaining({ owed: expect.any(Number) })]]);
});

it("goes on over the relay when the direct connection is lost for good", async () => {
  await running();
  grants = false;
  socket.close();
  await pass(200_000);
  expect([phase(), alive.size, runs.output(key)!.read().data]).toEqual(["running", 1, "ready\n"]);
  runs.stop(key);
  await pass();
  expect(heard.at(-1)).toBe("relay PTY_KILL");
});
