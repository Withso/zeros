import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args: Record<string, unknown>) => Promise<unknown>>(),
  listeners: new Map<string, (payload: unknown) => void>(),
}));
vi.mock("../../runtime", () => ({
  isElectron: () => true,
  nativeInvoke: (command: string, args: Record<string, unknown>) => runtime.invoke(command, args),
  nativeListen: async (event: string, handler: (payload: unknown) => void) => { runtime.listeners.set(event, handler); return () => {}; },
}));

import { CLOUD_READ_CLOSED_EVENT } from "../../../../../shared/cloud-reads";
import { resetDirectReadsForTests, routeCloudRead, type CloudReadRoute } from "../direct-reads";

const W = "22222222-2222-4222-8222-222222222222", INSTANCE = "instance-1";
const RELAYED = { type: "WORKSPACE_RESPONSE", requestId: "relay", result: { via: "relay" } };
const calls = (command: string) => runtime.invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);

function route(overrides: Partial<CloudReadRoute> = {}) {
  const relay = vi.fn(async () => RELAYED as never);
  const input: CloudReadRoute = {
    workspaceId: W, native: { type: "WORKSPACE_REQUEST", op: "file.read", params: { path: "/home/user/o/r/a.ts" } }, options: 5000,
    relayInstanceId: INSTANCE, dialRevision: "7", relay, ...overrides,
  };
  return { input, relay: input.relay as typeof relay };
}
/** Main's replies: a dial that opens to INSTANCE, and a request answered with `answer`. */
function main(answer: (frame: Record<string, unknown>) => unknown = frame => ({ frame: { type: "WORKSPACE_RESPONSE", requestId: frame.id, result: { via: "direct" } } })) {
  runtime.invoke.mockImplementation(async (command, args) => {
    if (command === "cloud_read_dial") return { open: true, instanceId: INSTANCE };
    if (command === "cloud_read_request") return answer(args.frame as Record<string, unknown>);
    return true;
  });
}
async function openSocket() {
  const first = route();
  await routeCloudRead(first.input);
  await vi.waitFor(() => expect(calls("cloud_read_dial")).toHaveLength(1));
  await Promise.resolve(); await Promise.resolve();
}

beforeEach(() => { resetDirectReadsForTests(); runtime.invoke.mockReset(); runtime.listeners.clear(); });
afterEach(() => { vi.useRealTimers(); });

