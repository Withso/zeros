import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { createMessage } from "@zeros/protocol";
import { ControlPlaneError } from "@/renderer/features/team/control-plane";
import { runSessionId } from "@zeros/protocol/run-actions";
import { openWorkspaceReader, type WorkspaceScope } from "@zeros/protocol/workspace-client";
import * as portable from "@zeros/protocol/workspace-client";
import { windowMessagesSnapshot, windowOlderMessages } from "@/renderer/features/agent/agent-history-client";
import { setActiveBridge } from "../active-bridge";
import { bridgeMessageWindowOlder, bridgeMessageWindowSnapshot } from "../workspace-bridge";
import { RuntimeClient, type ConnectionStatus } from "@/renderer/platform/bridge/ws-client";
import { WorkspaceRuntimeClient, type CloudPeer } from "@/renderer/platform/bridge/workspace-runtime-client";
import { cloudScopedId, cloudWorkspaceKey } from "@/renderer/platform/bridge/cloud-workspace-key";
import { setRemoteRouter } from "@/renderer/platform/bridge/remote-router";
import { transcriptAttachment } from "@/renderer/platform/bridge/workspace-transcript-attachment";
import * as wire from "@/renderer/platform/bridge/cloud-runtime-wire";
import { closeZerosDb, setZerosDbPathForTesting } from "../../../../engine/db";
import { upsertChatMessagesBulk, windowChatMessagesPage, windowOlderChatMessages } from "../../../../engine/db/messages";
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
    const router = { claims: vi.fn(() => false), request: vi.fn(), connected: () => false, terminals: {} as never, accessKey: () => "", fileListKey: () => undefined, opensPages: () => false };
    setRemoteRouter(router);
    const { client, open, readHistory } = desktop();
    const { reader } = await attach(client, () => localPersonal);
    const hostile = [cloudScopedId(target, "chat"), `cloud://${target.organizationId}/${target.workspaceId}`, "remote://host/w1", "remote:host:w1:chat"];
    for (const beforeMsgId of hostile)
      expect(await reader.read({ method: "transcript", limit: 5, beforeMsgId })).toMatchObject({ ok: true });
    expect(sent).toEqual(hostile.map(beforeMsgId => ({ op: "messages.windowOlder", params: { chatId: "chat", beforeMsgId, limit: 5 } })));
    expect([router.request.mock.calls.length, readHistory.mock.calls.length, open.mock.calls.length]).toEqual([0, 0, 0]);
  });

  it("discards a valid older window returned for a latest-window request", async () => {
    localEngine(() => createMessage({
      type: "WORKSPACE_RESPONSE", source: "engine", requestId: "", op: "messages.windowOlder",
      result: { messages: [row("old", "text")] },
    } as never));
    const { client } = desktop();
    const { reader } = await attach(client, () => localPersonal);
    expect(await reader.read({ method: "transcript", limit: 1 })).toEqual({ ok: false, code: "unavailable" });
  });

  it("refuses a transcript claimed by another destination", async () => {
    const engine = localEngine(() => latest);
    const router = { claims: vi.fn(() => true), request: vi.fn(), connected: () => false, terminals: {} as never, accessKey: () => "", fileListKey: () => undefined, opensPages: () => false };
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

  it.each([uuid(8), undefined])("accepts the first Local handshake during a cold read (%s) and retires on replacement", async instanceId => {
    const { client } = desktop();
    const transport = client as unknown as { handleIncoming(message: unknown): void };
    const ready = (id?: string) => transport.handleIncoming({ type: "ENGINE_READY", instanceId: id });
    const engine = localEngine(() => {
      ready(instanceId);
      return latest;
    });
    const { reader } = await attach(client, () => localPersonal);
    const read = () => reader.read({ method: "transcript", limit: 2 });
    expect(await read()).toMatchObject({ ok: true, value: { window: latest } });
    expect(await read()).toMatchObject({ ok: true, value: { window: latest } });
    ready(uuid(9));
    ready(instanceId);
    expect(await read()).toEqual({ ok: false, code: "scope-changed" });
    expect(engine).toHaveBeenCalledTimes(2);
  });

  it("requires a fresh attachment when the confirmed Local engine is replaced", async () => {
    const engine = localEngine(() => latest);
    const { client } = desktop();
    const transport = client as unknown as { handleIncoming(message: unknown): void };
    transport.handleIncoming({ type: "ENGINE_READY", instanceId: uuid(8) });
    const { reader } = await attach(client, () => localPersonal);
    transport.handleIncoming({ type: "ENGINE_READY", instanceId: uuid(9) });
    expect(await reader.read({ method: "transcript", limit: 1 })).toEqual({ ok: false, code: "scope-changed" });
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

  it("observes a rejected read even if dispatch itself ends the attachment", async () => {
    const { client } = desktop();
    const { reader, lifetime } = await attach(client, () => localPersonal);
    localEngine(() => {
      lifetime.abort();
      throw new Error("connection closed during dispatch");
    });
    expect(await reader.read({ method: "transcript", limit: 1 })).toEqual({ ok: false, code: "stale-connection" });
    await new Promise(resolve => setTimeout(resolve, 0));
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
  it.each(["shared", "late", "retired"] as const)("checks readers before retrying cached history (%s)", async state => {
    vi.useFakeTimers();
    try {
      const cached = { messages: [row("cached")] };
      const fresh = { messages: [row("fresh")] };
      const readHistory = vi.fn().mockResolvedValueOnce({ chats: [] }).mockResolvedValueOnce(cached)
        .mockRejectedValueOnce(new ControlPlaneError(503, "github_unavailable", "Unavailable")).mockResolvedValue(fresh);
      const { client, open } = desktop(readHistory);
      const first = await attach(client, () => cloud);
      const second = await attach(client, () => cloud);
      const read = (entry: typeof first) => entry.reader.read({ method: "transcript", limit: 2 });
      expect(await read(first)).toMatchObject({ ok: true, value: { window: cached } });
      await vi.advanceTimersByTimeAsync(2_000);
      const results = state === "late" ? [await read(first), await read(second)] : await Promise.all([read(first), read(second)]);
      for (const result of results)
        expect(result).toMatchObject({ ok: true, value: { window: cached } });
      expect(readHistory).toHaveBeenCalledTimes(3);
      first.lifetime.abort();
      if (state === "retired") second.lifetime.abort();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(readHistory).toHaveBeenCalledTimes(state === "retired" ? 3 : 4);
      expect(open).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each(["abort", "membership", "timer", "retained", "independent warmup"] as const)(
    "keeps a failed prerequisite retry only for a current reader (%s)", async change => {
      vi.useFakeTimers();
      try {
        let fail!: (error: unknown) => void;
        const list = new Promise((_, reject) => { fail = reject; });
        const readHistory = vi.fn().mockReturnValueOnce(list).mockImplementation(async (_, op) =>
          op === "chats.list" ? { chats: [] } : { messages: [row("one")] });
        const { client, open } = desktop(readHistory);
        let active: WorkspaceScope | null = cloud;
        const first = await attach(client, () => active);
        const pending = first.reader.read({ method: "transcript", limit: 5 });
        await vi.advanceTimersByTimeAsync(0);
        expect(readHistory).toHaveBeenCalledOnce();
        const warming = change === "independent warmup" ? client.warmHistoryWorkspace(target).catch(() => undefined) : undefined;
        if (change === "membership") active = null;
        else if (change !== "timer" && change !== "retained") first.lifetime.abort();
        fail(new ControlPlaneError(503, "github_unavailable", "Unavailable"));
        expect((await pending).ok).toBe(change === "timer" || change === "retained");
        await warming;
        if (change !== "retained") first.lifetime.abort();
        await vi.advanceTimersByTimeAsync(210_000);
        const expected = change === "retained" ? ["chats.list", "messages.window", "chats.list"]
          : change === "timer" ? ["chats.list", "messages.window"]
          : warming ? ["chats.list", "chats.list"] : ["chats.list"];
        expect(readHistory.mock.calls.map(call => call[1])).toEqual(expected);
        expect(open).not.toHaveBeenCalled();
      } finally { vi.useRealTimers(); }
    });

  it.each(["abort", "membership", "shared"] as const)("checks current callers before the second mirror request (%s)", async change => {
    let release!: (value: unknown) => void;
    const list = new Promise(resolve => { release = resolve; });
    const window = { messages: [row("one")] };
    const readHistory = vi.fn().mockReturnValueOnce(list).mockResolvedValue(window);
    const { client, open } = desktop(readHistory);
    let active: WorkspaceScope | null = cloud;
    const first = await attach(client, () => active);
    const second = change === "shared" ? await attach(client, () => cloud) : null;
    const pending = first.reader.read({ method: "transcript", limit: 5 });
    await vi.waitFor(() => expect(readHistory).toHaveBeenCalledOnce());
    const joined = second?.reader.read({ method: "transcript", limit: 5 });
    if (change === "membership") active = null;
    else first.lifetime.abort();
    release({ chats: [{ id: "chat", folder: root, title: "Saved" }] });
    expect(await pending).toMatchObject({ ok: false });
    if (joined) expect(await joined).toEqual({ ok: true, value: { method: "transcript", window } });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(readHistory.mock.calls.map(call => call[1])).toEqual(joined ? ["chats.list", "messages.window"] : ["chats.list"]);
    expect(open).not.toHaveBeenCalled();
  });

  it("does not open a Cloud connection on a client without passive history", async () => {
    const open = vi.fn(async () => { throw new Error("must not open"); });
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
    cleanups.push(() => client.dispose());
    const { reader } = await attach(client, () => cloud);
    expect(await reader.read({ method: "transcript", limit: 1 })).toEqual({ ok: false, code: "unsupported" });
    expect(open).not.toHaveBeenCalled();
  });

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

  it("preserves a shared mirror's known and unknown senders without waking the worker", async () => {
    const window = { messages: [row("u1", "text"), row("u2", "text")], senders: { u1: { userId: uuid(8) }, u2: null } };
    const { client, open } = desktop(vi.fn(async (_target: unknown, op: string) => op === "chats.list" ? { chats: [] } : window));
    const { reader } = await attach(client, () => cloud);
    expect(await reader.read({ method: "transcript", limit: 5 })).toEqual({ ok: true, value: { method: "transcript", window } });
    expect(open).not.toHaveBeenCalled();
  });

  it("refuses attribution outside the requested window", async () => {
    const readHistory = vi.fn(async (_target: unknown, op: string) => op === "chats.list" ? { chats: [] }
      : { messages: [row("u1", "text")], senders: { other: { userId: uuid(8) } } });
    const { client, open } = desktop(readHistory);
    const { reader } = await attach(client, () => cloud);
    expect(await reader.read({ method: "transcript", limit: 5 })).toEqual({ ok: false, code: "unsupported" });
    expect(open).not.toHaveBeenCalled();
  });

  it("retires the old reader across A → B → A before a mirror lookup", async () => {
    const readHistory = vi.fn(async () => ({ messages: [] }));
    let account = "A";
    const { client, open } = desktop(readHistory, () => account);
    const { reader } = await attach(client, () => cloud);
    account = "B"; client.clearCloudConnections();
    account = "A"; client.clearCloudConnections();
    expect(await reader.read({ method: "transcript", limit: 1 })).toEqual({ ok: false, code: "scope-changed" });
    expect(readHistory).not.toHaveBeenCalled();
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
    expect(await pending).toEqual({ ok: false, code: "scope-changed" });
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
    const lifetime = new AbortController();
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], readHistory: readHistory as never, historyRoot: () => directory,
      transcriptAuthority: () => ({ scope: () => cloud, signal: lifetime.signal }) });
    cleanups.push(() => client.dispose());
    client.on("DB_CHANGED", () => {});
    await client.warmWorkspace(scope);
    return { store, service, client, request, open, readHistory, directory };
  }

  it("retains a connected worker's provenance through the desktop snapshot", async () => {
    const w = await runningWorker();
    await w.store.importMessages("chat", [opening, row("t2")]);
    const page = await bridgeMessageWindowSnapshot(w.client, cloudScopedId(target, "chat"), 3);
    expect(page).toMatchObject({ messages: [opening, row("t2")], complete: true, source: "worker", historyState: expect.any(Object) });
    expect(w.request.mock.calls.filter(([wire]) => wire.op === "messages.window")).toHaveLength(1);
    expect(w.readHistory.mock.calls.filter(([, op]) => op === "messages.window")).toHaveLength(0);
  });

  it("stops retrying worker feed conflicts after the reader closes", async () => {
    const w = await runningWorker();
    await w.store.importMessages("chat", [opening]);
    const { reader, lifetime } = await attach(w.client, () => cloud);
    expect((await reader.read({ method: "transcript", limit: 2 })).ok).toBe(true);
    vi.useFakeTimers();
    try {
      await vi.advanceTimersByTimeAsync(16_000);
      w.request.mockClear().mockResolvedValueOnce({ type: "WORKSPACE_ERROR", op: "messages.changes", code: "command_conflict" } as never);
      const pending = reader.read({ method: "transcript", limit: 2 });
      await vi.advanceTimersByTimeAsync(0);
      expect(w.request.mock.calls.map(call => call[0].op)).toEqual(["messages.changes"]);
      lifetime.abort();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await pending).toEqual({ ok: false, code: "stale-connection" });
      expect(w.request.mock.calls.map(call => call[0].op)).toEqual(["messages.changes"]);
    } finally { vi.useRealTimers(); }
  });

  it("reads two distinct worker chats even when their IDs resemble a run terminal", async () => {
    const w = await runningWorker();
    const ids = [runSessionId(cloudWorkspaceKey(target)) + "-chat", runSessionId(w.directory) + "-chat"];
    expect(ids[0]).not.toBe(ids[1]);
    for (const id of ids) {
      await w.store.upsert({ id, folder: w.directory, createdAt: 1, agentId: "codex", title: id });
      await w.store.importMessages(id, [row(id)]);
    }
    for (const chatId of ids) {
      const { reader } = await attach(w.client, () => ({ ...cloud, chatId }));
      expect(await reader.read({ method: "transcript", limit: 1 }))
        .toMatchObject({ ok: true, value: { window: { messages: [row(chatId)] } } });
    }
  });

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

describe("desktop transcript pages", () => {
  const cloudChat = cloudScopedId(target, "chat");
  const message = (id: string) => ({
    msgId: id, kind: "text", createdAt: 5, payload: JSON.stringify({ id, createdAt: 5, kind: "text", role: "agent", text: "saved " + id }),
  });
  const tail = { messages: [message("new")] };

  function install(initial: WorkspaceScope | null, legacy = false) {
    const owner = { scope: initial, life: new AbortController() };
    const open = vi.fn(async () => { throw new Error("unexpected worker admission"); });
    const readHistory = vi.fn(async (_target: unknown, op: string, _params: unknown) =>
      op === "chats.list" ? { chats: [{ id: "chat", folder: root }] } :
      op === "messages.windowOlder" ? { messages: [message("old")] } : { ...tail, historyState: { revision: 3 } });
    const client = new WorkspaceRuntimeClient({
      open, readHistory: readHistory as never, workspaces: () => [], historyRoot: () => root,
      ...(!legacy && { transcriptAuthority: () => owner.scope && ({ scope: () => owner.scope, signal: owner.life.signal }) }),
    });
    setActiveBridge(client);
    cleanups.push(() => { setActiveBridge(null); client.dispose(); });
    const opened = vi.spyOn(portable, "openWorkspaceReader");
    return { owner, client, open, readHistory, opened };
  }

  it.each([localPersonal, localOrganization, personalCloud, cloud])("reads $placement $owner history through the shared reader", async scope => {
    const { opened, readHistory, open } = install(scope);
    const engine = localEngine(({ op }) => op === "messages.windowOlder" ? { messages: [message("old")] } : tail);
    const local = scope.placement === "local";
    const id = local ? scope.chatId : cloudChat;
    const page = await windowMessagesSnapshot(id, 2);
    expect(page).toMatchObject({
      messages: [{ id: "new", text: "saved new" }], source: local ? "local" : "control-plane",
      ...(!local && { complete: true, historyState: { revision: 3 } }),
    });
    expect(await windowOlderMessages(id, 2, "new")).toMatchObject([{ id: "old", text: "saved old" }]);
    expect(opened.mock.calls.map(call => call[1])).toEqual([scope, scope]);
    const requests = local ? engine.mock.calls.map(([input]) => input) : readHistory.mock.calls.slice(1).map(([, op, params]) => ({ op, params }));
    expect(requests).toMatchObject([
      { op: "messages.window", params: { chatId: "chat", limit: 2 } },
      { op: "messages.windowOlder", params: { chatId: "chat", beforeMsgId: "new", limit: 2 } },
    ]);
    expect(local ? readHistory : engine).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("reads Local SQLite in ordinal order and keeps the turn opening when the requested tail extends", async () => {
    const dir = await mkdtemp(join(tmpdir(), "local-history-"));
    setZerosDbPathForTesting(join(dir, "history.db"));
    cleanups.push(() => {
      closeZerosDb();
      setZerosDbPathForTesting(null);
      return rm(dir, { recursive: true, force: true });
    });
    const user = { ...message("question"), payload: JSON.stringify({ id: "question", createdAt: 5, kind: "text", role: "user", text: "hi" }) };
    upsertChatMessagesBulk("chat", [message("previous"), user, message("first"), message("last")]);
    upsertChatMessagesBulk("sibling", [message("foreign")]);
    install(localOrganization);
    const engine = localEngine(({ op, params }) => op === "messages.window"
      ? windowChatMessagesPage(String(params.chatId), Number(params.limit))
      : { messages: windowOlderChatMessages(String(params.chatId), Number(params.limit), String(params.beforeMsgId)) });
    const latest = await windowMessagesSnapshot("chat", 1);
    expect(latest.messages.map(m => m.id)).toEqual(["question", "first", "last"]);
    expect((await windowOlderMessages("chat", 1, latest.messages[0]!.id)).map(m => m.id)).toEqual(["previous"]);
    expect(engine).toHaveBeenCalledTimes(2);
  });

  it("shares a concurrent Local page for the same authority without retaining it", async () => {
    install(localPersonal);
    const engine = localEngine(() => tail);
    const read = () => windowMessagesSnapshot("chat", 1);
    const [a, b] = await Promise.all([read(), read()]);
    expect(a).toEqual(b);
    expect(engine).toHaveBeenCalledOnce();
    await read();
    expect(engine).toHaveBeenCalledTimes(2);
  });

  it("keeps an unscoped desktop page off an unopened Cloud connection", async () => {
    const open = vi.fn(async () => { throw new Error("unexpected worker admission"); });
    const client = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
    cleanups.push(() => client.dispose());
    await expect(bridgeMessageWindowSnapshot(client, cloudChat, 1)).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
  });

  it("does not accept a reply from the previous native engine on an unscoped client", async () => {
    const { client } = install(null, true);
    const transport = client as unknown as { handleIncoming(message: unknown): void };
    const ready = (n: number) => transport.handleIncoming({ type: "ENGINE_READY", instanceId: uuid(n) });
    ready(5);
    const engine = localEngine(() => { ready(6); return tail; });
    await expect(windowMessagesSnapshot("chat", 2)).rejects.toThrow();
    expect(engine).toHaveBeenCalledOnce();
  });

  it("refuses an absent or mismatched authority before any dispatch", async () => {
    const { owner, open, readHistory } = install(null);
    const engine = localEngine(() => tail);
    await expect(windowMessagesSnapshot("chat", 1)).rejects.toThrow();
    owner.scope = cloud;
    await expect(windowMessagesSnapshot("chat", 1)).rejects.toThrow();
    await expect(windowMessagesSnapshot(cloudScopedId(target, "foreign"), 1)).rejects.toThrow();
    await expect(windowMessagesSnapshot(cloudScopedId({ ...target, workspaceId: uuid(44) }, "chat"), 1)).rejects.toThrow();
    await expect(windowMessagesSnapshot("remote:bad", 1)).rejects.toThrow();
    owner.scope = localPersonal;
    await expect(windowOlderMessages(cloudChat, 1, "new")).rejects.toThrow();
    expect([engine, readHistory, open].map(fn => fn.mock.calls.length)).toEqual([0, 0, 0]);
  });

  it.each(["membership", "abort", "account", "detach", "legacy detach"])("retires held Local reads on %s and permits a fresh read", async change => {
    const { owner, client } = install(localPersonal, change === "legacy detach");
    let release!: () => void;
    const engine = localEngine(({ op }) => new Promise(resolve => {
      release = () => resolve({ type: "WORKSPACE_RESPONSE", op, result: tail });
    }));
    const pending = windowMessagesSnapshot("chat", 1);
    await vi.waitFor(() => expect(engine).toHaveBeenCalledTimes(1));
    if (change === "membership") owner.scope = localOrganization;
    else if (change === "abort") owner.life.abort();
    else if (change === "account") client.clearCloudConnections();
    else { setActiveBridge(null); setActiveBridge(client); }
    release();
    await expect(pending).rejects.toThrow();
    owner.life = new AbortController();
    engine.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", op: "messages.window", result: tail } as never);
    expect(await windowMessagesSnapshot("chat", 1)).toMatchObject({ messages: [{ id: "new" }] });
    expect(engine).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])("stops before fetching the mirror page after detach (legacy %s)", async legacy => {
    const { readHistory, open } = install(cloud, legacy);
    let release!: () => void;
    readHistory.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ chats: [] });
    }));
    const pending = windowMessagesSnapshot(cloudChat, 2);
    const rejected = expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(readHistory).toHaveBeenCalledOnce());
    setActiveBridge(null);
    release();
    await rejected;
    await new Promise(resolve => setImmediate(resolve));
    expect(readHistory).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
  });

  it("drops a held mirror response when access changes and recovers with a fresh authority", async () => {
    const { owner, readHistory, open } = install(cloud);
    let release!: () => void;
    readHistory.mockResolvedValueOnce({ chats: [] }).mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve(tail);
    }));
    const pending = windowMessagesSnapshot(cloudChat, 1);
    await vi.waitFor(() => expect(readHistory).toHaveBeenCalledTimes(2));
    owner.scope = null;
    owner.life.abort();
    await expect(pending).rejects.toThrow();
    release();
    await expect(windowMessagesSnapshot(cloudChat, 1)).rejects.toThrow();
    owner.scope = { ...cloud, accessRevision: "again" };
    owner.life = new AbortController();
    expect(await windowMessagesSnapshot(cloudChat, 1)).toMatchObject({ source: "control-plane" });
    expect(readHistory).toHaveBeenCalledTimes(3);
    expect(open).not.toHaveBeenCalled();
  });

  it("checks a timestamp page against the access revision it started under", async () => {
    const live = { ...localPersonal };
    const { client } = install(live);
    localEngine(() => { live.accessRevision = "changed"; return tail; });
    await expect(bridgeMessageWindowSnapshot(client, "chat", 1, 100)).rejects.toThrow();
  });

  it("shares a mirror page only within its current access revision", async () => {
    const { readHistory, owner, open } = install(cloud);
    const read = () => windowMessagesSnapshot(cloudChat, 2);
    const [first, joined] = await Promise.all([read(), read()]);
    expect(joined).toEqual(first);
    expect(readHistory.mock.calls.map(call => call[1])).toEqual(["chats.list", "messages.window"]);
    owner.life.abort();
    owner.life = new AbortController();
    owner.scope = { ...cloud, accessRevision: "two" };
    readHistory.mockResolvedValueOnce({ messages: [message("updated")] });
    expect(await read()).toMatchObject({ messages: [{ id: "updated" }] });
    expect(readHistory).toHaveBeenCalledTimes(3);
    expect(open).not.toHaveBeenCalled();
  });

  it("keeps timestamp and extended native cursors on one exact native read each", async () => {
    const { client, opened } = install(localPersonal);
    const engine = localEngine(() => tail);
    const cursor = "x".repeat(257);
    await bridgeMessageWindowSnapshot(client, "chat", 2, 100, 4321);
    await bridgeMessageWindowOlder(client, "chat", 2, cursor);
    expect(engine.mock.calls.map(([input]) => input)).toMatchObject([
      { op: "messages.window", params: { chatId: "chat", limit: 2, before: 100 } },
      { op: "messages.windowOlder", params: { chatId: "chat", limit: 2, beforeMsgId: cursor } },
    ]);
    expect(opened).not.toHaveBeenCalled();
  });

  it("uses a single native read for older clients without a scope", async () => {
    const { opened, open } = install(null, true);
    const engine = localEngine(() => ({ ...tail, legacy: true }));
    expect(await windowMessagesSnapshot("chat", 1)).toMatchObject({ source: "local", messages: [{ id: "new" }] });
    expect(engine).toHaveBeenCalledOnce();
    expect(opened).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("does not repeat an unrepresentable reply through the native lane", async () => {
    const { readHistory, open } = install(localPersonal);
    const engine = localEngine(() => ({ messages: [message("same"), message("same")] }));
    await expect(windowMessagesSnapshot("chat", 2)).rejects.toThrow();
    expect([engine, readHistory, open].map(fn => fn.mock.calls.length)).toEqual([1, 0, 0]);
  });
});
