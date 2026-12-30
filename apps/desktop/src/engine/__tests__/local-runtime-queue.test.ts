import { afterEach, expect, it, vi } from "vitest";
import { safeParseClientBridgeMessage } from "@zeros/protocol/schemas";
import { LocalRuntimeClocks } from "../agents/local-runtime-idle";
import { providerBindingForResume } from "@zeros/protocol/identities";
import * as orchestration from "../db/local-orchestration";
import { MessageRouter } from "../transport/router";
import { ZerosEngine } from "../zeros-engine";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function queueFixture(provider: "codex" | "cursor") {
  vi.useFakeTimers();
  vi.spyOn(orchestration, "pendingLocalNotifications").mockReturnValue([]);
  const clocks = new LocalRuntimeClocks();
  const localQueues = new Map<string, Map<string, boolean>>();
  const router = new MessageRouter();
  for (const id of ["window", "second", "reconnected", "remote"])
    router.register({ id, kind: id === "remote" ? "cloud" : "local", send: vi.fn(), close: vi.fn() });
  router.setOwner("execution", "window");
  const engine = Object.assign(Object.create(ZerosEngine.prototype), {
    clientAccount: new Map(), localRuntimeClocks: clocks, localQueues,
    router, commands: { detach: vi.fn() }, conversationBindSerial: 0, conversationBindAborts: new Map(), sessionUpdateBatcher: { flush: vi.fn() },
    conversationBindTokens: new Map(), recentlyLocalOwned: new Map(), workspace: { retireDesignCatalog: vi.fn(), isBeingRemoved: () => false },
    questionOwner: new Map(), permissionOwner: new Map(), clientAccountNames: new Map(), clientTokenExp: new Map(),
    sessionChat: new Map([["execution", "chat"], ["other", "sibling"]]),
    conversationExecution: new Map([["chat", "execution"], ["sibling", "other"]]),
    sessionLoadResponses: new Map([["execution", { providerBinding: providerBindingForResume(provider, "native") }]]),
    activePrompts: new Set(), promptSessions: new Set(), activePromptContexts: new Map(),
    pendingPermissionRequests: new Map(), pendingQuestionRequests: new Map(), conversationCloseFlights: new Map(),
    sessionAgent: new Map([["execution", provider]]),
  });
  const dispatch = (pending: boolean, client = "window", chatId = "chat") => engine.dispatchMessage(safeParseClientBridgeMessage({
    id: "event", type: "LOCAL_CHAT_QUEUE_STATE", source: "browser", timestamp: Date.now(), chatId, pending,
  }), router.getClient(client)!);
  const adopt = async (client: string) => {
    await engine.handleAgentMessage(safeParseClientBridgeMessage({
      id: "adopt", type: "AGENT_LOAD_SESSION", source: "browser", timestamp: Date.now(),
      agentId: provider, chatId: "chat", adoptOnly: true,
    }), router.getClient(client)!);
    expect(router.ownerOf("execution")).toBe(client);
  };
  const eligible = () => engine.localRuntimeIdle("execution", "native");
  const retire = vi.fn();
  return { engine, clocks, router, localQueues, dispatch, adopt, eligible, retire };
}

it.each(["codex", "cursor"] as const)("dispatches a paused Local queue for %s and resets only that chat on clearance", async provider => {
  const { engine, clocks, router, localQueues, dispatch, eligible, retire } = queueFixture(provider);
  await dispatch(false, "remote");
  expect(localQueues.size).toBe(0);
  expect(eligible()).toBe(false); // Previous renderer never advertises a queue.
  await dispatch(true);
  expect(localQueues.get("window")?.get("chat")).toBe(true);
  clocks.arm("execution", eligible, async () => true, () => retire("chat"));
  clocks.arm("other", () => true, async () => true, () => retire("sibling"));
  await vi.advanceTimersByTimeAsync(1_800_000);
  expect(retire.mock.calls).toEqual([["sibling"]]);
  await vi.advanceTimersByTimeAsync(30_000);
  await dispatch(false);
  expect(eligible()).toBe(true);
  router.setOwner("execution", "remote");
  expect(eligible()).toBe(false);
  router.setOwner("execution", "window");
  await dispatch(true, "second");
  expect(eligible()).toBe(false);
  engine.handleDisconnect(router.getClient("second"));
  expect(eligible()).toBe(false); // The first window's old empty snapshot is stale.
  await dispatch(false);
  expect(eligible()).toBe(true);
  expect(engine.localRuntimeIdle("execution", "different")).toBe(false);
  engine.pendingQuestionRequests.set("async", { request: { sessionId: "execution", blocking: false } });
  expect(eligible()).toBe(false);
  engine.pendingQuestionRequests.clear();
  await vi.advanceTimersByTimeAsync(1_799_999);
  expect(retire).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(retire).toHaveBeenLastCalledWith("chat");
});

