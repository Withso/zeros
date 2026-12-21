import { afterEach, describe, expect, it, vi } from "vitest";
const github = vi.hoisted(() => ({ request: vi.fn(async () => ({})) }));
// A workspace of one repository: every cloud pull request request goes to its workspace, through the transport stub.
vi.mock("../../cloud-github-pr", async () => {
  const { cloudTargetForValue } = await import("../cloud-workspace-key");
  const cloudGithubPrRoute = (id: unknown) => { const target = cloudTargetForValue(id); return target ? { target } : null; };
  return {
    requestCloudGithubPr: github.request,
    cloudGithubPrRoute,
    requestCloudGithubPrFor: (id: unknown, op: string, input: Record<string, unknown> = {}) => {
      const scope = cloudGithubPrRoute(id);
      return scope ? (github.request as (...args: unknown[]) => Promise<unknown>)(scope.target, op, input) : null;
    },
  };
});
import { RuntimeClient, type ConnectionStatus } from "../ws-client";
import { classifyRpcError, isRecoverable } from "../failure";
import {
  WorkspaceRuntimeClient,
  type CloudPeer,
  type WorkspaceRuntimeOptions,
} from "../workspace-runtime-client";
import {
  cloudScopedId,
  cloudWorkspaceKey,
  type CloudWorkspaceTarget,
} from "../cloud-workspace-key";
import type { BridgeMessage } from "../messages";
import { bridgeGhPrList, bridgeGhRepoAccess, bridgeMessagePrompts, bridgeMessageWindowSnapshot, bridgeWorkspaceArchive } from "../workspace-bridge";
import {
  bridgePtyCreate,
  bridgePtyTerminals,
  bridgePtyWrite,
  bridgePtyResize,
  bridgePtyKill,
  subscribeBridgePtyData,
  subscribeBridgePtyExit,
} from "../pty-bridge";

const organizationId = "11111111-1111-4111-8111-111111111111";
const a = {
  organizationId,
  workspaceId: "22222222-2222-4222-8222-222222222222",
};
const b = {
  organizationId,
  workspaceId: "33333333-3333-4333-8333-333333333333",
};
/** The control-plane mirror holds the worker's native rows under this checkout. */
const MIRROR_ROOT = "/home/user/Owner/repo";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function fakePeer(target: CloudWorkspaceTarget) {
  const handlers = new Map<string, Set<(message: BridgeMessage) => void>>();
  const request = vi.fn(
    async (
      message: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      return { type: "WORKSPACE_RESPONSE", op: message.op, result:
        message.op === "chats.list"
          ? { chats: [], chatDeletions: [] }
          : { target: target.workspaceId } };
    },
  );
  const send = vi.fn();
  const release = vi.fn();
  const client = {
    request,
    send,
    status: "connected",
    on: (type: string, fn: (message: BridgeMessage) => void) => {
      const set = handlers.get(type) ?? new Set();
      set.add(fn);
      handlers.set(type, set);
      return () => set.delete(fn);
    },
    onStatusChange: () => () => {},
  } as unknown as RuntimeClient;
  return {
    peer: {
      client,
      scope: {
        ...target,
        root: "/workspace/repo",
        engineWorkspaceId: "local-main",
      },
      release,
    } as CloudPeer,
    request,
    send,
    release,
    emit: (type: string, fields: object) => {
      for (const fn of handlers.get(type) ?? [])
        fn({ type, ...fields } as BridgeMessage);
    },
  };
}
afterEach(() => vi.restoreAllMocks());

it("identifies the actual history source without waking a worker or trusting a wire source field", async () => {
  const peer = fakePeer(a), open = vi.fn(async () => peer.peer);
  const turnOpening = { msgId: "opening", kind: "text", payload: JSON.stringify({ id: "opening", kind: "text", role: "user", text: "Long turn", createdAt: 1 }), createdAt: 1 };
  const mirror = vi.fn(async (_target: CloudWorkspaceTarget, _op: string) => ({ messages: [], source: "worker", turnOpening }));
  const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], readHistory: mirror, historyRoot: () => MIRROR_ROOT });
  const chatId = cloudScopedId(a, "chat");
  try {
    expect(await bridgeMessageWindowSnapshot(client, chatId, 200)).toMatchObject({ source: "control-plane", complete: false, turnOpening });
    expect(open).not.toHaveBeenCalled();
    await client.warmWorkspace(a);
    peer.request.mockImplementation(async message => ({ type: "WORKSPACE_RESPONSE", op: message.op, result: { messages: [], source: "control-plane", turnOpening } }));
    expect(await bridgeMessageWindowSnapshot(client, chatId, 200)).toMatchObject({ source: "worker", complete: false, turnOpening });
    expect(mirror.mock.calls.filter(([, op]) => op === "messages.window")).toHaveLength(1);
  } finally { client.dispose(); }
});

it("reads a cloud chat's prompt index from the mirror only, never opening or waking the worker", async () => {
  const peer = fakePeer(a), open = vi.fn(async () => peer.peer);
  const prompts = [{ msgId: "u1", text: "first", createdAt: 1 }, { msgId: "", text: "bad", createdAt: 2 }];
  const mirror = vi.fn(async (_target: CloudWorkspaceTarget, _op: string, _params: Record<string, unknown>) => ({ prompts }));
  const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], readHistory: mirror, historyRoot: () => MIRROR_ROOT });
  try {
    expect(await bridgeMessagePrompts(client, cloudScopedId(a, "chat"))).toEqual([prompts[0]]);
    expect(mirror).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(a), "messages.prompts", { chatId: "chat" });
    // An attached worker does not take the read either.
    await client.warmWorkspace(a);
    await bridgeMessagePrompts(client, cloudScopedId(a, "chat"));
    expect(peer.request.mock.calls.map(([message]) => message.op)).not.toContain("messages.prompts");
    expect(mirror.mock.calls.filter(([, op]) => op === "messages.prompts")).toHaveLength(2);
  } finally { client.dispose(); }
  const withoutMirror = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
  try {
    open.mockClear();
    await expect(bridgeMessagePrompts(withoutMirror, cloudScopedId(a, "chat"))).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
  } finally { withoutMirror.dispose(); }
});

describe("file reference ownership", () => {
  it("uses only admitted native roots and never wakes another owner to resolve a hover", async () => {
    const peer = fakePeer(a), open = vi.fn(async () => peer.peer);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
    try {
      expect(client.fileReferencePath(cloudWorkspaceKey(a), "/workspace/repo/a.png")).toBeNull();
      expect(client.fileReferencePath(cloudWorkspaceKey(a), "art/a.png")).toBe("art/a.png");
      expect(open).not.toHaveBeenCalled();
      await client.warmWorkspace(a);
      expect(client.fileReferencePath(cloudWorkspaceKey(a), "/workspace/repo/a.png")).toBe("a.png");
      expect(client.fileReferencePath(cloudWorkspaceKey(b), "/workspace/repo/a.png")).toBeNull();
      expect(client.fileReferencePath(cloudWorkspaceKey(a), "/other/a.png")).toBeNull();
      expect(client.fileReferencePath("/local/repo", "/local/repo/a.png")).toBe("a.png");
      expect(open).toHaveBeenCalledTimes(1);
      client.clearCloudConnections();
      expect(client.fileReferencePath(cloudWorkspaceKey(a), "/workspace/repo/a.png")).toBeNull();
    } finally { client.dispose(); }
  });
});



describe("cloud terminal continuity", () => {
  // Only a changed worker instance tells the terminal store to restart shells without dropping their tabs.
  it("uses the worker process announced by ENGINE_READY, falling back to the workspace for older workers", async () => {
    const peer = fakePeer(a), open = vi.fn(async () => peer.peer);
    Object.assign(peer.peer.client, { executionIdentity: { kind: "cloud", engineInstanceId: a.workspaceId } });
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
    try {
      await client.warmWorkspace(a);
      expect(client.cloudEngineInstanceId(cloudWorkspaceKey(a))).toBe(a.workspaceId);
      Object.assign(peer.peer.client, { engineInstanceId: "44444444-4444-4444-8444-444444444444" });
      expect(client.cloudEngineInstanceId(cloudWorkspaceKey(a))).toBe("44444444-4444-4444-8444-444444444444");
      expect(client.cloudEngineInstanceId(cloudWorkspaceKey(b))).toBeUndefined();
    } finally { client.dispose(); }
  });
});

