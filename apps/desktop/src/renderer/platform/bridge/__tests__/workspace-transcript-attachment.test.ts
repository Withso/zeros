import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { createMessage } from "@zeros/protocol";
import { openWorkspaceReader, type WorkspaceScope } from "@zeros/protocol/workspace-client";
import { RuntimeClient, type ConnectionStatus } from "@/renderer/platform/bridge/ws-client";
import { WorkspaceRuntimeClient, type CloudPeer } from "@/renderer/platform/bridge/workspace-runtime-client";
import { cloudScopedId } from "@/renderer/platform/bridge/cloud-workspace-key";
import { setRemoteRouter } from "@/renderer/platform/bridge/remote-router";
import { transcriptAttachment } from "@/renderer/platform/bridge/workspace-transcript-attachment";
import * as wire from "@/renderer/platform/bridge/cloud-runtime-wire";
import { SessionStore } from "../../../../../../cloud-worker/src/sessions/session-store";
import { ChatService } from "../../../../../../cloud-worker/src/workspace/chat-service";
import { WorkspaceScope as WorkerScope } from "../../../../../../cloud-worker/src/workspace/scope";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const target = { organizationId: uuid(2), workspaceId: uuid(3) };
const root = "/home/user/Owner/repo";
const identity = { accountId: "viewer", deviceId: "mac", projectId: "project", repositoryId: "repo", chatId: "chat", accessRevision: "one" };
const localPersonal: WorkspaceScope = { ...identity, placement: "local", owner: "personal", ownerId: "personal", workspaceId: "w1", profileId: "profile" };
const localOrganization: WorkspaceScope = { ...localPersonal, owner: "organization", ownerId: "org1" };
const cloud: WorkspaceScope = { ...identity, placement: "cloud", owner: "organization", ownerId: target.organizationId, workspaceId: target.workspaceId };
const personalCloud: WorkspaceScope = { ...cloud, owner: "personal" };

const row = (msgId: string, kind = "tool_call") => ({ msgId, kind, createdAt: 5, payload: JSON.stringify({ id: msgId, extra: "🌱", result: [1, 2] }) });
const opening = { ...row("u1", "text"), payload: JSON.stringify({ role: "user", text: "Fix it", attachments: [{ name: "a.png" }] }) };
const latest = { turnOpening: opening, messages: [row("t2"), row("t3", "thought")] };

vi.mock("@/renderer/platform/bridge/cloud-runtime-wire", async original => {
  const actual = await original<typeof import("@/renderer/platform/bridge/cloud-runtime-wire")>();
  return { ...actual, cloudRequestTarget: vi.fn(actual.cloudRequestTarget) };
});

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  setRemoteRouter(null);
  vi.restoreAllMocks();
});

/** The Local engine behind the existing client: every request it would send reaches this, with its reply. */
function localEngine(reply: (message: { op: string; params: Record<string, unknown> }) => unknown) {
  return vi.spyOn(RuntimeClient.prototype, "request").mockImplementation(async (message: unknown) => {
    const sent = message as { id?: string; op: string; params: Record<string, unknown> };
    const result = reply(sent);
    const envelope = result && typeof result === "object" && "type" in result;
    return result instanceof Promise || envelope ? result : createMessage({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: sent.id ?? "", op: sent.op, result } as never);
  });
}

type MirrorRead = Mock<(target: unknown, op: string, params: Record<string, unknown>) => Promise<unknown>>;
function desktop(readHistory: MirrorRead = vi.fn(async () => ({ messages: [] })), account = () => "A") {
  const open = vi.fn(async () => { throw new Error("the VM must stay stopped"); });
  const client = new WorkspaceRuntimeClient({ open, readHistory: readHistory as never, identity: account, historyRoot: () => root, workspaces: () => [] });
  cleanups.push(() => client.dispose());
  return { client, open, readHistory };
}

