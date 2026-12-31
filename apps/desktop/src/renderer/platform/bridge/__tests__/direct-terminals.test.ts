// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_TERMINAL_FRAME_EVENT, CLOUD_TERMINAL_RECONNECTED_EVENT } from "../../../../../shared/cloud-terminal";
import { cloudScopedId, cloudWorkspaceKey } from "../cloud-workspace-key";
import { isDirectPty, onDirectPtyReconnected, resetDirectTerminalsForTests, watchCloudTerminalView } from "../direct-terminals";
import { bridgePtyClear, bridgePtyCommand, bridgePtyCreate, bridgePtyKill, bridgePtyResize, bridgePtyStopCommand, bridgePtyWrite } from "../pty-bridge";
import { onPtyData, onPtyExit } from "../../pty";
import { recordCloudFileEdit } from "../../../state/cloud-file-edit-activity";
import type { RuntimeClient } from "../ws-client";

vi.mock("../../../state/cloud-file-edit-activity", () => ({ recordCloudFileEdit: vi.fn(async () => {}) }));

const ORG = "11111111-1111-4111-8111-111111111111", WS = "22222222-2222-4222-8222-222222222222";
const target = { organizationId: ORG, workspaceId: WS };
const folder = cloudWorkspaceKey(target);
const scope = { ...target, root: "/home/user/acme/app", engineWorkspaceId: "engine-ws" };
const session = (id: string) => cloudScopedId(target, id);

let listeners: Map<string, (payload: unknown) => void>;
let invoke: ReturnType<typeof vi.fn>;
let openReply: unknown;
function native() {
  listeners = new Map();
  openReply = { direct: true };
  invoke = vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "cloud_terminal_open") return openReply;
    if (cmd === "cloud_terminal_send") {
      const frame = args.frame as Record<string, unknown>;
      if (frame.type === "PTY_CREATE") queueMicrotask(() => emit({ workspaceId: WS, frame: { type: "PTY_CREATED", requestId: frame.id,
        sessionId: frame.sessionId, pid: 7, cwd: scope.root, cols: 80, rows: 24 } }));
      return true;
    }
    return true;
  });
  (window as unknown as { __ZEROS_NATIVE__: unknown }).__ZEROS_NATIVE__ = {
    invoke,
    on: (event: string, handler: (payload: unknown) => void) => { listeners.set(event, handler); return () => listeners.delete(event); },
  };
}
const emit = (payload: unknown) => listeners.get(CLOUD_TERMINAL_FRAME_EVENT)?.(payload);
const calls = (cmd: string) => invoke.mock.calls.filter(([name]) => name === cmd).map(([, args]) => args as Record<string, unknown>);

function bridge() {
  return {
    cloudTerminalScope: vi.fn(() => scope),
    cloudEngineInstanceId: vi.fn(() => "engine-1"),
    request: vi.fn(async (message: Record<string, unknown>) => ({ type: "PTY_CREATED", requestId: "r", sessionId: message.sessionId,
      pid: 9, cwd: folder, cols: 80, rows: 24 })),
    send: vi.fn(),
    on: vi.fn(() => () => {}),
  };
}
const create = (client: ReturnType<typeof bridge>, id: string, extra: Record<string, unknown> = {}) =>
  bridgePtyCreate(client as unknown as RuntimeClient, { sessionId: session(id), cwd: folder, cols: 80, rows: 24, ...extra });

beforeEach(() => { resetDirectTerminalsForTests(); native(); vi.mocked(recordCloudFileEdit).mockClear(); });
afterEach(() => { delete (window as unknown as { __ZEROS_NATIVE__?: unknown }).__ZEROS_NATIVE__; });