describe("workspace runtime routing", () => {
  it("defers Cloud automatic archive only for a busy worker", async () => {
    const peer = fakePeer(a);
    const manage = vi.fn();
    const client = new WorkspaceRuntimeClient({ open: async () => peer.peer, workspaces: () => [], canReuseForWork: () => true, manage });
    const archive = () => bridgeWorkspaceArchive(client, { workspaceId: cloudWorkspaceKey(a), mergedPullRequest: { number: 41, head: "a".repeat(40) } });
    try {
      await client.openWorkspace(a);
      for (const busy of [true, false]) {
        peer.request.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", op: "workspace.get", result: { archiveCheck: { eligible: false, ...(busy ? { reason: "busy" } : {}) } } });
        if (busy) await expect(archive()).rejects.toMatchObject({ code: "VALIDATION_FAILED", context: { archiveInUse: true } });
        else await expect(archive()).rejects.toThrow("not eligible");
      }
      expect(manage).not.toHaveBeenCalled();
    } finally { client.dispose(); }
  });

  it("reuses a healthy running v2 peer for repeated send preparation, but obtains fresh admission after stop", async () => {
    const peer = fakePeer(a), replacement = fakePeer(a);
    let running = true;
    const open = vi.fn().mockResolvedValueOnce(peer.peer).mockResolvedValueOnce(replacement.peer);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], canReuseForWork: () => running });
    try {
      await client.warmWorkspace(a);
      await client.openWorkspace(a); await client.openWorkspace(a);
      expect(open).toHaveBeenCalledOnce(); expect(peer.release).not.toHaveBeenCalled();
      running = false;
      await client.openWorkspace(a);
      expect(open).toHaveBeenCalledTimes(2); expect(peer.release).toHaveBeenCalledOnce();
      expect(open).toHaveBeenLastCalledWith(a, expect.objectContaining({ wake: true }));
    } finally { client.dispose(); }
  });

  it("reuses the connection its own wake opened while the catalog still reads starting, and re-admits after a stop", async () => {
    let stopVersion = 0;
    const peer = fakePeer(a), replacement = fakePeer(a);
    const open = vi.fn().mockResolvedValueOnce(peer.peer).mockResolvedValueOnce(replacement.peer);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], canReuseForWork: () => false,
      wakeOwner: () => ({ account: "account", generation: 1, stopVersion, lifecyclePending: true }) });
    try {
      await client.openWorkspace(a);
      await client.openWorkspace(a);
      expect(open).toHaveBeenCalledOnce(); expect(peer.release).not.toHaveBeenCalled();
      stopVersion++;
      await client.openWorkspace(a);
      expect(open).toHaveBeenCalledTimes(2); expect(peer.release).toHaveBeenCalledOnce();
    } finally { client.dispose(); }
  });

  it("never reuses a disconnected or differently owned peer for queued work", async () => {
    let identity = "account-1";
    const old = fakePeer(a), next = fakePeer(a), last = fakePeer(a);
    const open = vi.fn().mockResolvedValueOnce(old.peer).mockResolvedValueOnce(next.peer).mockResolvedValueOnce(last.peer);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], canReuseForWork: () => true, identity: () => identity });
    try {
      await client.openWorkspace(a); Object.assign(old.peer.client, { status: "disconnected" });
      await client.openWorkspace(a);
      expect(open).toHaveBeenCalledTimes(2); expect(old.release).toHaveBeenCalledOnce();
      identity = "account-2"; await client.openWorkspace(a);
      expect(open).toHaveBeenCalledTimes(3); expect(next.release).toHaveBeenCalledOnce();
    } finally { client.dispose(); }
  });

  it.each(["/personal/local", "/organization/local", cloudWorkspaceKey(a)])(
    "classifies an account-retired %s list as cancelled ownership without replay or a provider failure",
    async folder => {
      const waiting = deferred<BridgeMessage>();
      const local = vi.spyOn(RuntimeClient.prototype, "request").mockReturnValue(waiting.promise);
      const peer = fakePeer(a), cloud = folder.startsWith("cloud://");
      const open = vi.fn(async () => peer.peer);
      const client = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
      try {
        if (cloud) await client.warmWorkspace(a);
        const request = client.chatSnapshot("all");
        const classified = request.catch(error => classifyRpcError({ agentId: "codex", stage: "loadSession", error }));
        client.clearCloudConnections();
        waiting.resolve({ type: "WORKSPACE_RESPONSE", op: "chats.list", result: { chats: [{ id: "old", folder }], chatDeletions: [] } } as BridgeMessage);
        const failure = await classified;
        expect(failure).toMatchObject({ kind: "lifecycle-superseded", stage: "loadSession" });
        expect(isRecoverable(failure as ReturnType<typeof classifyRpcError>)).toBe(false);
        expect(open).toHaveBeenCalledTimes(cloud ? 1 : 0);
        expect(local).toHaveBeenCalledOnce();
      } finally { client.dispose(); }
    },
  );

  it("releases a terminally rejected peer while retaining its last confirmed cloud history", async () => {
    const pa = fakePeer(a), replacement = fakePeer(a); let status!: (value: ConnectionStatus) => void;
    pa.peer.client.onStatusChange = (listener) => { status = listener; return () => {}; };
    pa.request.mockResolvedValue({ type: "WORKSPACE_RESPONSE", result: { chats: [{ id: "saved" }], chatDeletions: [] } });
    const open = vi.fn().mockResolvedValueOnce(pa.peer).mockResolvedValueOnce(replacement.peer), client = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
    await client.warmWorkspace(a); expect(client.hasChatSnapshot(cloudWorkspaceKey(a))).toBe(true);
    pa.peer.client.lastRejection = { reason: "cloud-superseded", code: "cloud_workspace_access_superseded", message: "Replaced" };
    status("disconnected");
    expect(pa.release).toHaveBeenCalledOnce(); expect(client.hasChatSnapshot(cloudWorkspaceKey(a))).toBe(true); expect(open).toHaveBeenCalledOnce();
    await client.warmWorkspace(a); expect(open).toHaveBeenCalledTimes(2); client.dispose();
  });
  it("routes cloud permission and question ownership to its peer without touching the Local socket", async () => {
    const pa = fakePeer(a), local = vi.spyOn(RuntimeClient.prototype, "send"), client = new WorkspaceRuntimeClient({ open: async () => pa.peer, workspaces: () => [] });
    await client.warmWorkspace(a);
    const ownership = { chatId: cloudScopedId(a, "chat"), executionId: cloudScopedId(a, "native") };
    client.send({ type: "AGENT_PERMISSION_RESPONSE", ...ownership, permissionId: "permission", response: { outcome: { outcome: "cancelled" } } });
    client.send({ type: "AGENT_QUESTION_RESPONSE", ...ownership, questionId: "question", response: { outcome: { outcome: "dismissed" } } });
    expect(local).not.toHaveBeenCalled(); expect(pa.send).toHaveBeenCalledTimes(2);
    expect(pa.send).toHaveBeenNthCalledWith(1, { type: "AGENT_PERMISSION_RESPONSE", chatId: "chat", executionId: "native", permissionId: "permission",
      response: { outcome: { outcome: "cancelled" } } });
    expect(pa.send).toHaveBeenNthCalledWith(2, { type: "AGENT_QUESTION_RESPONSE", chatId: "chat", executionId: "native", questionId: "question",
      response: { outcome: { outcome: "dismissed" } } });
    client.dispose();
  });
  it("caps the entire logical open at fifteen minutes even if native admission never settles", async () => {
    vi.useFakeTimers(); const ready = deferred<CloudPeer>(), peer = fakePeer(a), failed = vi.fn();
    const client = new WorkspaceRuntimeClient({ open: () => ready.promise, workspaces: () => [] });
    try {
      const pending = client.openWorkspace(a).catch(failed);
      await vi.advanceTimersByTimeAsync(899_999); expect(failed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1); expect(failed).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("fifteen minutes") }));
      ready.resolve(peer.peer); await pending; await vi.advanceTimersByTimeAsync(0);
      expect(peer.release).toHaveBeenCalledOnce(); expect(peer.request).not.toHaveBeenCalled();
    } finally { client.dispose(); vi.useRealTimers(); }
  });
  it("keeps navigation and queued-send opens across a generation replacement and dispatches only to its engine", async () => {
    let generation = 7;
    const ready = deferred<CloudPeer>(), replacement = fakePeer(a), old = fakePeer(a);
    const open = vi.fn<WorkspaceRuntimeOptions["open"]>(() => ready.promise);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], identity: () => `account:${generation}`,
      wakeOwner: () => ({ account: "account", generation, stopVersion: 0 }) });
    const navigation = client.openWorkspace(a, { reason: "interaction" });
    const send = client.openWorkspace(a);
    generation++; client.pruneCloudConnections();
    expect(open.mock.calls[0][1]?.signal.aborted).toBe(false);
    ready.resolve(replacement.peer);
    await Promise.all([navigation, send]);
    await client.request({ type: "WORKSPACE_REQUEST", op: "git.status", params: { cwd: cloudWorkspaceKey(a) } } as never);
    expect(replacement.request.mock.calls.filter(([message]) => message.op === "git.status")).toHaveLength(1);
    expect(old.request).not.toHaveBeenCalled(); expect(open).toHaveBeenCalledOnce(); client.dispose();
  });
  it("re-admits after a connecting old generation is fenced while preserving the logical open", async () => {
    let generation = 7, reject!: (error: Error) => void;
    const replacement = fakePeer(a), first = new Promise<CloudPeer>((_resolve, fail) => { reject = fail; });
    const open = vi.fn<WorkspaceRuntimeOptions["open"]>().mockReturnValueOnce(first).mockResolvedValue(replacement.peer);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], identity: () => `account:${generation}`,
      wakeOwner: () => ({ account: "account", generation, stopVersion: 0 }) });
    const pending = client.openWorkspace(a);
    generation++; client.pruneCloudConnections(); reject(new Error("Cloud workspace generation changed during admission"));
    await pending; expect(open).toHaveBeenCalledTimes(2);
    await client.warmWorkspace(a); expect(open).toHaveBeenCalledTimes(2); client.dispose();
  });
  it("never relabels an old admitted engine when replacement publishes just before open resolves", async () => {
    let generation = 7; const ready = deferred<CloudPeer>(), old = fakePeer(a), replacement = fakePeer(a);
    Object.assign(old.peer, { generation: 7 }); Object.assign(replacement.peer, { generation: 8 });
    const open = vi.fn<WorkspaceRuntimeOptions["open"]>().mockReturnValueOnce(ready.promise).mockResolvedValue(replacement.peer);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], identity: () => `account:${generation}`,
      wakeOwner: () => ({ account: "account", generation, stopVersion: 0 }) });
    const pending = client.openWorkspace(a); generation++; client.pruneCloudConnections(); ready.resolve(old.peer);
    await pending; expect(open).toHaveBeenCalledTimes(2); expect(old.release).toHaveBeenCalledOnce();
    await client.request({ type: "WORKSPACE_REQUEST", op: "git.status", params: { cwd: cloudWorkspaceKey(a) } } as never);
    expect(old.request).not.toHaveBeenCalled();
    expect(replacement.request.mock.calls.filter(([message]) => message.op === "git.status")).toHaveLength(1); client.dispose();
  });
  it("disposes a late candidate admission after rollback and admits the source once for shared intents", async () => {
    const candidate = fakePeer(a), source = fakePeer(a), late = deferred<CloudPeer>();
    candidate.peer.generation = 8; source.peer.generation = 7;
    let generation = 7;
    const open = vi.fn<WorkspaceRuntimeOptions["open"]>().mockReturnValueOnce(late.promise).mockResolvedValue(source.peer);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], identity: () => `account:${generation}`,
      wakeOwner: () => ({ account: "account", generation, stopVersion: 0, lifecyclePending: true }) });
    const failed = vi.fn(); const completed = Promise.all([client.openWorkspace(a, { reason: "interaction" }), client.openWorkspace(a)]).catch(failed);
    generation = 8; client.pruneCloudConnections(); generation = 7; client.pruneCloudConnections();
    late.resolve(candidate.peer); await completed;
    expect(failed).not.toHaveBeenCalled(); expect(candidate.release).toHaveBeenCalledOnce();
    expect(candidate.request).not.toHaveBeenCalled(); expect(open).toHaveBeenCalledTimes(2);
    await client.request({ type: "WORKSPACE_REQUEST", op: "file.write", params: { cwd: cloudWorkspaceKey(a), path: "after.txt", content: "one" } });
    expect(source.request.mock.calls.filter(([message]) => message.op === "file.write")).toHaveLength(1);
    client.dispose();
  });
  it("re-admits after a native connection is retired during N to N+1 to N without losing either waiter", async () => {
    let generation = 7, fail!: (error: Error) => void;
    const source = fakePeer(a), first = new Promise<CloudPeer>((_resolve, reject) => { fail = reject; });
    const open = vi.fn<WorkspaceRuntimeOptions["open"]>().mockReturnValueOnce(first).mockResolvedValue(source.peer);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], identity: () => `account:${generation}`,
      wakeOwner: () => ({ account: "account", generation, stopVersion: 0, lifecyclePending: true }) });
    const failed = vi.fn(); const pending = Promise.all([client.openWorkspace(a, { reason: "interaction" }), client.openWorkspace(a)]).catch(failed);
    generation++; client.pruneCloudConnections(); generation--; client.pruneCloudConnections();
    fail(new Error("Native connection retired while connecting")); await pending;
    try { expect(failed).not.toHaveBeenCalled(); expect(open).toHaveBeenCalledTimes(2); }
    finally { client.dispose(); }
  });
  it.each(["account", "access", "stop", "rollback"])("ends replacement preparation when %s changes", async cause => {
    let owner: { account: string; generation: number; stopVersion: number } | undefined = { account: "account", generation: 7, stopVersion: 0 };
    const ready = deferred<CloudPeer>(), peer = fakePeer(a);
    const open = vi.fn<WorkspaceRuntimeOptions["open"]>(() => ready.promise);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], identity: () => `account:${owner?.generation}`,
      wakeOwner: () => owner && { ...owner } });
    const pending = client.openWorkspace(a), rejected = expect(pending).rejects.toThrow(/account changed|cancelled/i);
    owner!.generation++; client.pruneCloudConnections();
    if (cause === "account") owner!.account = "other";
    if (cause === "access") owner = undefined;
    if (cause === "stop") owner!.stopVersion++;
    if (cause === "rollback") owner!.generation = 7;
    client.pruneCloudConnections(); expect(open.mock.calls[0][1]?.signal.aborted).toBe(true);
    ready.resolve(peer.peer); await rejected;
    expect(open).toHaveBeenCalledOnce(); expect(peer.release).toHaveBeenCalledOnce(); expect(peer.request).not.toHaveBeenCalled(); client.dispose();
  });

  it("honors cancellation raised synchronously while the shared flight is being published", async () => {
    const controller = new AbortController(), ready = deferred<CloudPeer>(), peer = fakePeer(a);
    const open = vi.fn<WorkspaceRuntimeOptions["open"]>(() => { controller.abort(); return ready.promise; });
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
    const result = client.openWorkspace(a, { signal: controller.signal }).then(() => "opened", () => "cancelled");
    try { expect(open.mock.calls[0][1]?.signal.aborted).toBe(true); }
    finally { ready.resolve(peer.peer); await result; client.dispose(); }
    expect(await result).toBe("cancelled");
  });
  it("shares an explicit open and message preparation while keeping passive opens read-only", async () => {
    const ready = deferred<CloudPeer>(), peer = fakePeer(a);
    const open = vi.fn<WorkspaceRuntimeOptions["open"]>(() => ready.promise);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
    const navigation = new AbortController(), message = new AbortController();
    const first = client.openWorkspace(a, { signal: navigation.signal, reason: "interaction" });
    const second = client.openWorkspace(a, { signal: message.signal });
    const cancelled = expect(first).rejects.toThrow(/cancel/i);
    expect(open).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith(a, expect.objectContaining({ wake: true, reason: "interaction" }));
    navigation.abort();
    await cancelled;
    expect(open.mock.calls[0][1]?.signal.aborted).toBe(false);
    ready.resolve(peer.peer); await second;
    await client.request({ type: "WORKSPACE_REQUEST", op: "git.status", params: { cwd: cloudWorkspaceKey(a) } } as never);
    expect(open).toHaveBeenCalledOnce();
    client.dispose();
  });
  it("cancels the shared explicit admission when its last intent leaves, fencing a late peer", async () => {
    const ready = deferred<CloudPeer>(), peer = fakePeer(a);
    const open = vi.fn<WorkspaceRuntimeOptions["open"]>(() => ready.promise);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
    const controller = new AbortController();
    const pending = client.openWorkspace(a, { signal: controller.signal });
    const cancelled = expect(pending).rejects.toThrow(/cancel/i);
    controller.abort(); await cancelled;
    expect(open.mock.calls[0][1]?.signal.aborted).toBe(true);
    ready.resolve(peer.peer);
    await vi.waitFor(() => expect(peer.release).toHaveBeenCalledOnce());
    expect(peer.request).not.toHaveBeenCalled();
    client.dispose();
  });
  it("promotes a failed passive attachment only for the explicit waiter", async () => {
    let fail!: (reason: Error) => void;
    const passive = new Promise<CloudPeer>((_resolve, reject) => { fail = reject; });
    const peer = fakePeer(a);
    const open = vi.fn<WorkspaceRuntimeOptions["open"]>().mockReturnValueOnce(passive).mockResolvedValue(peer.peer);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
    const warming = client.warmWorkspace(a, { intent: true });
    const failed = expect(warming).rejects.toThrow(/stopped/);
    const explicit = client.openWorkspace(a);
    expect(open.mock.calls[0][1]?.wake).toBeUndefined();
    fail(new Error("workspace stopped")); await failed; await explicit;
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[1][1]?.wake).toBe(true);
    client.dispose();
  });
  it("ends a passive open's lifecycle wait as soon as an explicit open joins it", async () => {
    let fail!: (reason: Error) => void;
    const passive = new Promise<CloudPeer>((_resolve, reject) => { fail = reject; });
    const peer = fakePeer(a);
    const open = vi.fn<WorkspaceRuntimeOptions["open"]>().mockReturnValueOnce(passive).mockResolvedValue(peer.peer);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
    const warming = client.warmWorkspace(a, { intent: true });
    const failed = expect(warming).rejects.toThrow(/not running/);
    const dialNow = open.mock.calls[0][1]?.dialNow;
    expect(dialNow?.aborted).toBe(false);
    const explicit = client.openWorkspace(a);
    // Before: the send waited until the passive open's wait for a stop or start ended (up to its 3-minute deadline).
    await vi.waitFor(() => expect(dialNow?.aborted).toBe(true));
    fail(new Error("workspace not running")); await failed; await explicit;
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[1][1]).toMatchObject({ wake: true });
    expect(open.mock.calls[1][1]?.dialNow).toBeUndefined();
    client.dispose();
  });
  it("does not retry a rejected wake because a previous account had a passive attachment", async () => {
    const old = deferred<CloudPeer>(), oldPeer = fakePeer(a);
    let identity = "account:1";
    const open = vi.fn<WorkspaceRuntimeOptions["open"]>()
      .mockReturnValueOnce(old.promise).mockRejectedValue(new Error("wake denied"));
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], identity: () => identity });
    const warming = client.warmWorkspace(a, { intent: true });
    const stale = expect(warming).rejects.toThrow(/account changed/i);
    identity = "account:2";
    await expect(client.openWorkspace(a)).rejects.toThrow("wake denied");
    old.resolve(oldPeer.peer); await stale;
    client.dispose();
    expect(open).toHaveBeenCalledTimes(2);
    expect(oldPeer.release).toHaveBeenCalledOnce();
  });
  it("keeps a replacement wake when the cancelled admission arrives late", async () => {
    const old = deferred<CloudPeer>(), next = deferred<CloudPeer>();
    const oldPeer = fakePeer(a), nextPeer = fakePeer(a);
    const open = vi.fn<WorkspaceRuntimeOptions["open"]>().mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
    const controller = new AbortController();
    const rejected = expect(client.openWorkspace(a, { signal: controller.signal })).rejects.toThrow(/cancel/);
    controller.abort(); await rejected;
    const replacement = client.openWorkspace(a);
    old.resolve(oldPeer.peer);
    await vi.waitFor(() => expect(oldPeer.release).toHaveBeenCalledOnce());
    const message = client.openWorkspace(a);
    expect(open).toHaveBeenCalledTimes(2);
    next.resolve(nextPeer.peer); await Promise.all([replacement, message]);
    expect(nextPeer.release).not.toHaveBeenCalled();
    client.dispose();
  });

  it("reads the mirror over HTTP when the relay cannot send an attached worker's transcript in parts", async () => {
    const peer = fakePeer(a);
    const remote = { messages: [{ msgId: "reply", kind: "text", payload: "mirrored", createdAt: 1 }] };
    const readHistory = vi.fn(async (_target, op) => op === "chats.list" ? { chats: [], chatDeletions: [], revision: 1 } : remote);
    const client = new WorkspaceRuntimeClient({ open: vi.fn(async () => peer.peer), readHistory, historyRoot: () => MIRROR_ROOT, workspaces: () => [] });
    try {
      await client.warmWorkspace(a);
      peer.request.mockResolvedValueOnce({ type: "WORKSPACE_ERROR", op: "messages.window", code: "history_too_large", message: "Read this transcript over HTTP." });
      const reads = readHistory.mock.calls.length;
      expect(await client.request({ type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId: cloudScopedId(a, "chat"), limit: 100 } }))
        .toMatchObject({ result: remote });
      expect(readHistory.mock.calls.slice(reads).map(call => call[1])).toEqual(["messages.window"]);
    } finally { client.dispose(); }
  });

  it("reads the attached worker's current transcript without replacing it with a lagging cloud projection", async () => {
    const peer = fakePeer(a);
    const remote = { messages: [{ msgId: "reply", kind: "text", payload: "old", createdAt: 1 }] };
    const live = { messages: [{ ...remote.messages[0], payload: "complete" }] };
    const readHistory = vi.fn(async (_target, op) => op === "chats.list"
      ? { chats: [], chatDeletions: [], revision: 1 } : remote);
    const open = vi.fn(async () => peer.peer);
    const client = new WorkspaceRuntimeClient({ open, readHistory, historyRoot: () => MIRROR_ROOT, workspaces: () => [] });
    const request = { type: "WORKSPACE_REQUEST" as const, op: "messages.window", params: { chatId: cloudScopedId(a, "chat"), limit: 100 } };
    try {
      expect(await client.request(request)).toMatchObject({ result: remote });
      expect(open).not.toHaveBeenCalled(); // Cold/stopped history never wakes a VM.
      await client.warmWorkspace(a);
      peer.request.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", result: live });
      expect(await client.request(request)).toMatchObject({ result: live });
      expect(peer.request).toHaveBeenLastCalledWith(expect.objectContaining({
        // A window read asks for parts of at most 1 MiB.
        op: "messages.window", params: { chatId: "chat", limit: 100, maxBytes: 1024 * 1024 },
        // The read's deadline also cancels a part waiting for a transport slot.
      }), { timeoutMs: 5000, signal: expect.any(AbortSignal) });
      Object.defineProperty(peer.peer.client, "status", { value: "disconnected" });
      expect(await client.request(request)).toMatchObject({ result: remote });
      expect(open).toHaveBeenCalledOnce();
    } finally { client.dispose(); }
  });

  it("rejects an attached history response after its workspace connection is retired", async () => {
    const peer = fakePeer(a), pending = deferred<Record<string, unknown>>();
    const readHistory = vi.fn(async () => ({ chats: [], chatDeletions: [], revision: 1 }));
    const client = new WorkspaceRuntimeClient({ open: async () => peer.peer, readHistory, historyRoot: () => MIRROR_ROOT, workspaces: () => [] });
    try {
      await client.warmWorkspace(a);
      peer.request.mockReturnValueOnce(pending.promise);
      const result = client.request({ type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId: cloudScopedId(a, "chat") } });
      const rejected = expect(result).rejects.toThrow(/changed|retired/i);
      client.clearCloudConnections();
      pending.resolve({ type: "WORKSPACE_RESPONSE", result: { messages: [] } });
      await rejected;
    } finally { client.dispose(); }
  });
  it("publishes cloud history once and keeps unchanged polls quiet without invalidating files or Local", async () => {
    let now = 1_000, revision = 1;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const open = vi.fn();
    const readHistory = vi.fn(async (_target: CloudWorkspaceTarget) => ({
      revision, chats: [{ id: "saved", folder: MIRROR_ROOT }], chatDeletions: [],
    }));
    const client = new WorkspaceRuntimeClient({ open, readHistory, historyRoot: () => MIRROR_ROOT, workspaces: () => [] });
    const changed = vi.fn();
    client.on("DB_CHANGED", changed);
    try {
      await Promise.all([client.warmHistoryWorkspace(a), client.warmHistoryWorkspace(a)]);
      expect(readHistory).toHaveBeenCalledOnce();
      expect(changed).toHaveBeenCalledExactlyOnceWith({
        type: "DB_CHANGED", kinds: ["chats", "messages"],
        workspaceId: cloudWorkspaceKey(a), workspaceIds: [cloudWorkspaceKey(a)], cloudWorkspace: cloudWorkspaceKey(a), chatChangeSource: "read",
      });
      const request = { type: "WORKSPACE_REQUEST" as const, op: "chats.list", params: { workspaceId: cloudWorkspaceKey(a) } };
      const first = await client.request(request);
      await client.warmHistoryWorkspace(b);
      changed.mockClear();
      now += 6_000;
      await Promise.all([client.warmHistoryWorkspace(a), client.warmHistoryWorkspace(a)]);
      expect(readHistory).toHaveBeenCalledTimes(3);
      expect(changed).not.toHaveBeenCalled();
      expect((await client.request(request) as unknown as { result: unknown }).result)
        .toBe((first as unknown as { result: unknown }).result);
      revision++;
      now += 6_000;
      await client.warmHistoryWorkspace(a);
      expect(changed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceId: cloudWorkspaceKey(a) }));
      expect(open).not.toHaveBeenCalled();
      changed.mockClear();
      now += 6_000;
      readHistory.mockRejectedValueOnce(new Error("offline"));
      await expect(client.warmHistoryWorkspace(a)).rejects.toThrow("offline");
      expect(changed).not.toHaveBeenCalled();
      expect(client.hasChatSnapshot(cloudWorkspaceKey(a))).toBe(true);
    } finally { client.dispose(); }
  });

  it("lets the selected workspace's passive warm reuse a list confirmed seconds earlier at launch", async () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const readHistory = vi.fn(async (_target: CloudWorkspaceTarget) => ({ revision: 1, chats: [], chatDeletions: [] }));
    const client = new WorkspaceRuntimeClient({ open: vi.fn(), readHistory, historyRoot: () => MIRROR_ROOT, workspaces: () => [] });
    try {
      await client.warmHistoryWorkspace(a);
      now += 1_500; await client.warmHistoryWorkspace(a);
      now += 3_000; await client.warmHistoryWorkspace(a);
      expect(readHistory).toHaveBeenCalledOnce();
      now += 1_000; await client.warmHistoryWorkspace(a);
      expect(readHistory).toHaveBeenCalledTimes(2);
      client.refreshHistoryWorkspace(a); await client.warmHistoryWorkspace(a);
      expect(readHistory).toHaveBeenCalledTimes(3);
    } finally { client.dispose(); vi.restoreAllMocks(); }
  });

  it("fences a late history warm after account replacement without disturbing its replacement read", async () => {
    const old = deferred<Record<string, unknown>>(), next = deferred<Record<string, unknown>>();
    const readHistory = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const client = new WorkspaceRuntimeClient({ open: vi.fn(), readHistory, historyRoot: () => MIRROR_ROOT, workspaces: () => [] });
    const changed = vi.fn();
    client.on("DB_CHANGED", changed);
    try {
      const rejected = expect(client.warmHistoryWorkspace(a)).rejects.toThrow(/access changed/i);
      await vi.waitFor(() => expect(readHistory).toHaveBeenCalledOnce());
      client.clearCloudConnections();
      const replacement = client.warmHistoryWorkspace(a);
      await vi.waitFor(() => expect(readHistory).toHaveBeenCalledTimes(2));
      old.resolve({ revision: 1, chats: [{ id: "old-account" }], chatDeletions: [] });
      await rejected;
      expect(changed).not.toHaveBeenCalled();
      expect(client.hasChatSnapshot(cloudWorkspaceKey(a))).toBe(false);
      const shared = client.warmHistoryWorkspace(a);
      next.resolve({ revision: 2, chats: [{ id: "current-account" }], chatDeletions: [] });
      await Promise.all([replacement, shared]);
      expect(readHistory).toHaveBeenCalledTimes(2);
      expect(changed).toHaveBeenCalledOnce();
    } finally { client.dispose(); }
  });

  it("loads a stopped workspace's chat list and tools without opening its VM", async () => {
    const open = vi.fn();
    vi.spyOn(RuntimeClient.prototype, "request").mockResolvedValue({
      type: "WORKSPACE_RESPONSE", result: { chats: [{ id: "local-chat" }], chatDeletions: [] },
    } as unknown as BridgeMessage);
    const readHistory = vi.fn(async (_target: CloudWorkspaceTarget, op: string) => op === "chats.list"
      ? { chats: [{ id: "saved", folder: MIRROR_ROOT }], chatDeletions: [] }
      : { messages: [{ msgId: "tool", kind: "tool_call", payload: '{"status":"completed"}', createdAt: 1 }] });
    const client = new WorkspaceRuntimeClient({ open, readHistory, historyRoot: () => MIRROR_ROOT, workspaces: () => [] });
    try {
      await client.warmHistoryWorkspace(a);
      expect(client.hasChatSnapshot(cloudWorkspaceKey(a))).toBe(true);
      const result = await client.request({ type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId: cloudScopedId(a, "saved"), limit: 100 } });
      expect(result).toMatchObject({ result: { messages: [{ msgId: "tool" }] } });
      expect(await client.request({ type: "WORKSPACE_REQUEST", op: "chats.list" })).toMatchObject({ result: {
        chats: [{ id: "local-chat" }, { id: cloudScopedId(a, "saved") }], confirmedCloudWorkspaces: [cloudWorkspaceKey(a)],
      } });
      expect(open).not.toHaveBeenCalled();
      expect(client.statusForWorkspace(cloudWorkspaceKey(a))).toBe("disconnected");
    } finally { client.dispose(); }
  });

  it("shares history reads by workspace and fences account replacement", async () => {
    const pending = deferred<Record<string, unknown>>();
    const readHistory = vi.fn(() => pending.promise);
    const client = new WorkspaceRuntimeClient({ open: vi.fn(), readHistory, historyRoot: () => MIRROR_ROOT, workspaces: () => [] });
    const request = { type: "WORKSPACE_REQUEST" as const, op: "messages.window", params: { chatId: cloudScopedId(a, "saved"), limit: 100 } };
    const first = client.request(request), second = client.request(request);
    const rejected = Promise.allSettled([first, second]);
    await vi.waitFor(() => expect(readHistory).toHaveBeenCalledOnce());
    client.clearCloudConnections();
    pending.resolve({ messages: [{ msgId: "old-account" }] });
    expect((await rejected).every(result => result.status === "rejected")).toBe(true);
    expect(client.hasChatSnapshot(cloudWorkspaceKey(a))).toBe(false);
    client.dispose();
  });

  it("denies cloud history after access is revoked without returning its warm cache", async () => {
    let allowed = true;
    const client = new WorkspaceRuntimeClient({ open: vi.fn(), workspaces: () => [], canAccess: () => allowed,
      readHistory: async () => ({ messages: [{ msgId: "saved" }] }), historyRoot: () => MIRROR_ROOT });
    const request = { type: "WORKSPACE_REQUEST" as const, op: "messages.window", params: { chatId: cloudScopedId(a, "saved"), limit: 100 } };
    await client.request(request);
    allowed = false;
    await expect(client.request(request)).rejects.toThrow(/access/i);
    client.dispose();
  });

  it("keeps confirmed history after reconnect hydration fails and fences late old responses", async () => {
    vi.spyOn(RuntimeClient.prototype, "request").mockResolvedValue({
      type: "WORKSPACE_RESPONSE", result: { chats: [], chatDeletions: [] },
    } as unknown as BridgeMessage);
    const old = fakePeer(a), failed = fakePeer(a), fresh = fakePeer(a);
    old.request.mockResolvedValue({ type: "WORKSPACE_RESPONSE", result: {
      chats: [{ id: "saved", folder: "/workspace/repo" }], chatDeletions: [],
    } });
    const open = vi.fn().mockResolvedValueOnce(old.peer).mockResolvedValueOnce(failed.peer).mockResolvedValueOnce(fresh.peer);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
    try {
      await client.warmWorkspace(a);
      const late = deferred<Record<string, unknown>>();
      old.request.mockImplementationOnce(() => late.promise);
      const stale = client.request({ type: "WORKSPACE_REQUEST", op: "file.read", params: {
        workspaceId: cloudWorkspaceKey(a), path: "saved.ts",
      } });
      const rejected = expect(stale).rejects.toThrow(/connection changed/);
      await vi.waitFor(() => expect(old.request).toHaveBeenCalledTimes(2));
      Object.assign(old.peer.client, { status: "disconnected" });
      failed.request.mockRejectedValue(new Error("disconnected while loading history"));
      const reconnection = client.warmWorkspace(a);
      const reconnectRejected = expect(reconnection).rejects.toThrow(/loading history/);
      late.resolve({ type: "WORKSPACE_RESPONSE", result: { content: "stale" } });
      await Promise.all([rejected, reconnectRejected]);
      expect(failed.release).toHaveBeenCalledOnce();
      expect(await client.request({ type: "WORKSPACE_REQUEST", op: "chats.list", params: {} })).toMatchObject({ result: {
        confirmedCloudWorkspaces: [cloudWorkspaceKey(a)],
        chats: [{ id: cloudScopedId(a, "saved"), folder: cloudWorkspaceKey(a) }],
      } });
      await client.warmWorkspace(a);
      expect(open).toHaveBeenCalledTimes(3);
      expect(old.release).toHaveBeenCalledOnce();
      expect(failed.release).toHaveBeenCalledOnce();
    } finally { client.dispose(); }
  });

  it("routes PR suggestions and create preflight through the selected cloud service without waking either VM", async () => {
    github.request.mockClear();
    const local = vi.spyOn(RuntimeClient.prototype, "request");
    const pa = fakePeer(a), pb = fakePeer(b);
    const open = vi.fn(async (target: CloudWorkspaceTarget) => target.workspaceId === a.workspaceId ? pa.peer : pb.peer);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
    try {
      for (const target of [a, b]) {
        const workspaceId = cloudWorkspaceKey(target);
        await bridgeGhPrList(client, { workspaceId, originUrl: "https://github.com/example/project.git", state: "open" });
        await bridgeGhRepoAccess(client, workspaceId);
        expect(github.request).toHaveBeenCalledWith(expect.objectContaining(target), "gh.prList", {
          workspaceId, originUrl: "https://github.com/example/project.git", state: "open",
        });
        expect(github.request).toHaveBeenCalledWith(expect.objectContaining(target), "gh.repoAccess", { workspaceId });
      }
      for (const peer of [pa, pb]) {
        expect(peer.request).not.toHaveBeenCalled();
      }
      expect(open).not.toHaveBeenCalled();
      expect(local).not.toHaveBeenCalled();
    } finally { client.dispose(); }
  });
  it.each([undefined, {}, { chats: null }, { chats: "invalid" }])("does not confirm a malformed first cloud chat snapshot (%j)", async result => {
    const pa = fakePeer(a);
    pa.request.mockResolvedValue({ type: "WORKSPACE_RESPONSE", result });
    const client = new WorkspaceRuntimeClient({ open: async () => pa.peer, workspaces: () => [] });
    await expect(client.warmWorkspace(a)).rejects.toThrow(/cloud conversations/);
    expect(client.hasChatSnapshot(cloudWorkspaceKey(a))).toBe(false);
    expect(pa.release).toHaveBeenCalledOnce();
    client.dispose();
  });
  it("retains confirmed cloud history when a later response is malformed", async () => {
    vi.spyOn(RuntimeClient.prototype, "request").mockResolvedValue({ type: "WORKSPACE_RESPONSE", result: { chats: [], chatDeletions: [] } } as unknown as BridgeMessage);
    const pa = fakePeer(a);
    pa.request.mockResolvedValue({ type: "WORKSPACE_RESPONSE", result: { chats: [{ id: "saved", folder: "/workspace/repo" }], chatDeletions: [] } });
    const client = new WorkspaceRuntimeClient({ open: async () => pa.peer, workspaces: () => [] });
    await client.warmWorkspace(a);
    pa.request.mockResolvedValue({ type: "WORKSPACE_RESPONSE", result: {} });
    expect(await client.request({ type: "WORKSPACE_REQUEST", op: "chats.list", params: {} })).toMatchObject({ result: {
      confirmedCloudWorkspaces: [cloudWorkspaceKey(a)],
      chats: [{ id: cloudScopedId(a, "saved"), folder: cloudWorkspaceKey(a) }],
    } });
    client.dispose();
  });
  it("identifies which cloud chat snapshots can validate a saved selection", async () => {
    vi.spyOn(RuntimeClient.prototype, "request").mockResolvedValue({ type: "WORKSPACE_RESPONSE", result: { chats: [], chatDeletions: [] } } as unknown as BridgeMessage);
    const pa = fakePeer(a);
    const client = new WorkspaceRuntimeClient({ open: async () => pa.peer, workspaces: () => [] });
    const message = { type: "WORKSPACE_REQUEST", op: "chats.list", params: {} } as const;
    expect(await client.request(message)).toMatchObject({ result: { confirmedCloudWorkspaces: [] } });
    await client.warmWorkspace(a);
    expect(await client.request(message)).toMatchObject({ result: { confirmedCloudWorkspaces: [cloudWorkspaceKey(a)] } });
    client.clearCloudConnections();
    expect(await client.request(message)).toMatchObject({ result: { confirmedCloudWorkspaces: [] } });
    client.dispose();
  });
  it("isolates terminal discovery, shells, input, output, resize and close across identical cloud roots", async () => {
    const local = vi.spyOn(RuntimeClient.prototype, "request");
    const pa = fakePeer(a),
      pb = fakePeer(b);
    for (const peer of [pa, pb]) {
      peer.request.mockImplementation(async (message) => {
        if (message.type === "PTY_LIST")
          return {
            type: "PTY_LIST_RESULT",
            terminals: [
              {
                sessionId: "shell",
                cwd: "/workspace/repo",
                workspaceId: "local-main",
                createdAt: 1,
              },
            ],
          };
        if (message.type === "PTY_CREATE")
          return {
            ...message,
            type: "PTY_CREATED",
            pid: 42,
            reattached: true,
            replay: "remote output",
          };
        return {
          type: "WORKSPACE_RESPONSE",
          result: { chats: [], chatDeletions: [] },
        };
      });
    }
    const client = new WorkspaceRuntimeClient({
      open: async (target) =>
        target.workspaceId === a.workspaceId ? pa.peer : pb.peer,
      workspaces: () => [],
    });
    const data = vi.fn(),
      exit = vi.fn();
    subscribeBridgePtyData(client, data);
    subscribeBridgePtyExit(client, exit);
    for (const target of [a, b]) {
      const folder = cloudWorkspaceKey(target),
        sessionId = cloudScopedId(target, "shell");
      const terminals = await bridgePtyTerminals(client, folder);
      expect(terminals).toEqual([
        { sessionId, cwd: folder, workspaceId: folder, createdAt: 1 },
      ]);
      expect(
        await bridgePtyCreate(client, {
          sessionId,
          cwd: folder,
          cols: 80,
          rows: 24,
        }),
      ).toMatchObject({ sessionId, cwd: folder, reattached: true });
    }
    expect(pa.request).toHaveBeenCalledWith(
      expect.objectContaining({ type: "PTY_LIST", workspaceId: "local-main" }),
      10_000,
    );
    expect(pb.request).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "PTY_CREATE",
        sessionId: "shell",
        cwd: "/workspace/repo",
      }),
      10_000,
    );
    bridgePtyWrite(client, {
      sessionId: cloudScopedId(a, "shell"),
      data: "pwd\r",
    });
    bridgePtyResize(client, {
      sessionId: cloudScopedId(a, "shell"),
      cols: 120,
      rows: 40,
    });
    bridgePtyKill(client, { sessionId: cloudScopedId(b, "shell") });
    expect(pa.send.mock.calls.map(([message]) => message)).toEqual([
      { type: "PTY_WRITE", sessionId: "shell", data: "pwd\r" },
      { type: "PTY_RESIZE", sessionId: "shell", cols: 120, rows: 40 },
    ]);
    expect(pb.send).toHaveBeenCalledExactlyOnceWith({
      type: "PTY_KILL",
      sessionId: "shell",
    });
    pa.emit("PTY_DATA", { sessionId: "shell", data: "output A" });
    pb.emit("PTY_DATA", { sessionId: "shell", data: "output B" });
    pb.emit("PTY_EXIT", { sessionId: "shell", exitCode: 0, signal: null });
    expect(data.mock.calls.map(([event]) => event)).toEqual([
      { sessionId: cloudScopedId(a, "shell"), data: "output A" },
      { sessionId: cloudScopedId(b, "shell"), data: "output B" },
    ]);
    expect(exit).toHaveBeenCalledWith({
      sessionId: cloudScopedId(b, "shell"),
      exitCode: 0,
      signal: null,
    });
    expect(local).not.toHaveBeenCalled();
    await expect(
      client.request({
        type: "PTY_CREATE",
        sessionId: cloudScopedId(a, "shell"),
        cwd: cloudWorkspaceKey(b),
      }),
    ).rejects.toThrow(/cross cloud workspace boundaries/);
    client.dispose();
  });

  it.each(["design.context.create", "design.context.inspect", "design.context.capture", "design.verification.open"])("keeps Local %s references outside cloud wire translation", async op => {
    const reference = { workspaceId: "ws_local", directoryId: "local-design", frame: "page-1/home.html" };
    const reply = { type: "WORKSPACE_RESPONSE", op, result: { reference, previewUrl: "http://127.0.0.1:12345/preview/" } } as BridgeMessage;
    const local = vi.spyOn(RuntimeClient.prototype, "request").mockResolvedValue(reply);
    const open = vi.fn();
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
    const message = { type: "WORKSPACE_REQUEST" as const, op, params: { workspaceId: "ws_local", reference } };
    try {
      expect(await client.request(message)).toBe(reply);
      expect(local).toHaveBeenCalledWith(message, expect.anything());
      expect(open).not.toHaveBeenCalled();
    } finally { client.dispose(); }
  });

  it("keeps local operations local and isolates two identical cloud checkouts", async () => {
    const local = vi
      .spyOn(RuntimeClient.prototype, "request")
      .mockResolvedValue({
        type: "WORKSPACE_RESPONSE",
        op: "file.read",
        result: { local: true },
      } as BridgeMessage);
    const pa = fakePeer(a),
      pb = fakePeer(b);
    const open = vi.fn(async (target: CloudWorkspaceTarget) =>
      target.workspaceId === a.workspaceId ? pa.peer : pb.peer,
    );
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
    await Promise.all(
      [a, b, a].map((target) =>
        client.request({
          type: "WORKSPACE_REQUEST",
          op: "file.read",
          params: { workspaceId: cloudWorkspaceKey(target), path: "same.ts" },
        }),
      ),
    );
    expect(open).toHaveBeenCalledTimes(2);
    expect(local).not.toHaveBeenCalled();
    expect(pa.request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        params: { workspaceId: "local-main", path: "same.ts" },
      }),
      5000,
    );
    await client.request({
      type: "WORKSPACE_REQUEST",
      op: "git.status",
      params: { workspaceId: "ws_local" },
    });
    expect(local).toHaveBeenCalledOnce();
    client.dispose();
  });

  it("streams both runtimes and sends Stop to the captured execution", async () => {
    const pa = fakePeer(a),
      pb = fakePeer(b);
    const client = new WorkspaceRuntimeClient({
      open: async (target) =>
        target.workspaceId === a.workspaceId ? pa.peer : pb.peer,
      workspaces: () => [],
    });
    const updates = vi.fn();
    const off = client.on("AGENT_SESSION_UPDATE", updates);
    await Promise.all([client.warmWorkspace(a), client.warmWorkspace(b)]);
    pa.emit("AGENT_SESSION_UPDATE", {
      sessionId: "run",
      update: { text: "A" },
    });
    pb.emit("AGENT_SESSION_UPDATE", {
      sessionId: "run",
      update: { text: "B" },
    });
    expect(updates.mock.calls.map(([event]) => event.sessionId)).toEqual([
      cloudScopedId(a, "run"),
      cloudScopedId(b, "run"),
    ]);
    await client.request({
      type: "AGENT_CANCEL",
      agentId: "codex",
      sessionId: cloudScopedId(a, "run"),
    });
    expect(pa.request).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "run" }), expect.anything(),
    );
    expect(pa.send).not.toHaveBeenCalled();
    expect(pb.send).not.toHaveBeenCalled();
    off();
    client.dispose();
  });

  it("isolates Personal Local → org-A cloud → org-B cloud → organization-local → Personal Local with delayed frames and replies", async () => {
    // The fixtures deliberately collide on native root, workspace and resolver IDs across organizations.
    const other = { ...a, organizationId: "44444444-4444-4444-8444-444444444444" };
    const pa = fakePeer(a), pb = fakePeer(other);
    const subscriptionA = vi.spyOn(pa.peer.client, "on");
    const subscriptionB = vi.spyOn(pb.peer.client, "on");
    for (const [peer, title] of [[pa, "Org A"], [pb, "Org B"]] as const) {
      peer.request.mockImplementation(async message => ({ type: "WORKSPACE_RESPONSE", op: message.op,
        result: message.op === "chats.list" ? { chats: [{ id: "chat", folder: "/workspace/repo", title }], chatDeletions: [] } : { content: title } }));
    }
    const localRequest = vi.spyOn(RuntimeClient.prototype, "request").mockImplementation(async message => ({
      type: "WORKSPACE_RESPONSE", op: (message as { op: string }).op,
      result: (message as { op: string }).op === "chats.list"
        ? { chats: [{ id: "chat", folder: "/personal/local", title: "Local" }], chatDeletions: [] }
        : { content: "Local" },
    } as BridgeMessage));
    const localSend = vi.spyOn(RuntimeClient.prototype, "send").mockImplementation(() => {});
    const allowed = new Set([a.organizationId, other.organizationId]);
    const open = vi.fn(async (target: CloudWorkspaceTarget) => target.organizationId === a.organizationId ? pa.peer : pb.peer);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], identity: () => "same-account",
      canAccess: target => allowed.has(target.organizationId) });
    const updates = vi.fn();
    const off = client.on("AGENT_SESSION_UPDATE", updates);
    const fileRead = (cwd: string) => ({ type: "WORKSPACE_REQUEST" as const, op: "file.read", params: { cwd, path: "same.ts" } });
    const localDecision = { type: "AGENT_PERMISSION_RESPONSE" as const, permissionId: "permission",
      response: { outcome: { outcome: "cancelled" as const } } };
    try {
      await client.request(fileRead("/personal/local"));
      await client.chatSnapshot("local");
      await client.warmWorkspace(a);
      const delayedA = deferred<Record<string, unknown>>();
      pa.request.mockImplementationOnce(() => delayedA.promise);
      const replyA = client.request(fileRead(cloudWorkspaceKey(a)));
      const refusedA = expect(replyA).rejects.toThrow(/connection changed/);
      await vi.waitFor(() => expect(pa.request).toHaveBeenCalledTimes(2));

      await client.warmWorkspace(other);
      const delayedB = deferred<Record<string, unknown>>();
      pb.request.mockImplementationOnce(() => delayedB.promise);
      const replyB = client.request(fileRead(cloudWorkspaceKey(other)));
      const refusedB = expect(replyB).rejects.toThrow(/connection changed/);
      await vi.waitFor(() => expect(pb.request).toHaveBeenCalledTimes(2));
      const retained = await client.chatSnapshot("retained");
      expect(retained.chats).toEqual([
        { id: "chat", folder: "/personal/local", title: "Local" },
        { id: cloudScopedId(a, "chat"), folder: cloudWorkspaceKey(a), title: "Org A" },
        { id: cloudScopedId(other, "chat"), folder: cloudWorkspaceKey(other), title: "Org B" },
      ]);

      // Route delayed frames and decisions by captured owner, not by the selected workspace.
      const frame = { agentId: "codex", chatId: "chat", executionId: "native", notification: { sessionId: "native",
        update: { sessionUpdate: "agent_message_chunk" as const, content: { type: "text" as const, text: "late" } } } };
      pa.emit("AGENT_SESSION_UPDATE", frame);
      pb.emit("AGENT_SESSION_UPDATE", frame);
      expect(updates.mock.calls.map(([event]) => [event.chatId, event.executionId, event.notification.sessionId])).toEqual([
        [cloudScopedId(a, "chat"), cloudScopedId(a, "native"), cloudScopedId(a, "native")],
        [cloudScopedId(other, "chat"), cloudScopedId(other, "native"), cloudScopedId(other, "native")],
      ]);
      for (const target of [a, other]) client.send({ ...localDecision, chatId: cloudScopedId(target, "chat"),
        executionId: cloudScopedId(target, "native") });
      for (const peer of [pa, pb]) expect(peer.send).toHaveBeenCalledExactlyOnceWith({ ...localDecision, chatId: "chat", executionId: "native" });
      expect(localSend).not.toHaveBeenCalled();
      expect(() => client.send({ ...localDecision, chatId: cloudScopedId(other, "chat"), executionId: cloudScopedId(a, "native") }))
        .toThrow(/cannot cross cloud workspace boundaries/);
      expect(pa.send).toHaveBeenCalledOnce();
      expect(pb.send).toHaveBeenCalledOnce();

      // Call the captured listeners to model delivery already queued before revocation.
      const staleA = subscriptionA.mock.calls.find(([type]) => type === "AGENT_SESSION_UPDATE")![1];
      const staleB = subscriptionB.mock.calls.find(([type]) => type === "AGENT_SESSION_UPDATE")![1];
      allowed.delete(a.organizationId);
      client.pruneCloudConnections();
      await client.request(fileRead("/organization/local"));
      client.send(localDecision);
      allowed.delete(other.organizationId);
      client.pruneCloudConnections();
      await client.request(fileRead("/personal/local"));
      for (const receive of [staleA, staleB]) receive({ type: "AGENT_SESSION_UPDATE", ...frame } as BridgeMessage);
      delayedA.resolve({ type: "WORKSPACE_RESPONSE", op: "file.read", result: { content: "stale A" } });
      delayedB.resolve({ type: "WORKSPACE_RESPONSE", op: "file.read", result: { content: "stale B" } });
      await Promise.all([refusedA, refusedB]);
      expect(updates).toHaveBeenCalledTimes(2);
      expect(pa.release).toHaveBeenCalledOnce();
      expect(pb.release).toHaveBeenCalledOnce();
      expect(client.hasChatSnapshot(cloudWorkspaceKey(a))).toBe(false);
      expect(client.hasChatSnapshot(cloudWorkspaceKey(other))).toBe(false);
      expect((await client.chatSnapshot("retained")).chats).toEqual([{ id: "chat", folder: "/personal/local", title: "Local" }]);
      expect(client.executionIdentity).toMatchObject({ kind: "local" });
      expect(localSend).toHaveBeenCalledExactlyOnceWith(localDecision);
      expect(localRequest.mock.calls.map(([message]) => message)).toEqual([
        fileRead("/personal/local"), { type: "WORKSPACE_REQUEST", op: "chats.list", params: { localTranscript: true } },
        fileRead("/organization/local"), fileRead("/personal/local"),
      ]);
      expect(open.mock.calls.map(([target]) => target)).toEqual([a, other]);
    } finally { off(); client.dispose(); }
  });

  it("owner_a_b_a_never_cross_attaches a retired history response or queued event to the returning owner", async () => {
    const other = { ...a, organizationId: "44444444-4444-4444-8444-444444444444" };
    const old = fakePeer(a), middle = fakePeer(other), current = fakePeer(a);
    const subscriptions = vi.spyOn(old.peer.client, "on");
    const open = vi.fn().mockResolvedValueOnce(old.peer).mockResolvedValueOnce(middle.peer).mockResolvedValueOnce(current.peer);
    let identity = "account-A";
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], identity: () => identity });
    const updates = vi.fn(); client.on("AGENT_SESSION_UPDATE", updates);
    const request = { type: "WORKSPACE_REQUEST" as const, op: "messages.window",
      params: { chatId: cloudScopedId(a, "chat"), limit: 100 } };
    try {
      await client.warmWorkspace(a);
      const pending = deferred<Record<string, unknown>>();
      old.request.mockImplementationOnce(() => pending.promise);
      const response = client.request(request), rejected = expect(response).rejects.toThrow(/changed|retired/i);
      await vi.waitFor(() => expect(old.request).toHaveBeenCalledTimes(2));
      const stale = subscriptions.mock.calls.find(([type]) => type === "AGENT_SESSION_UPDATE")![1];
      identity = "account-B"; client.clearCloudConnections(); await client.warmWorkspace(other);
      identity = "account-A"; client.clearCloudConnections(); await client.warmWorkspace(a);
      const frame = { agentId: "codex", chatId: "chat", executionId: "native", notification: { sessionId: "native",
        update: { sessionUpdate: "agent_message_chunk" as const, content: { type: "text" as const, text: "retired" } } } };
      stale({ type: "AGENT_SESSION_UPDATE", ...frame } as BridgeMessage);
      middle.emit("AGENT_SESSION_UPDATE", frame);
      pending.resolve({ type: "WORKSPACE_RESPONSE", op: "messages.window", result: { messages: [{ text: "retired" }] } });
      await rejected;
      expect(updates).not.toHaveBeenCalled();
      current.emit("AGENT_SESSION_UPDATE", frame);
      expect(updates).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: cloudScopedId(a, "chat") }));
      current.request.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", op: "messages.window", result: { messages: [{ text: "current" }] } });
      await expect(client.request(request)).resolves.toMatchObject({ result: { messages: [{ text: "current" }] } });
      expect(open.mock.calls.map(([target]) => target)).toEqual([a, other, a]);
      expect(old.release).toHaveBeenCalledOnce(); expect(middle.release).toHaveBeenCalledOnce();
      expect(current.release).not.toHaveBeenCalled();
      for (const peer of [old, middle, current]) expect(peer.send).not.toHaveBeenCalled();
    } finally { client.dispose(); }
  });

  it("closes late connections after sign-out and never dispatches their pending write", async () => {
    const wait = deferred<CloudPeer>();
    const pa = fakePeer(a);
    const client = new WorkspaceRuntimeClient({
      open: () => wait.promise,
      workspaces: () => [],
    });
    const request = client.request({
      type: "WORKSPACE_REQUEST",
      op: "git.stage",
      params: { workspaceId: cloudWorkspaceKey(a), paths: ["a"] },
    });
    const rejected = expect(request).rejects.toThrow(/account changed/);
    client.clearCloudConnections();
    wait.resolve(pa.peer);
    await rejected;
    expect(pa.request).not.toHaveBeenCalled();
    expect(pa.release).toHaveBeenCalledOnce();
    client.dispose();
  });

  it("reads cloud tombstones before accepting cached chat writes", async () => {
    const pa = fakePeer(a);
    pa.request.mockImplementation(async (message) => ({
      type: "WORKSPACE_RESPONSE",
      op: message.op,
      result:
        message.op === "chats.list"
          ? {
              chats: [
                { id: "newer", folder: "/workspace/repo", updatedAt: 30 },
              ],
              chatDeletions: ["gone"],
            }
          : { target: a.workspaceId },
    }));
    const client = new WorkspaceRuntimeClient({
      open: async () => pa.peer,
      workspaces: () => [],
    });
    const row = (id: string, updatedAt: number) => ({
      id: cloudScopedId(a, id),
      folder: cloudWorkspaceKey(a),
      updatedAt,
    });
    await client.request({
      type: "WORKSPACE_REQUEST",
      op: "chats.bulkUpsert",
      params: { chats: [row("gone", 50), row("newer", 20), row("fresh", 10)] },
    });
    expect(pa.request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        params: {
          chats: [{ id: "fresh", folder: "/workspace/repo", updatedAt: 10 }],
        },
      }),
      5000,
    );
    client.dispose();
  });
});