describe("routeCloudRead", () => {
  it("the first read after idle goes over the relay without waiting for the dial", async () => {
    runtime.invoke.mockImplementation(() => new Promise(() => {}));
    const { input, relay } = route();
    await expect(routeCloudRead(input)).resolves.toBe(RELAYED);
    expect(relay).toHaveBeenCalledTimes(1);
    expect(calls("cloud_read_dial")).toEqual([{ workspaceId: W, revision: "7" }]);
    expect(calls("cloud_read_request")).toEqual([]);
    // A second read while the dial is pending neither waits nor dials again.
    await expect(routeCloudRead(route().input)).resolves.toBe(RELAYED);
    expect(calls("cloud_read_dial")).toHaveLength(1);
  });

  it("once the socket is open, a file or Git read goes direct and never to the relay", async () => {
    main();
    await openSocket();
    const { input, relay } = route({ native: { type: "WORKSPACE_REQUEST", op: "git.status", params: {} } });
    const response = await routeCloudRead(input) as unknown as Record<string, unknown>;
    expect(response.result).toEqual({ via: "direct" });
    expect(relay).not.toHaveBeenCalled();
    const [sent] = calls("cloud_read_request").map(args => args.frame as Record<string, unknown>);
    expect(sent).toMatchObject({ type: "WORKSPACE_REQUEST", op: "git.status", source: "browser" });
    expect(response.requestId).toBe(sent!.id);
    expect(calls("cloud_read_request")[0]).toMatchObject({ workspaceId: W, instanceId: INSTANCE, keep: true });
  });

  it("a DIRECT_READ_REFUSED answer resends the request over the relay once", async () => {
    main(() => ({ relay: "refused" }));
    await openSocket();
    const { input, relay } = route();
    await expect(routeCloudRead(input)).resolves.toBe(RELAYED);
    expect(relay).toHaveBeenCalledTimes(1);
    expect(calls("cloud_read_request")).toHaveLength(1);
  });

  it("a request in flight when the socket closes is resent over the relay, and the next read dials again", async () => {
    main(() => ({ relay: "closed" }));
    await openSocket();
    const { input, relay } = route();
    await expect(routeCloudRead(input)).resolves.toBe(RELAYED);
    expect(relay).toHaveBeenCalledTimes(1);
    expect(calls("cloud_read_request")).toHaveLength(1);
    expect(calls("cloud_read_dial")).toHaveLength(2);
  });

  it("a closed socket's next read goes over the relay without asking main first", async () => {
    main();
    await openSocket();
    runtime.listeners.get(CLOUD_READ_CLOSED_EVENT)!({ workspaceId: W });
    runtime.invoke.mockImplementation(() => new Promise(() => {}));
    const { input, relay } = route();
    await expect(routeCloudRead(input)).resolves.toBe(RELAYED);
    expect(relay).toHaveBeenCalledTimes(1);
    expect(calls("cloud_read_request")).toEqual([]);
  });

  it("a hidden or unselected workspace (no dial revision) never dials, and its reads are not kept", async () => {
    main();
    const { input, relay } = route({ dialRevision: undefined });
    await routeCloudRead(input);
    await routeCloudRead(route({ dialRevision: undefined }).input);
    expect(relay).toHaveBeenCalledTimes(1);
    expect(calls("cloud_read_dial")).toEqual([]);
    // An already open socket still answers it, without renewing for it.
    await openSocket();
    await routeCloudRead(route({ dialRevision: undefined }).input);
    expect(calls("cloud_read_request").at(-1)).toMatchObject({ keep: false });
  });

  it("chat, message and turn reads, writes and subscriptions never touch the read socket", async () => {
    main();
    await openSocket();
    runtime.invoke.mockClear();
    for (const native of [
      { type: "WORKSPACE_REQUEST", op: "messages.window", params: {} }, { type: "WORKSPACE_REQUEST", op: "chats.list", params: {} },
      { type: "WORKSPACE_REQUEST", op: "turns.get", params: {} }, { type: "WORKSPACE_REQUEST", op: "git.commit", params: {} },
      { type: "WORKSPACE_REQUEST", op: "file.write", params: {} }, { type: "WORKSPACE_REQUEST", op: "git.status", params: { includeFirstPush: true } },
      { type: "AGENT_PROMPT", sessionId: "s" },
    ]) {
      const { input, relay } = route({ native });
      await expect(routeCloudRead(input)).resolves.toBe(RELAYED);
      expect(relay).toHaveBeenCalledTimes(1);
    }
    expect(runtime.invoke).not.toHaveBeenCalled();
  });

  it("a socket to another worker run than the connected relay's is not used", async () => {
    main();
    await openSocket();
    for (const relayInstanceId of ["instance-2", undefined]) {
      const { input, relay } = route({ relayInstanceId });
      await expect(routeCloudRead(input)).resolves.toBe(RELAYED);
      expect(relay).toHaveBeenCalledTimes(1);
    }
    expect(calls("cloud_read_request")).toEqual([]);
  });

  it("a direct read unanswered at its timeout is dropped in main and resent over the relay once", async () => {
    vi.useFakeTimers();
    main(() => new Promise(() => {}));
    const first = route();
    await routeCloudRead(first.input);
    await vi.advanceTimersByTimeAsync(0);
    const { input, relay } = route({ options: { timeoutMs: 1000 } });
    const pending = routeCloudRead(input);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(pending).resolves.toBe(RELAYED);
    expect(relay).toHaveBeenCalledTimes(1);
    const [sent] = calls("cloud_read_request").map(args => (args.frame as Record<string, unknown>).id);
    expect(calls("cloud_read_cancel")).toEqual([{ workspaceId: W, id: sent }]);
    // A socket that went silent is not chosen or dialled again until main's probe has had time to end it.
    const next = route();
    await expect(routeCloudRead(next.input)).resolves.toBe(RELAYED);
    expect(calls("cloud_read_request")).toHaveLength(1);
    expect(calls("cloud_read_dial")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    await routeCloudRead(route().input);
    expect(calls("cloud_read_dial")).toHaveLength(2);
  });

  it("an aborted direct read rejects as the relay would, is dropped in main, and is not resent", async () => {
    main(() => new Promise(() => {}));
    await openSocket();
    const controller = new AbortController();
    const { input, relay } = route({ options: { timeoutMs: 5000, signal: controller.signal } });
    const pending = routeCloudRead(input);
    await vi.waitFor(() => expect(calls("cloud_read_request")).toHaveLength(1));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "REQUEST_ABORTED" });
    expect(relay).not.toHaveBeenCalled();
    expect(calls("cloud_read_cancel")).toHaveLength(1);
  });

  it("an expiring socket is forgotten, so the next read dials a fresh one", async () => {
    main(() => ({ relay: "expiring" }));
    await openSocket();
    const { input, relay } = route();
    await expect(routeCloudRead(input)).resolves.toBe(RELAYED);
    expect(relay).toHaveBeenCalledTimes(1);
    expect(calls("cloud_read_dial")).toHaveLength(2);
  });

  it("after main refuses a dial, reads stop asking it for a minute", async () => {
    vi.useFakeTimers();
    runtime.invoke.mockImplementation(async command => command === "cloud_read_dial" ? { open: false } : true);
    await routeCloudRead(route().input);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 5; i++) await routeCloudRead(route().input);
    expect(calls("cloud_read_dial")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await routeCloudRead(route().input);
    expect(calls("cloud_read_dial")).toHaveLength(2);
  });

  it("counts relayed reads for main's census in one call", async () => {
    vi.useFakeTimers();
    runtime.invoke.mockImplementation(async command => command === "cloud_read_dial" ? { open: false } : true);
    await routeCloudRead(route().input);
    await routeCloudRead(route().input);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls("cloud_read_relayed")).toEqual([{ count: 2 }]);
  });
});