describe("a cloud terminal's transport", () => {
  it("runs on the direct socket when main opens it, translating frames as the relay does", async () => {
    const client = bridge();
    const info = await create(client, "t1", { restore: true });
    expect(info).toMatchObject({ sessionId: session("t1"), pid: 7, cwd: folder });
    expect(calls("cloud_terminal_open")).toEqual([{ workspaceId: WS, sessionId: "t1", revision: "|engine-1" }]);
    const [sent] = calls("cloud_terminal_send");
    expect(sent).toMatchObject({ workspaceId: WS, frame: { type: "PTY_CREATE", sessionId: "t1", cwd: scope.root, restore: true, source: "browser" } });
    expect(client.request).not.toHaveBeenCalled();
    expect(isDirectPty(session("t1"))).toBe(true);

    bridgePtyWrite(client as unknown as RuntimeClient, { sessionId: session("t1"), data: "ls\r" });
    bridgePtyResize(client as unknown as RuntimeClient, { sessionId: session("t1"), cols: 100, rows: 30 });
    expect(client.send).not.toHaveBeenCalled();
    expect(calls("cloud_terminal_send").slice(1).map(args => (args.frame as Record<string, unknown>).type)).toEqual(["PTY_WRITE", "PTY_RESIZE"]);
    expect((calls("cloud_terminal_send")[1]!.frame as Record<string, unknown>).sessionId).toBe("t1");
  });

  it("uses the relay when main refuses, and keeps it for the terminal's life", async () => {
    const client = bridge();
    openReply = { direct: false, reason: "rate_limited" };
    expect(await create(client, "t1")).toMatchObject({ pid: 9 });
    openReply = { direct: true };
    expect(await create(client, "t1")).toMatchObject({ pid: 9 });
    expect(calls("cloud_terminal_open")).toHaveLength(1);
    expect(client.request).toHaveBeenCalledTimes(2);
    bridgePtyWrite(client as unknown as RuntimeClient, { sessionId: session("t1"), data: "x" });
    expect(client.send).toHaveBeenCalledWith(expect.objectContaining({ type: "PTY_WRITE", sessionId: session("t1") }));
    expect(calls("cloud_terminal_send")).toEqual([]);
  });

  // The relay marks a person from the keys it carries. A direct key never passes it, so the app says it.
  it("tells the server about a person's keys on the direct socket only", async () => {
    const client = bridge(), asClient = client as unknown as RuntimeClient;
    const write = (sessionId: string, data: string, inputSource?: "user" | "auto") => bridgePtyWrite(asClient, { sessionId, data, inputSource });
    await create(client, "t1");
    openReply = { direct: false, reason: "rate_limited" };
    await create(client, "t2");
    write(session("t1"), "\u001b[1;1R", "auto");
    write(session("t1"), "", "user");
    bridgePtyClear(asClient, { sessionId: session("t1") });
    bridgePtyResize(asClient, { sessionId: session("t1"), cols: 100, rows: 30 });
    write(session("t2"), "ls\r", "user");
    write("local-1", "ls\r", "user");
    expect(recordCloudFileEdit).not.toHaveBeenCalled();
    write(session("t1"), "l", "user");
    write(session("t1"), "s");
    expect(vi.mocked(recordCloudFileEdit).mock.calls).toEqual([[folder], [folder]]);
  });

  it("clears with an empty write on the direct socket, the relay and the Local engine, and hears a clear back", async () => {
    const client = bridge(), asClient = client as unknown as RuntimeClient, seen: unknown[] = [];
    const off = await onPtyData(event => seen.push(event));
    await create(client, "t1");
    openReply = { direct: false, reason: "rate_limited" };
    await create(client, "t2");
    bridgePtyClear(asClient, { sessionId: session("t1") });
    expect(client.send).not.toHaveBeenCalled();
    bridgePtyClear(asClient, { sessionId: session("t2") });
    bridgePtyClear(asClient, { sessionId: "local-1" });
    const direct = (calls("cloud_terminal_send").at(-1)!.frame as Record<string, unknown>);
    // No inputSource: the relay joins writes that share one, and would drop the clear.
    for (const [frame, sessionId] of [[direct, "t1"], [client.send.mock.calls[0]![0], session("t2")], [client.send.mock.calls[1]![0], "local-1"]] as const) {
      expect(frame).toMatchObject({ type: "PTY_WRITE", sessionId, data: "", clear: true });
      expect(frame).not.toHaveProperty("inputSource");
    }
    emit({ workspaceId: WS, frame: { type: "PTY_DATA", sessionId: "t1", data: "", clear: true, outputOffset: 7 } });
    emit({ workspaceId: WS, frame: { type: "PTY_DATA", sessionId: "t1", data: "x", clear: "no", outputOffset: 8 } });
    expect(seen).toEqual([{ sessionId: session("t1"), data: "", clear: true, outputOffset: 7 }, { sessionId: session("t1"), data: "x", outputOffset: 8 }]);
    off();
  });

  it("sends the scrollback size on the direct socket, the relay and the Local engine", async () => {
    const scrollbackBytes = 10 * 1024 * 1024;
    const client = bridge();
    await create(client, "t1", { scrollbackBytes });
    expect((calls("cloud_terminal_send")[0]!.frame as Record<string, unknown>).scrollbackBytes).toBe(scrollbackBytes);
    openReply = { direct: false, reason: "rate_limited" };
    await create(client, "t2", { scrollbackBytes });
    await bridgePtyCreate(client as unknown as RuntimeClient, { sessionId: "local-1", cwd: "/Users/me/app", cols: 80, rows: 24, scrollbackBytes });
    expect(client.request.mock.calls.map(([message]) => message.scrollbackBytes)).toEqual([scrollbackBytes, scrollbackBytes]);
  });

  it("keeps a direct terminal direct across a reattach and does not ask again", async () => {
    const client = bridge();
    await create(client, "t1");
    await create(client, "t1");
    expect(calls("cloud_terminal_open")).toHaveLength(1);
    expect(calls("cloud_terminal_send")).toHaveLength(2);
    expect(client.request).not.toHaveBeenCalled();
  });

  it("leaves one-shot, sign-in and Local terminals on their bridge", async () => {
    const client = bridge();
    await create(client, "e1", { ephemeral: true });
    await bridgePtyCreate(client as unknown as RuntimeClient, { sessionId: "local-1", cwd: "/Users/me/app", cols: 80, rows: 24 });
    expect(calls("cloud_terminal_open")).toEqual([]);
    expect(client.request).toHaveBeenCalledTimes(2);
  });

  it("uses the relay outside the Mac app", async () => {
    delete (window as unknown as { __ZEROS_NATIVE__?: unknown }).__ZEROS_NATIVE__;
    const client = bridge();
    expect(await create(client, "t1")).toMatchObject({ pid: 9 });
  });

  it("returns no terminal when the worker refuses the create, as the relay does", async () => {
    const client = bridge();
    invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === "cloud_terminal_open") return { direct: true };
      const frame = args.frame as Record<string, unknown> | undefined;
      if (frame?.type === "PTY_CREATE") queueMicrotask(() => emit({ workspaceId: WS, frame: { type: "PTY_EXIT", sessionId: "t1",
        exitCode: 1, signal: null, reason: "spawn-failed" } }));
      return true;
    });
    expect(await create(client, "t1")).toBeNull();
    expect(calls("cloud_terminal_detach")).toEqual([{ workspaceId: WS, sessionId: "t1" }]);
    expect(isDirectPty(session("t1"))).toBe(false);
  });
});