async function attach(client: WorkspaceRuntimeClient, scope: () => WorkspaceScope | null, offer = ["transcript"] as const) {
  const lifetime = new AbortController();
  const initial = scope();
  if (!initial) throw new Error("no scope");
  const reader = await openWorkspaceReader(transcriptAttachment({ client, scope, signal: lifetime.signal }), initial, [...offer], lifetime.signal);
  if (!reader.ok) throw new Error(reader.code);
  cleanups.push(() => reader.value.close());
  return { reader: reader.value, lifetime };
}

describe("Local transcript attachment", () => {
  it.each([["Personal", localPersonal], ["organization", localOrganization]] as const)(
    "%s: reads the latest window and older pages from the Local engine unchanged", async (_name, scope) => {
      const sent: unknown[] = [];
      const engine = localEngine(({ op, params }) => {
        sent.push({ op, params });
        return op === "messages.window" ? latest : params.beforeMsgId === "u1" ? { messages: [row("u0", "text")] } : { messages: [] };
      });
      const { client, open, readHistory } = desktop();
      const { reader } = await attach(client, () => scope);
      expect(reader.capabilities).toEqual(["transcript"]);
      expect(await reader.read({ method: "transcript", limit: 2 })).toEqual({ ok: true, value: { method: "transcript", window: latest } });
      expect(await reader.read({ method: "transcript", limit: 50, beforeMsgId: "u1" }))
        .toEqual({ ok: true, value: { method: "transcript", window: { messages: [row("u0", "text")] } } });
      // An empty page ends pagination.
      expect(await reader.read({ method: "transcript", limit: 50, beforeMsgId: "u0" }))
        .toEqual({ ok: true, value: { method: "transcript", window: { messages: [] } } });
      expect(sent).toEqual([
        { op: "messages.window", params: { chatId: "chat", limit: 2 } },
        { op: "messages.windowOlder", params: { chatId: "chat", beforeMsgId: "u1", limit: 50 } },
        { op: "messages.windowOlder", params: { chatId: "chat", beforeMsgId: "u0", limit: 50 } },
      ]);
      expect([engine.mock.calls.length, readHistory.mock.calls.length, open.mock.calls.length]).toEqual([3, 0, 0]);
    });

  it("keeps a hostile cursor naming Cloud or a remote host on the Local engine as data", async () => {
    const sent: unknown[] = [];
    localEngine(({ op, params }) => { sent.push({ op, params }); return { messages: [] }; });
    const router = { claims: vi.fn(() => false), request: vi.fn() };
    setRemoteRouter(router);
    const { client, open, readHistory } = desktop();
    const { reader } = await attach(client, () => localPersonal);
    const hostile = [cloudScopedId(target, "chat"), `cloud://${target.organizationId}/${target.workspaceId}`, "remote://host/w1", "remote:host:w1:chat"];
    for (const beforeMsgId of hostile)
      expect(await reader.read({ method: "transcript", limit: 5, beforeMsgId })).toMatchObject({ ok: true });
    expect(sent).toEqual(hostile.map(beforeMsgId => ({ op: "messages.windowOlder", params: { chatId: "chat", beforeMsgId, limit: 5 } })));
    expect([router.request.mock.calls.length, readHistory.mock.calls.length, open.mock.calls.length]).toEqual([0, 0, 0]);
  });

  it("refuses rather than reaching another destination the client's routing selects", async () => {
    const engine = localEngine(() => latest);
    const router = { claims: vi.fn(() => true), request: vi.fn() };
    setRemoteRouter(router);
    const { client } = desktop();
    const { reader } = await attach(client, () => localPersonal);
    expect(await reader.read({ method: "transcript", limit: 5 })).toEqual({ ok: false, code: "unsupported" });
    expect([router.request.mock.calls.length, engine.mock.calls.length]).toEqual([0, 0]);
  });

  it("does not offer a Local transcript while the client runs a Cloud runtime", async () => {
    const engine = localEngine(() => latest);
    const { client } = desktop();
    vi.spyOn(client, "executionIdentity", "get").mockReturnValue({ kind: "cloud", ...target, generation: 1, authorityEpoch: 1, engineInstanceId: uuid(9) });
    const { reader } = await attach(client, () => localPersonal);
    expect(reader.capabilities).toEqual([]);
    expect(await reader.read({ method: "transcript", limit: 5 })).toEqual({ ok: false, code: "unsupported" });
    expect(engine).not.toHaveBeenCalled();
  });

  it("drops a Local reply that arrives after the client switched runtimes", async () => {
    let answer!: (value: unknown) => void;
    localEngine(() => new Promise(resolve => { answer = resolve; }));
    const { client } = desktop();
    const { reader } = await attach(client, () => localPersonal);
    const pending = reader.read({ method: "transcript", limit: 5 });
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    vi.spyOn(client, "executionIdentity", "get").mockReturnValue({ kind: "cloud", ...target, generation: 1, authorityEpoch: 1, engineInstanceId: uuid(9) });
    answer(createMessage({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: "", op: "messages.window", result: latest } as never));
    expect(await pending).toEqual({ ok: false, code: "scope-changed" });
  });

  it("refuses an engine error and a window the shared contract cannot carry, without trimming it", async () => {
    let result: unknown;
    localEngine(({ op }) => result instanceof Error
      ? createMessage({ type: "WORKSPACE_ERROR", source: "engine", requestId: "", op, code: "WORKSPACE_NOT_FOUND", message: "gone" } as never)
      : result);
    const { client } = desktop();
    const { reader } = await attach(client, () => localPersonal);
    for (const window of [
      { ...latest, projection: { rows: 2 } },
      { messages: [{ ...row("t1"), payload: { text: "not serialized" } }] },
      { messages: [row("t1"), row("t1")] },
      { messages: [{ ...row("t1"), sender: "someone" }] },
    ]) {
      result = window;
      expect(await reader.read({ method: "transcript", limit: 5 })).toEqual({ ok: false, code: "unsupported" });
    }
    result = { messages: [row("a"), row("b"), row("c")] };
    expect(await reader.read({ method: "transcript", limit: 2, beforeMsgId: "d" })).toEqual({ ok: false, code: "unsupported" });
    result = new Error();
    expect(await reader.read({ method: "transcript", limit: 5 })).toEqual({ ok: false, code: "unavailable" });
  });

  it("passes a large live tool result unchanged and refuses a window over the combined payload budget", async () => {
    let window: unknown;
    localEngine(() => window);
    const { client } = desktop();
    const { reader } = await attach(client, () => localPersonal);
    const large = { ...row("t1"), payload: JSON.stringify({ result: "x".repeat(2_000_000) }) };
    window = { messages: [large] };
    expect(await reader.read({ method: "transcript", limit: 5 })).toEqual({ ok: true, value: { method: "transcript", window } });
    window = { messages: Array.from({ length: 9 }, (_, index) => ({ ...large, msgId: `t${index}` })) };
    expect(await reader.read({ method: "transcript", limit: 9 })).toEqual({ ok: false, code: "unsupported" });
  });
});

