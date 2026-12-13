// Gate 2.5: with the internal feature on, a remote request goes to Electron
// main for a paired, connected and granted host, and nowhere else; with it
// off, the gate 0 refusal stands. Local and Cloud routing are unchanged.

import { afterEach, describe, expect, it, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { RuntimeClient } from "../ws-client";
import { WorkspaceRuntimeClient, type CloudPeer } from "../workspace-runtime-client";
import { REMOTE_UNAVAILABLE_MESSAGE } from "../cloud-runtime-wire";
import { cloudScopedId, cloudWorkspaceKey, type CloudWorkspaceTarget } from "../cloud-workspace-key";
import { RemoteHostBridge, remoteRequestTarget, type RemoteHostCommands, type RemoteHostView } from "../remote-host-bridge";
import { remoteRouter, setRemoteRouter } from "../remote-router";
import { startRemoteWorkspaces, type RemoteWorkspacesRuntime } from "../../../features/remote-hosts/remote-workspaces-sync";
import type { BridgeMessage } from "../messages";

const HOST_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const HOST_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const WS = "22222222-2222-4222-8222-222222222222";
const WS2 = "33333333-3333-4333-8333-333333333333";
const cloud: CloudWorkspaceTarget = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: WS };
const remoteKey = remoteWorkspaceKey({ hostId: HOST_A, workspaceId: WS });
const getWorkspace = { type: "WORKSPACE_REQUEST", op: "workspace.get", params: { workspaceId: remoteKey } };

const hostView = (change: Partial<RemoteHostView> = {}): RemoteHostView =>
  ({ hostId: HOST_A, connected: true, state: null, grant: { repositories: { web: ["read"] } }, ...change });

function commands(change: Partial<RemoteHostCommands> = {}) {
  let reads = 0;
  const fake = {
    list: vi.fn(async () => ({ enabled: true, hosts: [hostView()] })),
    connect: vi.fn(async () => ({ ok: true })),
    // A new object each time, as main hands back what the host just said.
    read: vi.fn(async (_hostId: string, _op: string) => ({ ok: true, result: { workspaceId: WS, read: (reads += 1) } })),
    operate: vi.fn(async () => ({ ok: true })),
    answer: vi.fn(async () => ({ ok: true })),
    pending: vi.fn(async () => ({ ok: true, result: { requests: [] } })),
    ...change,
  };
  return fake;
}

function bridge<C extends RemoteHostCommands = ReturnType<typeof commands>>(
  options: { active?: () => boolean; hosts?: readonly RemoteHostView[]; enabled?: boolean; now?: number; commands?: C } = {},
) {
  const fake = (options.commands ?? commands()) as C;
  const instance = new RemoteHostBridge({ commands: fake, active: options.active ?? (() => true), now: () => options.now ?? 1_000 });
  instance.apply({ kind: "hosts", enabled: options.enabled ?? true, hosts: [...(options.hosts ?? [hostView()])] });
  return { instance, fake };
}

function client() {
  const request = vi.fn(async (message: Record<string, unknown>) =>
    ({ type: "WORKSPACE_RESPONSE", op: message.op, result: { chats: [], chatDeletions: [] } }));
  const send = vi.fn();
  const peer = {
    client: { request, send, status: "connected", on: () => () => {}, onStatusChange: () => () => {} } as unknown as RuntimeClient,
    scope: { ...cloud, root: "/workspace/repo", engineWorkspaceId: "local-main" },
    release: vi.fn(),
  } as CloudPeer;
  const open = vi.fn(async () => peer);
  const localRequest = vi.spyOn(RuntimeClient.prototype, "request");
  const localConnected = vi.spyOn(RuntimeClient.prototype, "requestConnected");
  const localSend = vi.spyOn(RuntimeClient.prototype, "send");
  const nativeInvoke = vi.fn(async () => ({ direct: true }));
  vi.stubGlobal("window", { __ZEROS_NATIVE__: { invoke: nativeInvoke, on: () => () => {} } });
  const runtime = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
  const untouched = () => {
    expect(nativeInvoke).not.toHaveBeenCalled();
    expect(localRequest).not.toHaveBeenCalled();
    expect(localConnected).not.toHaveBeenCalled();
    expect(localSend).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  };
  return { runtime, untouched, localRequest, request, open };
}