it.each(["codex", "cursor"] as const)("requires the current Local owner's own queue for this %s chat", async provider => {
  const { engine, clocks, router, dispatch, adopt, eligible, retire } = queueFixture(provider);
  await dispatch(false);
  await dispatch(false, "second");
  expect(eligible()).toBe(true);
  clocks.arm("execution", eligible, async () => true, retire);
  await vi.advanceTimersByTimeAsync(1_799_999);
  engine.handleDisconnect(router.getClient("window"));
  expect.soft(eligible()).toBe(false);
  await dispatch(false, "second");
  expect.soft(eligible()).toBe(false);
  await adopt("reconnected");
  await dispatch(false, "reconnected", "sibling");
  expect.soft(eligible()).toBe(false);
  await vi.advanceTimersByTimeAsync(1_800_000);
  expect(retire).not.toHaveBeenCalled();
  await dispatch(true, "reconnected");
  await dispatch(false, "second");
  expect(eligible()).toBe(false);
  await vi.advanceTimersByTimeAsync(30_000);
  await dispatch(false, "reconnected");
  await vi.advanceTimersByTimeAsync(1_799_999);
  expect(retire).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(retire).toHaveBeenCalledOnce();
});

it.each(["codex", "cursor"] as const)("starts a full %s interval when a window replays before adoption", async provider => {
  const { engine, clocks, router, dispatch, adopt, eligible, retire } = queueFixture(provider);
  await dispatch(false);
  await dispatch(false, "second");
  engine.handleDisconnect(router.getClient("window"));
  await adopt("second");
  expect.soft(eligible()).toBe(false);
  await dispatch(false, "second");
  await dispatch(false, "reconnected");
  clocks.arm("execution", eligible, async () => true, retire);
  await vi.advanceTimersByTimeAsync(1_799_999);
  await adopt("reconnected");
  await vi.advanceTimersByTimeAsync(1_799_999);
  expect(retire).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(retire).toHaveBeenCalledOnce();
});

it("admits old and current greetings and rejects versions outside 2–23 before binding", async () => {
  const engine = Object.assign(Object.create(ZerosEngine.prototype), { clientAccount: new Map(), verifyAccountBinding: vi.fn() });
  for (const protocolVersion of [1, 2, 21, 22, 23, 24]) {
    const client = { kind: "local", id: "client", send: vi.fn(), close: vi.fn() };
    const frame = safeParseClientBridgeMessage({ id: "hello", source: "browser", timestamp: 1,
      type: "CONNECTED", capabilities: [], protocolVersion });
    await engine.dispatchMessage(frame, client);
    if (protocolVersion === 1 || protocolVersion === 24) {
      expect(client.send).toHaveBeenCalledWith(expect.objectContaining({ type: "CONNECTION_REJECTED",
        reason: protocolVersion === 1 ? "protocol-too-old" : "protocol-too-new", engineProtocolVersion: 23, minProtocolVersion: 2 }));
      expect(client.close).toHaveBeenCalledWith(1002, "protocol version mismatch");
      expect(engine.verifyAccountBinding).not.toHaveBeenCalled();
    } else {
      expect(engine.verifyAccountBinding).toHaveBeenCalledWith(frame, client);
      expect(client.close).not.toHaveBeenCalled();
    }
    engine.verifyAccountBinding.mockClear();
  }
});