describe("scope, lifetime and capability", () => {
  it("refuses when the client's own routing would choose another destination", async () => {
    const engine = localEngine(() => latest);
    const readHistory = vi.fn(async () => ({ messages: [] }));
    const { client, open } = desktop(readHistory);
    const other = { ...target, workspaceId: uuid(31) };
    for (const [scope, routed] of [[localPersonal, target], [cloud, other], [cloud, null]] as const) {
      const { reader } = await attach(client, () => scope);
      vi.mocked(wire.cloudRequestTarget).mockReturnValueOnce(routed);
      expect(await reader.read({ method: "transcript", limit: 5 })).toEqual({ ok: false, code: "unsupported" });
    }
    expect([engine.mock.calls.length, readHistory.mock.calls.length, open.mock.calls.length]).toEqual([0, 0, 0]);
  });

  it("opens no attachment for a scope the trusted source does not hold", async () => {
    const engine = localEngine(() => latest);
    const { client } = desktop();
    const lifetime = new AbortController();
    for (const live of [null, { ...localPersonal, workspaceId: "w2" }, { ...localPersonal, profileId: "other" }]) {
      const reader = await openWorkspaceReader(transcriptAttachment({ client, scope: () => live, signal: lifetime.signal }),
        localPersonal, ["transcript"], lifetime.signal);
      expect(reader.ok).toBe(false);
    }
    expect(engine).not.toHaveBeenCalled();
  });

  it("refuses before sending once the trusted scope changes, and drops a reply that lands after it changes", async () => {
    let answer!: (value: unknown) => void;
    const engine = localEngine(() => new Promise(resolve => { answer = resolve; }));
    const { client } = desktop();
    let live: WorkspaceScope | null = localPersonal;
    const { reader } = await attach(client, () => live);
    const pending = reader.read({ method: "transcript", limit: 5 });
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    live = { ...localPersonal, accessRevision: "two" };
    answer(createMessage({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: "", op: "messages.window", result: latest } as never));
    expect(await pending).toEqual({ ok: false, code: "scope-changed" });

    const second = await attach(client, () => live);
    live = null;
    expect(await second.reader.read({ method: "transcript", limit: 5 })).toEqual({ ok: false, code: "scope-changed" });
    expect(engine).toHaveBeenCalledOnce();
  });

  it("ends in-flight and later reads when the attachment is aborted", async () => {
    let answer!: (value: unknown) => void;
    const engine = localEngine(() => new Promise(resolve => { answer = resolve; }));
    const { client } = desktop();
    const lifetime = new AbortController();
    const transport = transcriptAttachment({ client, scope: () => localPersonal, signal: lifetime.signal });
    const opened = await openWorkspaceReader(transport, localPersonal, ["transcript"]);
    if (!opened.ok) throw new Error(opened.code);
    const pending = opened.value.read({ method: "transcript", limit: 5 });
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    lifetime.abort();
    expect(await pending).toEqual({ ok: false, code: "stale-connection" });
    answer(createMessage({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: "", op: "messages.window", result: latest } as never));
    expect(await opened.value.read({ method: "transcript", limit: 5 })).toEqual({ ok: false, code: "stale-connection" });
    // The existing client received the same signal, so the Local engine request is cancelled with it.
    expect((engine.mock.calls[0]![1] as { signal: AbortSignal }).signal.aborted).toBe(true);
    expect(engine).toHaveBeenCalledOnce();
    await expect(transport.connect({} as never)).rejects.toThrow(/ended/);
  });

  it("refuses a remote placement and a peer without the capability explicitly", async () => {
    const engine = localEngine(() => latest);
    const { client, readHistory } = desktop();
    const remote = { ...identity, placement: "remote", owner: "personal", ownerId: "personal", workspaceId: uuid(4), pairingId: "pair",
      hostId: uuid(5), profileId: uuid(6), deviceId: uuid(7), grantEpoch: 1, bindingGeneration: 1 } as unknown as WorkspaceScope;
    for (const [scope, offer] of [[remote, ["transcript"]], [localPersonal, ["history"]]] as const) {
      const lifetime = new AbortController();
      const reader = await openWorkspaceReader(transcriptAttachment({ client, scope: () => scope, signal: lifetime.signal }), scope, [...offer]);
      if (!reader.ok) throw new Error(reader.code);
      expect(reader.value.capabilities).toEqual([]);
      expect(await reader.value.read({ method: "transcript", limit: 5 })).toEqual({ ok: false, code: "unsupported" });
      reader.value.close();
    }
    expect([engine.mock.calls.length, readHistory.mock.calls.length]).toEqual([0, 0]);
  });
});