describe("cloud v2 history ownership", () => {
  it.each(["ordinary", "bounded", "windowPart", "rowPart", "error"] as const)(
    "rejects a mismatched %s reply before publishing a worker window", async kind => {
      const peer = fakePeer(a);
      const readHistory = vi.fn(async () => ({ chats: [], chatDeletions: [] }));
      const client = new WorkspaceRuntimeClient({ open: async () => peer.peer, readHistory, historyRoot: () => MIRROR_ROOT, workspaces: () => [] });
      const read = () => client.request({ type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId: cloudScopedId(a, "chat") } });
      try {
        await client.warmWorkspace(a);
        readHistory.mockClear();
        const at = { epoch: "worker", after: 2 };
        const row = { msgId: "old", kind: "text", payload: "old", createdAt: 1 };
        if (kind === "windowPart") peer.request.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", op: "messages.window",
          result: { messages: [], continuation: { ...at, start: 0, end: 1 } } });
        if (kind === "rowPart") peer.request.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", op: "messages.window",
          result: { messages: [{ msgId: row.msgId, payloadLength: row.payload.length }], at } });
        const result = kind === "rowPart" ? { chunk: row.payload, done: true }
          : { messages: [row], ...(kind === "bounded" ? { at } : {}) };
        const op = kind === "windowPart" || kind === "rowPart" ? "messages.window" : "messages.windowOlder";
        peer.request.mockResolvedValueOnce(kind === "error"
          ? { type: "WORKSPACE_ERROR", op, code: "history_too_large" }
          : { type: "WORKSPACE_RESPONSE", op, result });
        await expect(read()).rejects.toThrow(/operation/i);
        expect(readHistory).not.toHaveBeenCalled();

        // A legacy worker can omit the operation. The refused page must not satisfy the retry from cache.
        peer.request.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", result: { messages: [] } });
        expect(await read()).toMatchObject({ result: { messages: [] } });
      } finally { client.dispose(); }
    },
  );

  it("keeps the last confirmed feed position when a delta names another operation", async () => {
    const peer = fakePeer(a);
    const client = new WorkspaceRuntimeClient({ open: async () => peer.peer, workspaces: () => [],
      readHistory: async () => ({ chats: [], chatDeletions: [] }), historyRoot: () => MIRROR_ROOT });
    client.on("DB_CHANGED", () => {});
    const read = () => client.request({ type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId: cloudScopedId(a, "chat") } });
    try {
      await client.warmWorkspace(a);
      const initial = { messages: [], messageFeed: { epoch: "worker", sequence: 1 } };
      peer.request.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", op: "messages.window", result: initial });
      expect(await read()).toMatchObject({ result: initial });
      peer.emit("DB_CHANGED", { kinds: ["messages"], chatIds: ["chat"] });
      const delta = { unchanged: true, messageFeed: { epoch: "worker", sequence: 2 } };
      peer.request.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", op: "messages.window", result: delta });
      await expect(read()).rejects.toThrow(/operation/i);
      peer.emit("DB_CHANGED", { kinds: ["messages"], chatIds: ["chat"] });
      peer.request.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", op: "messages.changes", result: delta });
      expect(await read()).toMatchObject({ result: { messages: [], messageFeed: delta.messageFeed } });
      expect(peer.request.mock.calls.at(-1)?.[0]).toMatchObject({ op: "messages.changes", params: { after: 1 } });
    } finally { client.dispose(); }
  });

  it("replaces a held sleeping search with current worker results and follows streamed edits", async () => {
    const peer = fakePeer(a), pending = deferred<Record<string, unknown>>();
    let payload = '{"text":"live needle"}';
    peer.request.mockImplementation(async message => ({ type: "WORKSPACE_RESPONSE", op: message.op,
      result: message.op === "messages.search"
        ? { hits: [{ chatId: "chat", msgId: "message", payload, createdAt: 1 }] }
        : { chats: [], chatDeletions: [] } }));
    const readHistory = vi.fn(async (_target: unknown, op: string) => op === "messages.search"
      ? pending.promise : { chats: [], chatDeletions: [] });
    const open = vi.fn(async () => peer.peer);
    const client = new WorkspaceRuntimeClient({ open, readHistory, historyRoot: () => MIRROR_ROOT, workspaces: () => [] });
    const request = { type: "WORKSPACE_REQUEST", op: "messages.search", params: { folder: cloudWorkspaceKey(a), query: "needle" } } as const;
    const changed = vi.fn(); client.on("DB_CHANGED", changed);
    try {
      const cold = client.request(request);
      await vi.waitFor(() => expect(readHistory).toHaveBeenCalledWith(expect.anything(), "messages.search", { folder: MIRROR_ROOT, query: "needle" }));
      expect(open).not.toHaveBeenCalled();
      await client.warmWorkspace(a);
      pending.resolve({ hits: [{ chatId: "chat", msgId: "message", payload: '{"text":"stale needle"}', createdAt: 1 }] });
      expect(await cold).toMatchObject({ result: { hits: [{ chatId: cloudScopedId(a, "chat"), payload }] } });
      expect(peer.request).toHaveBeenCalledWith(expect.objectContaining({ op: "messages.search", params: { folder: peer.peer.scope.root, query: "needle" } }), expect.anything());
      payload = '{"text":"streamed needle"}';
      changed.mockClear();
      peer.emit("DB_CHANGED", { kinds: ["messages"], chatIds: ["chat"] });
      expect(changed).toHaveBeenCalledWith(expect.objectContaining({ chatIds: [cloudScopedId(a, "chat")] }));
      expect(await client.request(request)).toMatchObject({ result: { hits: [{ payload }] } });
    } finally { client.dispose(); }
  });

  it("reads a connected worker's chat list natively and the control plane's mirror while it is away", async () => {
    const peer = fakePeer(a);
    peer.request.mockImplementation(async (message: Record<string, unknown>) => ({ type: "WORKSPACE_RESPONSE", op: message.op,
      result: message.op === "chats.list" ? { chats: [{ id: "live" }], chatDeletions: [] } : {} }));
    const readHistory = vi.fn(async () => ({ chats: [{ id: "mirrored" }], chatDeletions: [] }));
    const client = new WorkspaceRuntimeClient({ open: async () => peer.peer, readHistory, historyRoot: () => MIRROR_ROOT, workspaces: () => [] });
    try {
      const offline = await client.request({ type: "WORKSPACE_REQUEST", op: "chats.list", params: { workspaceId: cloudWorkspaceKey(a) } } as never);
      expect(JSON.stringify(offline)).toContain("mirrored");
      await client.warmWorkspace(a);
      const live = await client.chatSnapshot("all");
      expect(JSON.stringify(live)).toContain("live");
      expect(peer.request).toHaveBeenCalledWith(expect.objectContaining({ op: "chats.list" }), expect.anything());
    } finally { client.dispose(); }
  });
});

