import { afterEach, expect, it, vi } from "vitest";
import { safeParseClientBridgeMessage } from "@zeros/protocol/schemas";
import { LocalRuntimeClocks } from "../agents/local-runtime-idle";
import { providerBindingForResume } from "@zeros/protocol/identities";
import * as orchestration from "../db/local-orchestration";
import { ZerosEngine } from "../zeros-engine";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it.each(["codex", "cursor"] as const)("dispatches a paused Local queue for %s and resets only that chat on clearance", async provider => {
  vi.useFakeTimers();
  vi.spyOn(orchestration, "pendingLocalNotifications").mockReturnValue([]);
  const clocks = new LocalRuntimeClocks();
  const localQueues = new Map<string, Map<string, boolean>>();
  const engine = Object.assign(Object.create(ZerosEngine.prototype), {
    clientAccount: new Map(), localRuntimeClocks: clocks, localQueues,
    router: { ownerOf: vi.fn(() => "window"), sessionsOwnedBy: () => [], unregister: vi.fn() },
    conversationBindTokens: new Map(), recentlyLocalOwned: new Map(), workspace: { retireDesignCatalog: vi.fn() },
    questionOwner: new Map(), permissionOwner: new Map(), clientAccountNames: new Map(), clientTokenExp: new Map(),
    sessionChat: new Map([["execution", "chat"], ["other", "sibling"]]),
    conversationExecution: new Map([["chat", "execution"], ["sibling", "other"]]),
    sessionLoadResponses: new Map([["execution", { providerBinding: providerBindingForResume(provider, "native") }]]),
    activePrompts: new Set(), promptSessions: new Set(), activePromptContexts: new Map(),
    pendingPermissionRequests: new Map(), pendingQuestionRequests: new Map(), conversationCloseFlights: new Map(),
    sessionAgent: new Map([["execution", provider]]),
  });
  const dispatch = (pending: boolean, kind = "local", client = "window") => engine.dispatchMessage(safeParseClientBridgeMessage({
    id: "event", type: "LOCAL_CHAT_QUEUE_STATE", source: "browser", timestamp: Date.now(), chatId: "chat", pending,
  }), { kind, id: client });
  const eligible = () => engine.localRuntimeIdle("execution", "native");
  const retire = vi.fn();
  await dispatch(false, "cloud");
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
  engine.router.ownerOf.mockReturnValueOnce("remote");
  expect(eligible()).toBe(false);
  await dispatch(true, "local", "second");
  expect(eligible()).toBe(false);
  engine.handleDisconnect({ id: "second", kind: "local" });
  expect(eligible()).toBe(false); // The first window's old empty snapshot is stale.
  await dispatch(false, "local", "reconnected");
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