describe("managed Cloud transcript attachment", () => {
  it.each([["organization", cloud], ["Personal", personalCloud]] as const)(
    "%s, stopped: reads the mirror by the scoped native chat ID and never wakes the VM", async (_name, scope) => {
      const window = { ...latest, historyState: { revision: 4, beforeEpoch: "2" } };
      const readHistory = vi.fn(async (_target: unknown, op: string, params: Record<string, unknown>) =>
        op === "chats.list" ? { chats: [{ id: "chat", folder: root, title: "Saved" }] }
          : op === "messages.window" ? window : params.beforeMsgId === "u1" ? { messages: [row("u0", "text")] } : { messages: [] });
      const engine = localEngine(() => { throw new Error("Cloud must not reach the Local engine"); });
      const { client, open } = desktop(readHistory);
      const { reader } = await attach(client, () => scope);
      expect(await reader.read({ method: "transcript", limit: 2 })).toEqual({ ok: true, value: { method: "transcript", window } });
      expect(await reader.read({ method: "transcript", limit: 2, beforeMsgId: "u1" }))
        .toEqual({ ok: true, value: { method: "transcript", window: { messages: [row("u0", "text")] } } });
      expect(readHistory.mock.calls.map(call => call.slice(0, 3))).toEqual([
        [expect.objectContaining(target), "chats.list", {}],
        [expect.objectContaining(target), "messages.window", { chatId: "chat", limit: 2 }],
        [expect.objectContaining(target), "messages.windowOlder", { chatId: "chat", beforeMsgId: "u1", limit: 2 }],
      ]);
      expect([open.mock.calls.length, engine.mock.calls.length]).toEqual([0, 0]);
    });

  it("refuses a mirror window carrying sender attribution instead of dropping it", async () => {
    const readHistory = vi.fn(async (_target: unknown, op: string) => op === "chats.list" ? { chats: [] }
      : { messages: [row("u1", "text")], senders: { u1: { userId: uuid(8) } } });
    const { client, open } = desktop(readHistory);
    const { reader } = await attach(client, () => cloud);
    expect(await reader.read({ method: "transcript", limit: 5 })).toEqual({ ok: false, code: "unsupported" });
    expect(open).not.toHaveBeenCalled();
  });

  it("drops the read when the account changes A → B → A while the mirror is answering", async () => {
    let release!: (value: unknown) => void;
    const list = new Promise(resolve => { release = resolve; });
    const readHistory = vi.fn().mockReturnValueOnce(list).mockResolvedValue({ messages: [row("secret")] });
    let account = "A";
    const { client, open } = desktop(readHistory, () => account);
    let live: WorkspaceScope = cloud;
    const { reader } = await attach(client, () => live);
    const pending = reader.read({ method: "transcript", limit: 5 });
    await vi.waitFor(() => expect(readHistory).toHaveBeenCalledOnce());
    account = "B"; live = { ...cloud, accountId: "other" }; client.clearCloudConnections();
    account = "A"; live = cloud; client.clearCloudConnections();
    release({ chats: [{ id: "chat", folder: root, title: "Saved" }] });
    expect(await pending).toEqual({ ok: false, code: "unavailable" });
    expect(readHistory.mock.calls.map(call => call[1])).toEqual(["chats.list"]);
    expect(open).not.toHaveBeenCalled();
  });

  it("drops a mirror reply that lands after an account switch or abort", async () => {
    for (const end of ["account", "abort"] as const) {
      let release!: (value: unknown) => void;
      const held = new Promise(resolve => { release = resolve; });
      const readHistory = vi.fn(async (_target: unknown, op: string) => op === "chats.list" ? { chats: [] } : held);
      const { client, open } = desktop(readHistory);
      let live: WorkspaceScope = cloud;
      const { reader, lifetime } = await attach(client, () => live);
      const pending = reader.read({ method: "transcript", limit: 5 });
      await vi.waitFor(() => expect(readHistory).toHaveBeenCalledTimes(2));
      if (end === "account") live = { ...cloud, accountId: "other" };
      else lifetime.abort();
      release({ messages: [row("secret")] });
      expect(await pending).toEqual({ ok: false, code: end === "account" ? "scope-changed" : "stale-connection" });
      expect(open).not.toHaveBeenCalled();
    }
  });

  it("refuses a chat the scope does not own: another workspace's chat is never addressed", async () => {
    const readHistory = vi.fn(async (_target: unknown, op: string) => op === "chats.list" ? { chats: [] } : { messages: [] });
    const { client } = desktop(readHistory);
    const { reader } = await attach(client, () => ({ ...cloud, workspaceId: uuid(30) }));
    await reader.read({ method: "transcript", limit: 5 });
    expect(readHistory.mock.calls.map(call => call[0])).toEqual([
      expect.objectContaining({ workspaceId: uuid(30) }), expect.objectContaining({ workspaceId: uuid(30) })]);
  });
});