describe("resuming a kept view", () => {
  const resumeFrom = { outputStream: "stream-1", outputOffset: 42 };
  it("sends the last applied position on the direct create and reports a resumed reply", async () => {
    const client = bridge();
    await create(client, "t1");
    invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === "cloud_terminal_open") return { direct: true };
      const frame = args.frame as Record<string, unknown> | undefined;
      if (frame?.type === "PTY_CREATE") queueMicrotask(() => emit({ workspaceId: WS, frame: { type: "PTY_CREATED", requestId: frame.id,
        sessionId: "t1", pid: 7, cwd: scope.root, cols: 80, rows: 24, reattached: true, replay: "missed", resumed: true,
        outputStream: "stream-1", outputOffset: 48 } }));
      return true;
    });
    const info = await create(client, "t1", { resumeFrom });
    expect((calls("cloud_terminal_send").at(-1)!.frame as Record<string, unknown>)).toMatchObject({ type: "PTY_CREATE", outputStream: "stream-1", outputOffset: 42 });
    expect(info).toMatchObject({ resumed: true, replay: "missed", outputStream: "stream-1", outputOffset: 48 });
  });

  it("never treats a reply as resumed unless the create asked, and never sends a position on the relay", async () => {
    const client = bridge();
    openReply = { direct: false, reason: "route_missing" };
    client.request.mockResolvedValueOnce({ type: "PTY_CREATED", requestId: "r", sessionId: session("t1"), pid: 9, cwd: folder, cols: 80, rows: 24,
      resumed: true, replay: "x" } as never);
    const info = await create(client, "t1", { resumeFrom });
    expect(client.request.mock.calls[0]![0]).not.toHaveProperty("outputStream");
    expect(info).not.toHaveProperty("resumed");
  });

  it("carries each output frame's offset to the subscribers", async () => {
    const client = bridge();
    const data: unknown[] = [];
    const off = await onPtyData(event => data.push(event));
    await create(client, "t1");
    emit({ workspaceId: WS, frame: { type: "PTY_DATA", sessionId: "t1", data: "a", outputOffset: 1 } });
    emit({ workspaceId: WS, frame: { type: "PTY_DATA", sessionId: "t1", data: "b", outputOffset: -1 } });
    expect(data).toEqual([{ sessionId: session("t1"), data: "a", outputOffset: 1 }, { sessionId: session("t1"), data: "b" }]);
    off();
  });
});