describe("Team sharing readers", () => {
  it("never opens a teammate's workspace for a reader: history comes from the mirror, everything else refuses without a connection", async () => {
    const peer = fakePeer(a), open = vi.fn(async () => peer.peer);
    const readHistory = vi.fn(async (_target: CloudWorkspaceTarget, op: string) => op === "chats.list"
      ? { chats: [], chatDeletions: [], revision: 1 } : { messages: [] });
    let reader = true;
    const client = new WorkspaceRuntimeClient({ open, readHistory, historyRoot: () => MIRROR_ROOT, workspaces: () => [], readOnly: () => reader });
    try {
      expect(await client.request({ type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId: cloudScopedId(a, "chat"), limit: 100 } } as never))
        .toMatchObject({ result: { messages: [] } });
      await expect(client.warmWorkspace(a)).rejects.toThrow(/read only/i);
      await expect(client.request({ type: "WORKSPACE_REQUEST", op: "git.status", params: { workspaceId: cloudScopedId(a, "local-main") } } as never)).rejects.toThrow(/read only/i);
      expect(open).not.toHaveBeenCalled();
      reader = false;
      await client.warmWorkspace(a);
      expect(open).toHaveBeenCalledOnce();
    } finally { client.dispose(); }
  });
});

describe("prompt receipt fan-out", () => {
  it("names each frame's workspace, reports push per workspace, and stops at retirement", async () => {
    const peer = fakePeer(a), listeners = new Set<(frame: unknown) => void>();
    Object.assign(peer.peer.client, { promptReceiptsLive: true,
      onPromptReceipts: (listener: (frame: unknown) => void) => { listeners.add(listener); return () => listeners.delete(listener); } });
    const client = new WorkspaceRuntimeClient({ open: async () => peer.peer, workspaces: () => [] });
    const received = vi.fn();
    try {
      const off = client.onCloudPromptReceipts(received);
      expect(client.promptReceiptsLiveForWorkspace(cloudWorkspaceKey(a))).toBe(false);
      await client.warmWorkspace(a);
      expect(client.promptReceiptsLiveForWorkspace(cloudWorkspaceKey(a))).toBe(true);
      expect(client.promptReceiptsLiveForWorkspace(cloudWorkspaceKey(b))).toBe(false);
      const frame = { type: "CLOUD_PROMPT_RECEIPT", chatId: "chat", revision: 1, epoch: "0" };
      for (const listener of listeners) listener(frame);
      expect(received).toHaveBeenCalledExactlyOnceWith({ organizationId: a.organizationId, workspaceId: a.workspaceId, frame });
      client.clearCloudConnections();
      expect(listeners.size).toBe(0);
      off();
    } finally { client.dispose(); }
  });
});