describe("managed Cloud transcript attachment, running worker", () => {
  /** The real worker store and chat service behind the existing client, over an in-memory peer. */
  async function runningWorker() {
    vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
    const directory = await mkdtemp(join(tmpdir(), "transcript-attachment-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const workerScope = new WorkerScope({ organizationId: target.organizationId, id: target.workspaceId, checkoutPath: directory, repository: "owner/repo", branch: "main" } as never);
    const store = await SessionStore.open(join(directory, "state"), workerScope.key);
    cleanups.push(() => store.flush());
    const service = new ChatService(store, workerScope, async () => {}, undefined, { historyReplacement: () => true });
    await store.upsert({ id: "chat", folder: directory, createdAt: 1, agentId: "codex", title: "C" });
    const request = vi.fn(async (message: Record<string, unknown>) =>
      ({ type: "WORKSPACE_RESPONSE", op: message.op, result: await service.handle(String(message.op), (message.params ?? {}) as Record<string, unknown>) }));
    const scope = { ...target, root: directory, engineWorkspaceId: target.workspaceId };
    const peer = { client: { request, status: "connected" as ConnectionStatus, onStatusChange: () => () => {}, on: () => () => {} },
      scope, release: () => {} } as unknown as CloudPeer;
    const readHistory: MirrorRead = vi.fn(async () => ({ chats: [], chatDeletions: [] }));
    const open = vi.fn(async () => peer);
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], readHistory: readHistory as never, historyRoot: () => directory });
    cleanups.push(() => client.dispose());
    client.on("DB_CHANGED", () => {});
    await client.warmWorkspace(scope);
    return { store, service, client, request, open, readHistory };
  }

  it("reads the worker's own latest window and older page unchanged, with its feed and replacement state", async () => {
    const w = await runningWorker();
    await w.store.importMessages("chat", [opening, row("t2"), row("t3", "thought"), row("t4", "text")]);
    const opened = w.open.mock.calls.length;
    const { reader } = await attach(w.client, () => cloud);
    const oracle = await w.service.handle("messages.window", { chatId: "chat", limit: 2 });
    const first = await reader.read({ method: "transcript", limit: 2 });
    expect(first).toEqual({ ok: true, value: { method: "transcript", window: oracle } });
    expect(first.ok && first.value.method === "transcript" && first.value.window).toMatchObject({ messageFeed: expect.any(Object), historyState: expect.any(Object) });
    const older = await w.service.handle("messages.windowOlder", { chatId: "chat", beforeMsgId: "t3", limit: 2 });
    expect(await reader.read({ method: "transcript", limit: 2, beforeMsgId: "t3" })).toEqual({ ok: true, value: { method: "transcript", window: older } });
    // The existing client reads a running worker in bounded parts.
    expect(w.request.mock.calls.map(call => [call[0].op, call[0].params]).filter(([op]) => op !== "chats.list")).toEqual([
      ["messages.window", { chatId: "chat", limit: 2, maxBytes: expect.any(Number) }],
      ["messages.windowOlder", { chatId: "chat", beforeMsgId: "t3", limit: 2, maxBytes: expect.any(Number) }]]);
    // The running worker answers; the reader opens nothing further and never consults the mirror for these reads.
    expect([w.open.mock.calls.length - opened, w.readHistory.mock.calls.filter(call => call[1] !== "chats.list").length]).toEqual([0, 0]);
  });
});