describe("a direct terminal's output", () => {
  it("reaches the shared data and exit subscribers, and its exit detaches it", async () => {
    const client = bridge();
    const data: unknown[] = [], exits: unknown[] = [];
    const offData = await onPtyData(event => data.push(event));
    const offExit = await onPtyExit(event => exits.push(event));
    await create(client, "t1");
    emit({ workspaceId: WS, frame: { type: "PTY_DATA", sessionId: "t1", data: "hello" } });
    emit({ workspaceId: WS, frame: { type: "PTY_DATA", sessionId: "unknown", data: "x" } });
    emit({ workspaceId: "33333333-3333-4333-8333-333333333333", frame: { type: "PTY_DATA", sessionId: "t1", data: "x" } });
    emit({ workspaceId: WS, frame: { type: "PTY_EXIT", sessionId: "t1", exitCode: null, signal: null, reason: "host-lost" } });
    expect(data).toEqual([{ sessionId: session("t1"), data: "hello" }]);
    expect(exits).toEqual([{ sessionId: session("t1"), exitCode: null, signal: null, reason: "host-lost" }]);
    expect(calls("cloud_terminal_detach")).toEqual([{ workspaceId: WS, sessionId: "t1" }]);
    // After its exit, a restart chooses its transport again.
    await create(client, "t1");
    expect(calls("cloud_terminal_open")).toHaveLength(2);
    offData(); offExit();
  });

  it("kills a direct terminal on its socket", async () => {
    const client = bridge();
    await create(client, "t1");
    bridgePtyKill(client as unknown as RuntimeClient, { sessionId: session("t1") });
    expect(client.send).not.toHaveBeenCalled();
    expect((calls("cloud_terminal_send").at(-1)!.frame as Record<string, unknown>).type).toBe("PTY_KILL");
  });

  it("tells a folder's terminals when its direct socket is back", async () => {
    const seen: string[] = [];
    const off = onDirectPtyReconnected(folder, () => seen.push("reattach"));
    await Promise.resolve(); await Promise.resolve();
    listeners.get(CLOUD_TERMINAL_RECONNECTED_EVENT)?.({ workspaceId: "33333333-3333-4333-8333-333333333333" });
    listeners.get(CLOUD_TERMINAL_RECONNECTED_EVENT)?.({ workspaceId: WS });
    expect(seen).toEqual(["reattach"]);
    off();
  });
});