afterEach(() => {
  setRemoteRouter(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the one remote workspace a request names", () => {
  it("is the same in every identity, or the request is refused", () => {
    expect(remoteRequestTarget(getWorkspace)).toMatchObject({ hostId: HOST_A, workspaceId: WS });
    const chat = remoteScopedId({ hostId: HOST_A, workspaceId: WS }, "chat-1");
    expect(remoteRequestTarget({ params: { workspaceId: remoteKey, chatId: chat } })).toMatchObject({ hostId: HOST_A, workspaceId: WS });
    for (const params of [
      { workspaceId: remoteKey, chatId: cloudScopedId(cloud, "chat-1") },
      { workspaceId: remoteKey, cwd: "/Users/me/web" },
      { workspaceId: remoteKey, chatId: remoteScopedId({ hostId: HOST_B, workspaceId: WS }, "chat-1") },
      { workspaceId: remoteKey, chatId: remoteScopedId({ hostId: HOST_A, workspaceId: WS2 }, "chat-1") },
      { workspaceId: "remote://not-a-host" },
      { workspaceId: "/Users/me/web" },
    ]) expect(() => remoteRequestTarget({ type: "WORKSPACE_REQUEST", op: "workspace.get", params })).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
  });
});

describe("a remote request dispatches only for a paired, connected and granted host with the gate on", () => {
  it.each([
    ["the gate is inactive", { active: () => false }],
    ["main reports the feature off", { enabled: false }],
    ["the host is not paired", { hosts: [] }],
    ["the host is not connected", { hosts: [hostView({ connected: false, state: "unreachable" })] }],
    ["the grant expired", { hosts: [hostView({ grant: { repositories: { web: ["read"] }, expiresAt: 1_000 } })] }],
    ["nothing is granted", { hosts: [hostView({ grant: { repositories: { web: [] } } })] }],
    ["another host is the one connected", { hosts: [hostView({ hostId: HOST_B })] }],
  ] as const)("refuses when %s, and asks main nothing", async (_case, options) => {
    const { instance, fake } = bridge(options);
    await expect(instance.request(getWorkspace)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    await expect(instance.pending(HOST_A)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    await expect(instance.operate({ kind: "repository", hostId: HOST_A, repositoryId: "web" }, "workspace.create"))
      .rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    for (const call of [fake.read, fake.operate, fake.answer, fake.pending, fake.connect]) expect(call).not.toHaveBeenCalled();
  });

  it("refuses ops and params it cannot send as one whole-workspace host read", async () => {
    const { instance, fake } = bridge();
    for (const message of [
      { type: "WORKSPACE_REQUEST", op: "git.status", params: { workspaceId: remoteKey } },
      { type: "WORKSPACE_REQUEST", op: "workspace.archive", params: { workspaceId: remoteKey } },
      { type: "WORKSPACE_REQUEST", op: "files.read", params: { cwd: remoteKey, path: "a.ts" } },
      { type: "WORKSPACE_REQUEST", op: "workspace.get", params: { workspaceId: `${remoteKey}/src` } },
      { type: "WORKSPACE_REQUEST", op: "workspace.get", params: { workspaceId: remoteKey, limit: 5 } },
      { type: "WORKSPACE_REQUEST", op: "constructor", params: { workspaceId: remoteKey } },
      { type: "AGENT_PROMPT", sessionId: remoteKey },
    ]) await expect(instance.request(message)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    expect(fake.read).not.toHaveBeenCalled();
  });

  it("refuses a destination on another host than the one asked", async () => {
    const { instance, fake } = bridge();
    await expect(instance.read(HOST_A, "workspace.get", { kind: "workspace", hostId: HOST_B, workspaceId: WS }))
      .rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    expect(fake.read).not.toHaveBeenCalled();
  });
});

describe("remote content is shown from the host and read from it again", () => {
  it("routes a remote read to main, never to Local or Cloud, and keeps nothing for the next read", async () => {
    const { runtime, untouched } = client();
    const { instance, fake } = bridge();
    setRemoteRouter(instance);
    try {
      const first = await runtime.request(getWorkspace as never);
      const second = await runtime.requestConnected(getWorkspace as never);
      expect(first).toEqual({ type: "WORKSPACE_RESPONSE", op: "workspace.get", result: { workspaceId: WS, read: 1 } });
      expect(second).toEqual({ type: "WORKSPACE_RESPONSE", op: "workspace.get", result: { workspaceId: WS, read: 2 } });
      expect(vi.mocked(fake.read).mock.calls).toEqual([
        [HOST_A, "workspace.get", { kind: "workspace", hostId: HOST_A, workspaceId: WS }, {}],
        [HOST_A, "workspace.get", { kind: "workspace", hostId: HOST_A, workspaceId: WS }, {}],
      ]);
      untouched();
    } finally { runtime.dispose(); }
  });

  it("hands back the host's refusal as a workspace error, not as Local or Cloud content", async () => {
    const { runtime, untouched } = client();
    const { instance } = bridge({ commands: commands({ read: vi.fn(async () => ({ ok: false, reason: "capability-not-granted" })) }) });
    setRemoteRouter(instance);
    try {
      expect(await runtime.request({ ...getWorkspace, op: "git.diff" } as never))
        .toEqual({ type: "WORKSPACE_ERROR", op: "git.diff", code: "REMOTE_REFUSED", message: "capability-not-granted" });
      untouched();
    } finally { runtime.dispose(); }
  });

  it("drops a reply that lands after the gate went off", async () => {
    let active = true;
    let release: (value: { ok: boolean; result: unknown }) => void = () => {};
    const { instance } = bridge({
      active: () => active,
      commands: commands({ read: vi.fn(() => new Promise<{ ok: boolean; result: unknown }>(resolve => { release = resolve; })) }),
    });
    const pending = instance.request(getWorkspace);
    await Promise.resolve();
    active = false;
    release({ ok: true, result: { workspaceId: WS } });
    await expect(pending).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
  });

  it("refuses a remote send, and a batch with a remote row, without any part reaching Local or Cloud", async () => {
    const { runtime, untouched } = client();
    const { instance, fake } = bridge();
    setRemoteRouter(instance);
    try {
      expect(() => runtime.send({ type: "AGENT_CANCEL", agentId: "codex", sessionId: remoteKey } as never)).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      const localRow = { id: "local-chat", folder: "/Users/me/web", updatedAt: 1 };
      const batch = { type: "WORKSPACE_REQUEST", op: "chats.bulkUpsert", params: { chats: [localRow, { ...localRow, id: "c2", folder: remoteKey }] } };
      await expect(runtime.request(batch as never)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
      await expect(runtime.requestConnected(batch as never)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
      untouched();
      expect(fake.read).not.toHaveBeenCalled();
    } finally { runtime.dispose(); }
  });
});

describe("with the router installed, Local and Cloud are unchanged; without it, gate 0 stands", () => {
  it("sends Local requests to the Local engine and Cloud requests to their peer", async () => {
    const { runtime, localRequest, request, open } = client();
    const { instance, fake } = bridge();
    setRemoteRouter(instance);
    localRequest.mockResolvedValue({ type: "WORKSPACE_RESPONSE", op: "workspace.get", result: {} } as unknown as BridgeMessage);
    try {
      await runtime.request({ type: "WORKSPACE_REQUEST", op: "workspace.get", params: { workspaceId: "/Users/me/web" } } as never);
      expect(localRequest).toHaveBeenCalledTimes(1);
      await runtime.request({ type: "WORKSPACE_REQUEST", op: "git.status", params: { workspaceId: cloudWorkspaceKey(cloud) } } as never);
      expect(open).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith(expect.objectContaining({ op: "git.status" }), 5000);
      expect(fake.read).not.toHaveBeenCalled();
    } finally { runtime.dispose(); }
  });

  it("refuses a remote request as before once the router is gone", async () => {
    const { runtime, untouched } = client();
    const { instance, fake } = bridge();
    setRemoteRouter(instance);
    setRemoteRouter(null);
    try {
      await expect(runtime.request(getWorkspace as never)).rejects.toMatchObject({ message: REMOTE_UNAVAILABLE_MESSAGE, code: "REMOTE_UNAVAILABLE" });
      await expect(runtime.requestConnected(getWorkspace as never)).rejects.toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      // An op named like an Object.prototype member is still an ordinary refusal.
      await expect(runtime.request({ ...getWorkspace, op: "constructor" } as never)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
      untouched();
      expect(fake.read).not.toHaveBeenCalled();
    } finally { runtime.dispose(); }
  });
});

describe("routing follows the effective gate", () => {
  function runtime(active = true) {
    const fake = commands();
    const listeners: Array<(message: never) => void> = [];
    const unlisten = vi.fn();
    const report = vi.fn(async (_enabled: boolean) => ({}));
    const value: RemoteWorkspacesRuntime = {
      commands: fake,
      report,
      listen: async handler => {
        listeners.push(handler as never);
        return unlisten;
      },
      active: () => active,
    };
    return { value, fake, report, unlisten, emit: (message: unknown) => listeners.forEach(listener => listener(message as never)) };
  }

  it("installs the router and tells main on, then removes it before telling main off", async () => {
    const rt = runtime();
    const stop = startRemoteWorkspaces(rt.value);
    expect(remoteRouter()).toBeInstanceOf(RemoteHostBridge);
    await vi.waitFor(() => expect(rt.fake.list).toHaveBeenCalled());
    expect(rt.report.mock.calls).toEqual([[true]]);
    const routed = remoteRouter()!;
    expect(await routed.request(getWorkspace)).toMatchObject({ type: "WORKSPACE_RESPONSE" });
    stop();
    expect(remoteRouter()).toBeNull();
    expect(rt.report.mock.calls).toEqual([[true], [false]]);
    expect(rt.unlisten).toHaveBeenCalled();
    // A router someone still holds is dead too.
    await expect(routed.request(getWorkspace)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
  });

  it("follows main's host reports, and ignores them after teardown", async () => {
    const rt = runtime();
    const stop = startRemoteWorkspaces(rt.value);
    const routed = remoteRouter() as RemoteHostBridge;
    await vi.waitFor(() => expect(routed.host(HOST_A)).toBeDefined());
    rt.emit({ kind: "hosts", enabled: true, hosts: [hostView({ connected: false, state: "unreachable" })] });
    await expect(routed.request(getWorkspace)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    stop();
    rt.emit({ kind: "hosts", enabled: true, hosts: [hostView()] });
    expect(routed.host(HOST_A)?.connected).toBe(false);
  });

  it("refuses at dispatch when the role or flag goes inactive before the component tears down", async () => {
    let active = true;
    const rt = runtime();
    rt.value.active = () => active;
    const stop = startRemoteWorkspaces(rt.value);
    await vi.waitFor(() => expect((remoteRouter() as RemoteHostBridge).host(HOST_A)).toBeDefined());
    active = false;
    await expect(remoteRouter()!.request(getWorkspace)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    expect(rt.fake.read).not.toHaveBeenCalled();
    stop();
  });
});