describe("a cloud terminal that starts with a command", () => {
  const command = (client: ReturnType<typeof bridge>, id: string, request: { run: string } | { attach: true }) =>
    bridgePtyCommand(client as unknown as RuntimeClient, { sessionId: session(id), cwd: folder, cols: 80, rows: 18, command: request });
  const answer = (reply: (frame: Record<string, unknown>) => Record<string, unknown>) => invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "cloud_terminal_open") return openReply;
    const frame = args.frame as Record<string, unknown>;
    if (cmd === "cloud_terminal_send" && frame.type === "PTY_CREATE") queueMicrotask(() => emit({ workspaceId: WS, frame: { requestId: frame.id, sessionId: frame.sessionId, ...reply(frame) } }));
    return true;
  });

  it("starts and stops on the direct socket, and tells its output from the shell's", async () => {
    const client = bridge(), seen: unknown[] = [];
    const off = await onPtyData(event => seen.push(event));
    answer(() => ({ type: "PTY_CREATED", pid: 7, cwd: scope.root, cols: 80, rows: 18, command: { output: "" } }));
    expect(await command(client, "t1", { run: "pnpm test" })).toEqual({ sessionId: session("t1"), state: { output: "" } });
    expect(calls("cloud_terminal_send")[0]!.frame).toMatchObject({ type: "PTY_CREATE", sessionId: "t1", cwd: scope.root, command: { run: "pnpm test" } });
    emit({ workspaceId: WS, frame: { type: "PTY_DATA", sessionId: "t1", data: "ok", command: true, outputOffset: 2 } });
    emit({ workspaceId: WS, frame: { type: "PTY_DATA", sessionId: "t1", data: "", commandEnd: { exitCode: 0 } } });
    expect(seen).toEqual([{ sessionId: session("t1"), data: "ok", command: true, outputOffset: 2 }, { sessionId: session("t1"), data: "", commandEnd: { exitCode: 0 } }]);
    bridgePtyStopCommand(client as unknown as RuntimeClient, { sessionId: session("t1") });
    expect(calls("cloud_terminal_send").at(-1)!.frame).toMatchObject({ type: "PTY_KILL", sessionId: "t1", stop: true });
    expect(client.send).not.toHaveBeenCalled();
    off();
  });

  it("tells the server a person started it, not that one was looked at again", async () => {
    const client = bridge();
    answer(() => ({ type: "PTY_CREATED", pid: 7, cwd: scope.root, cols: 80, rows: 18, command: { output: "" } }));
    await command(client, "t1", { attach: true });
    expect(recordCloudFileEdit).not.toHaveBeenCalled();
    await command(client, "t1", { run: "pnpm test" });
    expect(vi.mocked(recordCloudFileEdit).mock.calls).toEqual([[folder]]);
  });

  it("answers only the create that was refused, and ends no terminal", async () => {
    const client = bridge(), ends: unknown[] = [];
    const off = await onPtyExit(event => ends.push(event));
    answer(() => ({ type: "PTY_EXIT", exitCode: null, signal: null, reason: "not-found" }));
    expect(await command(client, "t1", { attach: true })).toEqual({ refused: "not-found" });
    expect(await create(client, "t1", { show: true })).toMatchObject({ missing: true });
    answer(() => ({ type: "PTY_EXIT", exitCode: null, signal: null, reason: "spawn-failed", failure: "limit" }));
    expect(await command(client, "t2", { run: "x" })).toEqual({ refused: "failed" });
    expect(ends).toEqual([]);
    off();
  });

  it("goes over the relay where the direct socket isn't to be had", async () => {
    const client = bridge();
    client.request.mockImplementation(async message => ({ type: "PTY_CREATED", sessionId: message.sessionId, command: { output: "" } }) as never);
    openReply = { direct: false, reason: "rate_limited" };
    expect(await command(client, "t1", { run: "x" })).toEqual({ sessionId: session("t1"), state: { output: "" } });
    bridgePtyStopCommand(client as unknown as RuntimeClient, { sessionId: session("t1") });
    expect(client.send).toHaveBeenCalledWith({ type: "PTY_KILL", sessionId: session("t1"), stop: true });
  });
});

// Main renews a workspace's terminal grant only while a view of it is shown.
describe("which cloud workspaces show a terminal view", () => {
  const settle = () => new Promise<void>(resolve => queueMicrotask(resolve));
  it("tells main once per change, counting every view of the workspace", async () => {
    const one = watchCloudTerminalView(folder, true), two = watchCloudTerminalView(`${folder}/packages/app`, false);
    await settle();
    expect(calls("cloud_terminal_views")).toEqual([{ workspaceId: WS, viewing: true }]);
    one(); await settle();
    expect(calls("cloud_terminal_views")).toEqual([{ workspaceId: WS, viewing: true }, { workspaceId: WS, viewing: false }]);
    two(); await settle();
    expect(calls("cloud_terminal_views")).toHaveLength(2);
  });

  it("sends nothing when one view of the workspace hands over to another in the same turn", async () => {
    const first = watchCloudTerminalView(folder, true);
    await settle(); invoke.mockClear();
    first(); const second = watchCloudTerminalView(folder, true);
    await settle();
    expect(calls("cloud_terminal_views")).toEqual([]);
    second();
  });

  it("ignores Local folders", async () => {
    const off = watchCloudTerminalView("/Users/me/repo", true);
    await settle();
    expect(calls("cloud_terminal_views")).toEqual([]);
    off();
  });
});
