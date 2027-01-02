// The provider's bridge listener effect, extracted from sessions-provider.tsx
// and run against the real sessions store. Animation frames are explicit: a
// minimized, hidden or occluded window never runs them, which is exactly when
// background agents keep streaming and asking for permissions.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isQuietProviderUpdate } from "@zeros/protocol/provider-notice-policy";
import { LocalToolResults } from "../local-tool-results";
import { HARNESS_SWITCH_TOOL_KIND } from "../harness-switch";
import { BLANK, canBatchLocalTranscriptUpdate, useSessionsStore } from "../sessions-store";
import { createRunningChatAdoption } from "../adopt-running-chats";
import { permissionPolicyOption } from "../policies";
import {
  agentUpdateFlushMode,
  markPrebindDirty,
  takePrebindDirty,
} from "../session-reload-lifecycle";
import {
  AGENT_UPDATE_BACKLOG_LIMIT,
  AGENT_UPDATE_FLUSH_DEADLINE_MS,
  createAgentUpdateFlushScheduler,
} from "../agent-update-flush-scheduler";
import { cloudReplyOwnership } from "../../../platform/bridge/cloud-runtime-wire";
import { cloudScopedId, cloudWorkspaceKey, isCloudWorkspace, parseCloudScopedId } from "../../../platform/bridge/cloud-workspace-key";
import { executionIdentities, isRemoteSession, slotIdentities } from "../remote-session";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import { claudeSessionWritesLostToast } from "../claude-session-writes-lost";
import { CHAT_NOTES } from "./helpers/chat-notes";

const ast = ts.createSourceFile(
  "sessions-provider.tsx",
  readFileSync(new URL("../sessions-provider.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
let effect = "";
(function collect(node: ts.Node) {
  if (ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect" &&
      node.arguments[0]?.getText(ast).includes('bridge.on("AGENT_SESSION_UPDATE"')) {
    effect = node.arguments[0].getText(ast);
  }
  ts.forEachChild(node, collect);
})(ast);
if (!effect) throw new Error("Production bridge listener effect was not found");
const code = ts.transpileModule(`globalThis.listen = ${effect};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const target = {
  organizationId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
};
const placements = [
  { owner: "Personal Local", cwd: "/personal/project", chat: "personal-chat", route: "personal-execution" },
  { owner: "organization-local", cwd: "/organization/project", chat: "organization-chat", route: "organization-execution" },
  { owner: "cloud", cwd: cloudWorkspaceKey(target), chat: cloudScopedId(target, "chat"), route: cloudScopedId(target, "conversation:chat") },
];
type Placement = (typeof placements)[number];
type Handler = (message: Record<string, unknown>) => void;

function harness() {
  const visibilityListeners = new Set<() => void>();
  const document = {
    visibilityState: "visible",
    addEventListener: (_type: string, listener: () => void) => visibilityListeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => visibilityListeners.delete(listener),
  };
  const flushLocalNotificationsRef = { current: (_chatId?: string) => {} };
  const handlers = new Map<string, Set<Handler>>();
  const emit = (type: string, message: object) => {
    for (const handler of [...(handlers.get(type) ?? [])]) handler({ type, ...message });
  };
  let onSend: ((message: Record<string, unknown>) => void) | undefined;
  const send = vi.fn((message: Record<string, unknown>) => { onSend?.(message); return true; });
  const readLocalTool = vi.fn();
  const bridge = {
    readLocalTool,
    on(type: string, handler: Handler) {
      const set = handlers.get(type) ?? new Set<Handler>();
      set.add(handler);
      handlers.set(type, set);
      return () => set.delete(handler);
    },
    send,
  };
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 1;
  const requestAnimationFrame = (callback: FrameRequestCallback) => {
    const handle = nextFrame++;
    frames.set(handle, callback);
    return handle;
  };
  const cancelAnimationFrame = (handle: number) => {
    frames.delete(handle);
  };
  vi.stubGlobal("requestAnimationFrame", requestAnimationFrame);
  vi.stubGlobal("cancelAnimationFrame", cancelAnimationFrame);
  const release = vi.fn();
  const activity = new Map<string, () => void>();
  const producedOutput = new Map<string, true>();
  const toast = { info: vi.fn(), error: vi.fn() };
  const trackAgentPermissionDecided = vi.fn();
  const context: Record<string, unknown> = {
    cloudPrompts: { observe: vi.fn() },
    LocalToolResults, getStore: useSessionsStore.getState, subscribeChatsInView: () => () => {}, chatInView: () => true,
    bridge, document, flushLocalNotificationsRef, isCloudWorkspace, isRemoteSession, executionIdentities, slotIdentities, useSessionsStore, canBatchLocalTranscriptUpdate, permissionPolicyOption, cloudReplyOwnership, agentUpdateFlushMode, isQuietProviderUpdate, HARNESS_SWITCH_TOOL_KIND,
    takePrebindDirty, markPrebindDirty, createAgentUpdateFlushScheduler, AGENT_UPDATE_BACKLOG_LIMIT,
    markPrebindGoalSnapshot: vi.fn(), trackAgentPermissionDecided, trackAgentPromptFinished: vi.fn(),
    trackAgentFirstResponse: vi.fn(), finishCloudFirstText: vi.fn(), peekAgentPromptId: () => undefined,
    notifyAgentCapabilityNotice: vi.fn(), useWorkspaceStore: { getState: () => ({ chats: [] }), subscribe: () => () => {} }, createRunningChatAdoption,
    startTransition: (callback: () => void) => callback(),
    promptActivityRef: { current: activity }, pauseFailedQueueRef: { current: vi.fn() }, releaseQueueRef: { current: release },
    sendingChatsRef: { current: new Set() }, prebindDirtySessionsRef: { current: new Map() },
    reconcileChatMessagesRef: { current: vi.fn() }, setModelRef: { current: vi.fn() },
    updateConfigRef: { current: vi.fn() }, warnedLongWakeupsRef: { current: new Set() },
    ensureInFlightRef: { current: new Map() }, prebindBackgroundTasksRef: { current: { remember: vi.fn() } },
    prebindGoalSnapshotsRef: { current: new Map() }, turnProducedOutputRef: { current: producedOutput },
    questionChatRef: { current: new Map() }, answerAcksRef: { current: new Map() },
    retriedAnswersRef: { current: new Set() }, getClaudeIdleTimeoutMinutes: () => 60,
    isClaudeWakeupBeyondIdleTimeout: () => false, toast, ...CHAT_NOTES, openClaudeModelsSettings: vi.fn(),
    claudeSessionWritesLostToast, writesLostToastsRef: { current: new Set() }, parseCloudScopedId,
    providerQuotaCache: { setData: vi.fn() }, backgroundBlocksPrompt: () => false, cloudSessionMetadata: () => null,
    requestAnimationFrame, cancelAnimationFrame, queueMicrotask,
    setTimeout: (callback: () => void, delay?: number) => setTimeout(callback, delay),
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
  };
  vm.runInNewContext(code, context);
  const stop = (context.listen as () => () => void)();
  let notifications = 0;
  const unsubscribe = useSessionsStore.subscribe(() => { notifications += 1; });
  return {
    emit, send, release, activity, producedOutput, readLocalTool,
    frame() {
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(0);
    },
    pendingFrames: () => frames.size,
    notifications: () => notifications,
    stopLocal: (chatId: string) => flushLocalNotificationsRef.current(chatId),
    visibility(value: string) { document.visibilityState = value; for (const listener of visibilityListeners) listener(); },
    onSend(callback: (message: Record<string, unknown>) => void) { onSend = callback; },
    toast, trackAgentPermissionDecided,
    stop() { stop(); unsubscribe(); },
  };
}

const slot = (chatId: string) => useSessionsStore.getState().sessions[chatId]!;
const text = (chatId: string) =>
  slot(chatId).messages.filter((message) => message.kind === "text" && message.role === "agent")
    .map((message) => (message.kind === "text" ? message.text : "")).join("|");

function open(placement: Placement, agentId = "claude") {
  useSessionsStore.getState().setSession(placement.chat, {
    ...BLANK, agentId, cwd: placement.cwd, sessionId: placement.route, status: "streaming",
  });
}
function chunk(placement: Placement, value: string, options: { stamped?: boolean; messageId?: string } = {}) {
  return {
    agentId: "claude",
    ...(options.stamped ? { chatId: placement.chat } : {}),
    notification: {
      sessionId: placement.route,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value }, messageId: options.messageId ?? "answer" },
    },
  };
}
function terminal(placement: Placement, turnId = "turn-1") {
  return {
    agentId: "claude",
    notification: { sessionId: placement.route, update: { sessionUpdate: "turn_state", turnId, state: "completed", stopReason: "end_turn" } },
  };
}
const options = [
  { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
  { optionId: "allow-once", name: "Allow", kind: "allow_once" },
  { optionId: "reject-once", name: "Reject", kind: "reject_once" },
];
function permission(placement: Placement, permissionId: string, kind = "execute") {
  return {
    agentId: "claude",
    permissionId,
    request: {
      sessionId: placement.route,
      toolCall: { toolCallId: `tool-${permissionId}`, title: kind === "execute" ? "Bash" : "Edit", kind, status: "pending" },
      options,
    },
  };
}
function allowShell(placement: Placement) {
  useSessionsStore.setState((state) => ({
    chatPolicies: {
      ...state.chatPolicies,
      [placement.chat]: [{ id: "allow-shell", chatId: placement.chat, toolKind: "execute", decision: "allow", createdAt: 1 }],
    },
  }));
}
function question(placement: Placement, questionId: string) {
  return {
    agentId: "claude",
    questionId,
    request: {
      sessionId: placement.route, questionId, nativeRequestId: `native-${questionId}`, source: "native_rpc", blocking: true,
      questions: [{ id: "q1", header: "Pick", question: "Which?", options: [{ id: "a", label: "A" }], multiSelect: false }],
    },
  };
}

let active: ReturnType<typeof harness> | null = null;
function start() {
  active = harness();
  return active;
}

beforeEach(() => {
  vi.useFakeTimers();
  useSessionsStore.getState().clearAll();
  useSessionsStore.setState({ chatPolicies: {} });
});
afterEach(() => {
  active?.stop();
  active = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("agent notifications while animation frames are suspended", () => {
  const remote = { owner: "remote", cwd: "remote://44444444-4444-4444-8444-444444444444/55555555-5555-4555-8555-555555555555",
      chat: "remote-chat", route: "remote-execution" };
  it.each([...placements, remote])("$owner only fetches Local results and keeps the next reply in order", async placement => {
    open(placement, "codex");
    useSessionsStore.getState().patchSession(placement.chat, { transcriptState: "resident" });
    const h = start();
    const event = (update: object) => ({
      agentId: "codex", chatId: placement.chat, notification: { sessionId: placement.route, update: { toolCallId: "a", ...update } },
    });
    h.readLocalTool.mockResolvedValue({ id: "tool-a", kind: "tool", toolCallId: "a", title: "Inspect",
      status: "completed", rawOutput: "full", createdAt: 1, updatedAt: 2 });
    h.emit("AGENT_SESSION_UPDATE", event({ sessionUpdate: "tool_call", title: "Inspect", status: "in_progress" }));
    h.emit("AGENT_SESSION_UPDATE", { ...event({ sessionUpdate: "tool_call_update", status: "completed", rawOutput: "fallback" }),
      localToolResult: "tool-a" });
    h.emit("AGENT_SESSION_UPDATE", chunk(placement, "later"));
    h.frame();
    await Promise.resolve();
    const local = placement.owner !== "cloud" && placement.owner !== "remote";
    expect(h.readLocalTool).toHaveBeenCalledTimes(local ? 1 : 0);
    expect(slot(placement.chat).messages).toMatchObject([
      { id: "tool-a", status: "completed", rawOutput: local ? "full" : "fallback" },
      { kind: "text", text: "later" },
    ]);
  });

  it.each(placements)("$owner answers a chat-policy permission at once", (placement) => {
    open(placement);
    allowShell(placement);
    const h = start();
    const request = permission(placement, "permission-1");
    h.emit("AGENT_PERMISSION_REQUEST", request);
    expect(h.send).toHaveBeenCalledExactlyOnceWith({
      type: "AGENT_PERMISSION_RESPONSE",
      ...cloudReplyOwnership(placement.cwd, placement.chat, request.request),
      permissionId: "permission-1",
      response: { outcome: { outcome: "selected", optionId: "allow-always" } },
    });
    expect(slot(placement.chat).pendingPermission).toBeNull();
  });

  it("keeps a Local card if its policy answer could not be handed to the engine", () => {
    const [placement] = placements;
    open(placement);
    allowShell(placement);
    const h = start();
    h.send.mockReturnValueOnce(false);
    h.emit("AGENT_PERMISSION_REQUEST", permission(placement, "permission-1"));
    expect(slot(placement.chat).pendingPermission?.permissionId).toBe("permission-1");
    expect(h.trackAgentPermissionDecided).not.toHaveBeenCalled();
  });

  it("never answers a chat-policy permission for a remote session", () => {
    open(remote);
    allowShell(remote);
    const h = start();
    h.emit("AGENT_PERMISSION_REQUEST", permission(remote, "permission-1"));
    expect(h.send).not.toHaveBeenCalled();
    expect(slot(remote.chat).pendingPermission).toBeNull();
  });

  const REMOTE_EXECUTION = remoteScopedId({
    hostId: "44444444-4444-4444-8444-444444444444", workspaceId: "55555555-5555-4555-8555-555555555555",
  }, "execution-1");

  it.each(placements.filter((placement) => placement.owner !== "cloud"))(
    "never auto-answers a remote execution behind a $owner-looking slot",
    (placement) => {
      open(placement);
      allowShell(placement);
      const h = start();
      const request = permission(placement, "permission-1");
      h.emit("AGENT_PERMISSION_REQUEST", { ...request, request: { ...request.request, executionId: REMOTE_EXECUTION } });
      h.emit("AGENT_PERMISSION_REQUEST", { ...permission(placement, "permission-2"),
        request: { ...permission(placement, "permission-2").request, executionId: REMOTE_EXECUTION, autoResolution: "allow" } });
      h.emit("AGENT_PERMISSION_SETTLED", { permissionId: "permission-1", sessionId: REMOTE_EXECUTION });
      expect(h.send).not.toHaveBeenCalled();
      expect(h.trackAgentPermissionDecided).not.toHaveBeenCalled();
      expect(h.activity.size).toBe(0);
      expect(slot(placement.chat).pendingPermission).toBeNull();
    },
  );

  it("never auto-answers when the Local-looking slot itself runs a remote execution", () => {
    const [local] = placements;
    open(local);
    useSessionsStore.getState().setSession(local.chat, { ...slot(local.chat), executionId: REMOTE_EXECUTION });
    allowShell(local);
    const h = start();
    expect(useSessionsStore.getState().executionToChatId[REMOTE_EXECUTION]).toBe(local.chat);
    h.emit("AGENT_PERMISSION_REQUEST", permission({ ...local, route: REMOTE_EXECUTION }, "permission-1"));
    expect(h.send).not.toHaveBeenCalled();
    expect(h.trackAgentPermissionDecided).not.toHaveBeenCalled();
    expect(slot(local.chat).pendingPermission).toBeNull();
  });

  it.each(placements)("$owner raises one error toast when Claude couldn't save its session", (placement) => {
    open(placement);
    const h = start();
    const lost = { agentId: "claude", notification: { sessionId: placement.route, update: {
      sessionUpdate: "error_notice", noticeId: "lost", severity: "warning", recoverable: true, display: "quiet",
      code: "claude-session-writes-lost", message: "Claude session_writes_lost: ENOSPC lost transcript" } } };
    h.emit("AGENT_SESSION_UPDATE", lost);
    h.emit("AGENT_SESSION_UPDATE", lost);
    expect(h.toast.error).toHaveBeenCalledExactlyOnceWith("Claude couldn't save its session", { description:
      placement.owner === "cloud" ? expect.stringContaining("workspace disk") : expect.stringContaining("Your disk") });
  });

  it.each(placements)("$owner shows and settles a permission card without a frame", (placement) => {
    open(placement);
    const h = start();
    h.emit("AGENT_PERMISSION_REQUEST", permission(placement, "permission-1", "edit"));
    expect(slot(placement.chat).pendingPermission?.permissionId).toBe("permission-1");
    if (placement.owner !== "cloud") expect(h.producedOutput.get(placement.chat)).toBe(true);
    expect(h.send).not.toHaveBeenCalled();
    h.emit("AGENT_PERMISSION_SETTLED", { permissionId: "permission-1", sessionId: placement.route });
    expect(slot(placement.chat).pendingPermission).toBeNull();
  });

  it.each(placements)("$owner applies questions, settles and agent exits without a frame", (placement) => {
    open(placement);
    const h = start();
    h.emit("AGENT_QUESTION_REQUEST", question(placement, "question-1"));
    expect(slot(placement.chat).pendingQuestions.map((entry) => entry.questionId)).toEqual(["question-1"]);
    h.emit("AGENT_QUESTION_SETTLED", { questionId: "question-1", outcome: { outcome: "dismissed" } });
    expect(slot(placement.chat).pendingQuestions).toEqual([]);
    h.emit("AGENT_QUESTION_REQUEST", question(placement, "question-2"));
    h.emit("AGENT_AGENT_EXITED", { agentId: "claude", sessionId: placement.route, code: 1, signal: null });
    expect(slot(placement.chat).pendingQuestions).toEqual([]);
  });

  it.each(placements)("$owner drains streamed content by the deadline", (placement) => {
    open(placement);
    const h = start();
    h.emit("AGENT_SESSION_UPDATE", chunk(placement, "Hello"));
    h.emit("AGENT_SESSION_UPDATE", chunk(placement, " world"));
    // Ordinary content still waits for a frame-aligned pass.
    expect(text(placement.chat)).toBe("");
    vi.advanceTimersByTime(AGENT_UPDATE_FLUSH_DEADLINE_MS);
    expect(text(placement.chat)).toBe("Hello world");
    expect(h.pendingFrames()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never parks more than the backlog bound of cumulative tool output", () => {
    const [placement] = placements;
    open(placement, "codex");
    const h = start();
    h.emit("AGENT_SESSION_UPDATE", {
      agentId: "codex",
      notification: { sessionId: placement.route, update: { sessionUpdate: "tool_call", toolCallId: "command", title: "pnpm test", kind: "execute", status: "in_progress" } },
    });
    // Codex streams the whole log so far with every delta.
    const deltas = AGENT_UPDATE_BACKLOG_LIMIT * 3;
    let maximumParked = 0;
    for (let index = 1; index <= deltas; index += 1) {
      h.emit("AGENT_SESSION_UPDATE", {
        agentId: "codex",
        notification: { sessionId: placement.route, update: { sessionUpdate: "tool_call_update", toolCallId: "command", status: "in_progress", rawOutput: "x".repeat(index) } },
      });
      const tool = slot(placement.chat).messages.find((message) => message.kind === "tool");
      const applied = typeof tool?.rawOutput === "string" ? tool.rawOutput.length : 0;
      maximumParked = Math.max(maximumParked, index - applied);
    }
    expect(maximumParked).toBeLessThanOrEqual(AGENT_UPDATE_BACKLOG_LIMIT);
    vi.advanceTimersByTime(AGENT_UPDATE_FLUSH_DEADLINE_MS);
    const tool = slot(placement.chat).messages.find((message) => message.kind === "tool");
    expect(tool?.rawOutput).toBe("x".repeat(deltas));
  });

  it("applies a re-entrant control event after the running flush, in order", () => {
    const [placement] = placements;
    open(placement);
    allowShell(placement);
    const h = start();
    h.onSend((message) => {
      if (message.permissionId !== "permission-1") return;
      // The engine settles the auto-answered gate, asks for a gate the policy
      // does not cover and streams a chunk, all before this flush returns.
      h.emit("AGENT_PERMISSION_SETTLED", { permissionId: "permission-1", sessionId: placement.route });
      h.emit("AGENT_PERMISSION_REQUEST", permission(placement, "permission-2", "edit"));
      h.emit("AGENT_SESSION_UPDATE", chunk(placement, "after"));
    });
    h.emit("AGENT_SESSION_UPDATE", chunk(placement, "before "));
    h.emit("AGENT_PERMISSION_REQUEST", permission(placement, "permission-1"));
    expect(h.send).toHaveBeenCalledOnce();
    expect(slot(placement.chat).pendingPermissions.map((entry) => entry.permissionId)).toEqual(["permission-2"]);
    expect(text(placement.chat)).toBe("before after");
    // Nothing remains armed once the follow-up drain has applied everything.
    expect(h.pendingFrames()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("routes interleaved Local, organization and cloud content to its exact chat", () => {
    for (const placement of placements) open(placement);
    const h = start();
    const [personal, organization, cloud] = placements;
    h.emit("AGENT_SESSION_UPDATE", chunk(personal, "p1"));
    h.emit("AGENT_SESSION_UPDATE", chunk(cloud, "c1", { stamped: true }));
    h.emit("AGENT_SESSION_UPDATE", chunk(organization, "o1"));
    // A retired execution without an engine chat id has no owner.
    h.emit("AGENT_SESSION_UPDATE", chunk({ ...personal, route: "retired-execution" }, "stale"));
    h.emit("AGENT_SESSION_UPDATE", chunk(personal, "p2"));
    h.emit("AGENT_SESSION_UPDATE", chunk(cloud, "c2", { stamped: true }));
    h.emit("AGENT_SESSION_UPDATE", chunk(organization, "o2"));
    vi.advanceTimersByTime(AGENT_UPDATE_FLUSH_DEADLINE_MS);
    expect(text(personal.chat)).toBe("p1p2");
    expect(text(organization.chat)).toBe("o1o2");
    expect(text(cloud.chat)).toBe("c1c2");
  });
});

describe("agent notifications in a visible window", () => {
  it.each(placements)("$owner delivers the first prose before a frame only for Local", async (placement) => {
    open(placement);
    const h = start();
    h.emit("AGENT_SESSION_UPDATE", chunk(placement, "First token"));
    await Promise.resolve();
    expect(text(placement.chat)).toBe(placement.owner === "cloud" ? "" : "First token");
    h.frame();
    h.emit("AGENT_SESSION_UPDATE", chunk(placement, " batched"));
    await Promise.resolve();
    expect(text(placement.chat)).toBe("First token");
    h.frame();
    expect(text(placement.chat)).toBe("First token batched");
  });

  it("drains only Local content on hide and Stop, preserving a pending cloud frame", async () => {
    const [personal, organization, cloud] = placements;
    for (const placement of placements) open(placement);
    const h = start();
    for (const placement of placements) h.emit("AGENT_SESSION_UPDATE", chunk(placement, "First"));
    h.frame();
    for (const placement of placements) h.emit("AGENT_SESSION_UPDATE", chunk(placement, " next"));
    h.stopLocal(personal.chat);
    expect(text(personal.chat)).toBe("First next");
    expect(text(organization.chat)).toBe("First");
    expect(text(cloud.chat)).toBe("First");
    h.visibility("hidden");
    await Promise.resolve();
    expect(text(organization.chat)).toBe("First next");
    expect(text(cloud.chat)).toBe("First");
    for (const placement of placements) h.emit("AGENT_SESSION_UPDATE", chunk(placement, " hidden"));
    await Promise.resolve();
    expect(text(personal.chat)).toBe("First next hidden");
    expect(text(organization.chat)).toBe("First next hidden");
    expect(text(cloud.chat)).toBe("First");
    h.frame();
    expect(text(cloud.chat)).toBe("First next hidden");
  });

  it("releases the pending frame and deadline when hiding only Local content", async () => {
    const [placement] = placements;
    open(placement);
    const h = start();
    h.emit("AGENT_SESSION_UPDATE", chunk(placement, "First"));
    h.frame();
    h.emit("AGENT_SESSION_UPDATE", chunk(placement, " hidden"));
    h.visibility("hidden");
    await Promise.resolve();
    expect(text(placement.chat)).toBe("First hidden");
    expect(h.pendingFrames()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(placements)("$owner records the store publication budget for a 300-delta frame", (placement) => {
    open(placement);
    const h = start();
    const before = h.notifications();
    for (let index = 0; index < 300; index++) h.emit("AGENT_SESSION_UPDATE", chunk(placement, "x"));
    h.frame();
    expect(text(placement.chat)).toBe("x".repeat(300));
    expect(h.notifications() - before).toBe(placement.owner === "cloud" ? 300 : 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps content in one frame-aligned flush with no extra timer flush", () => {
    const [placement] = placements;
    open(placement);
    const h = start();
    const before = h.notifications();
    for (const value of ["a", "b", "c"]) h.emit("AGENT_SESSION_UPDATE", chunk(placement, value));
    expect(h.notifications()).toBe(before);
    h.frame();
    expect(text(placement.chat)).toBe("abc");
    const afterFrame = h.notifications();
    vi.advanceTimersByTime(AGENT_UPDATE_FLUSH_DEADLINE_MS * 4);
    expect(h.notifications()).toBe(afterFrame);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(placements)("$owner stores quiet provider output without registering visible turn activity", placement => {
    open(placement);
    const h = start();
    const markActivity = vi.fn();
    h.activity.set(placement.chat, markActivity);
    h.emit("AGENT_SESSION_UPDATE", { chatId: placement.chat, agentId: "claude",
      notification: { sessionId: placement.route, update: {
        sessionUpdate: "tool_call", toolCallId: "quiet-diagnostic", status: "completed",
        kind: "other", title: "Routine diagnostic", display: "quiet",
      } } });
    h.frame();
    expect(slot(placement.chat).messages).toContainEqual(expect.objectContaining({
      kind: "tool", toolCallId: "quiet-diagnostic", display: "quiet",
    }));
    expect(markActivity).not.toHaveBeenCalled();
    expect(h.producedOutput.has(placement.chat)).toBe(false);
    h.emit("AGENT_SESSION_UPDATE", chunk(placement, "Visible result"));
    expect(markActivity).toHaveBeenCalledOnce();
    expect(h.producedOutput.get(placement.chat)).toBe(true);
  });

  it.each(placements)("$owner stores Claude's applied-mode row without counting it as the turn's output", placement => {
    open(placement);
    const h = start();
    const markActivity = vi.fn();
    h.activity.set(placement.chat, markActivity);
    h.emit("AGENT_SESSION_UPDATE", { chatId: placement.chat, agentId: "claude",
      notification: { sessionId: placement.route, update: {
        sessionUpdate: "tool_call", toolCallId: "claude-applied-mode-1", status: "completed",
        kind: "harness_switch", title: "Switched to Default",
        rawInput: { provider: "claude", fromModeId: "auto", toModeId: "default" },
      } } });
    h.frame();
    expect(slot(placement.chat).messages).toContainEqual(expect.objectContaining({
      kind: "tool", toolCallId: "claude-applied-mode-1", toolKind: "harness_switch",
    }));
    expect(markActivity).not.toHaveBeenCalled();
    expect(h.producedOutput.has(placement.chat)).toBe(false);
  });

  it("drains a turn boundary synchronously and leaves nothing armed", () => {
    const [placement] = placements;
    open(placement);
    useSessionsStore.getState().applyBridgeUpdate({
      sessionId: placement.route,
      update: { sessionUpdate: "turn_state", turnId: "turn-1", state: "running", startedAt: 1 },
    } as never);
    const h = start();
    h.emit("AGENT_SESSION_UPDATE", chunk(placement, "final answer"));
    h.emit("AGENT_SESSION_UPDATE", terminal(placement));
    expect(text(placement.chat)).toBe("final answer");
    expect(slot(placement.chat).status).toBe("ready");
    expect(h.release).toHaveBeenCalledExactlyOnceWith(placement.chat);
    expect(h.pendingFrames()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("applies buffered content on teardown and leaves no callback behind", () => {
    const [placement] = placements;
    open(placement);
    const h = start();
    h.emit("AGENT_SESSION_UPDATE", chunk(placement, "kept"));
    h.stop();
    active = null;
    expect(text(placement.chat)).toBe("kept");
    expect(h.pendingFrames()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("agent stderr", () => {
  it("leaves the existing stderr schedule unchanged on cloud Stop or window hide", async () => {
    const [, , cloud] = placements;
    open(cloud);
    const h = start();
    h.emit("AGENT_AGENT_STDERR", { agentId: "claude", line: "diagnostic" });
    h.stopLocal(cloud.chat);
    h.visibility("hidden");
    await Promise.resolve();
    expect(slot(cloud.chat).stderrLog).toEqual([]);
    h.frame();
    expect(slot(cloud.chat).stderrLog).toEqual(["diagnostic"]);
  });

  it("applies a burst of stderr lines as one store update with the same retained lines", () => {
    const [personal, organization, cloud] = placements;
    open(personal);
    open(cloud);
    open(organization, "codex");
    useSessionsStore.getState().patchSession(cloud.chat, { transcriptState: "cold" });
    const h = start();
    const lines = Array.from({ length: 250 }, (_, index) => `line ${index}`);
    for (const line of lines) h.emit("AGENT_AGENT_STDERR", { agentId: "claude", line });
    const before = h.notifications();
    h.frame();
    expect(h.notifications() - before).toBe(1);
    expect(slot(personal.chat).stderrLog).toEqual(lines.slice(-200));
    expect(slot(organization.chat).stderrLog).toEqual([]);
    expect(slot(cloud.chat).stderrLog).toEqual([]);
  });
});

const order = (chatId: string) => slot(chatId).messages.map((m) => m.kind === "text" ? `${m.role}:${m.text}` : m.kind);

describe("Local fast-path flush ordering", () => {
  it.each(placements)("$owner keeps a recorded user row before the reply that follows it in the same frame", async (placement) => {
    open(placement);
    useSessionsStore.getState().applyBridgeUpdate({ sessionId: placement.route, chatId: placement.chat,
      update: { sessionUpdate: "agent_message_chunk", messageId: "previous", content: { type: "text", text: "Earlier answer" } } } as never);
    const h = start();
    h.emit("AGENT_SESSION_UPDATE", { agentId: "claude", chatId: placement.chat, notification: { sessionId: placement.route, update: {
      sessionUpdate: "user_message_recorded",
      message: { id: "cli-1", kind: "text", role: "user", text: "Message from another agent", createdAt: 1 },
    } } });
    h.emit("AGENT_SESSION_UPDATE", chunk(placement, "Reply", { messageId: "reply" }));
    await Promise.resolve();
    h.frame();
    expect(order(placement.chat)).toEqual(["agent:Earlier answer", "user:Message from another agent", "agent:Reply"]);
  });

  it.each(placements)("$owner keeps a model-fallback notice before the reply in a hidden window", async (placement) => {
    open(placement);
    const h = start();
    h.visibility("hidden");
    h.emit("AGENT_SESSION_UPDATE", { agentId: "claude", notification: { sessionId: placement.route, update: {
      sessionUpdate: "model_fallback", noticeId: "n1", provider: "claude", fromModel: "a", toModel: "b", scope: "turn", reason: "overloaded",
    } } });
    h.emit("AGENT_SESSION_UPDATE", chunk(placement, "Reply", { messageId: "reply" }));
    await Promise.resolve();
    vi.advanceTimersByTime(AGENT_UPDATE_FLUSH_DEADLINE_MS);
    expect(order(placement.chat).map((entry) => entry.split(":")[0] + (entry.includes("Reply") ? ":reply" : ""))).toEqual(["agent", "agent:reply"]);
    expect(slot(placement.chat).messages[0]?.kind === "text" && (slot(placement.chat).messages[0] as { modelFallback?: unknown }).modelFallback).toBeTruthy();
  });
});

it.each(["cold", "loading", "evicted during read"] as const)(
  "keeps a %s transcript inactive and catches up a stale loading window during the turn", async phase => {
    const local = placements[0];
    open(local, "codex");
    const store = useSessionsStore.getState();
    const h = start();
    const event = (update: object) => ({
      agentId: "codex", chatId: local.chat, notification: { sessionId: local.route, update: { toolCallId: "a", ...update } },
    });
    store.patchSession(local.chat, { transcriptState: "resident" });
    h.emit("AGENT_SESSION_UPDATE", event({ sessionUpdate: "tool_call", title: "Inspect", status: "in_progress" }));
    h.frame();
    const captured = slot(local.chat).messages;
    const completed = { ...captured[0], status: "completed", rawOutput: "full" };
    h.readLocalTool.mockResolvedValue(completed);
    if (phase !== "evicted during read") store.patchSession(local.chat, {
      transcriptState: phase, messages: [], transcriptDirty: false,
    });
    h.emit("AGENT_SESSION_UPDATE", { ...event({ sessionUpdate: "tool_call_update", status: "completed", rawOutput: "fallback" }),
      localToolResult: "tool-a" });
    if (phase === "evicted during read") store.evictTranscript(local.chat);
    h.frame();
    await Promise.resolve();
    expect(slot(local.chat).messages).toEqual([]);
    if (phase === "evicted during read") {
      expect(h.readLocalTool).toHaveBeenCalledOnce();
      expect(slot(local.chat).transcriptState).toBe("cold");
      return;
    }
    expect(h.readLocalTool).not.toHaveBeenCalled();
    expect(slot(local.chat).transcriptDirty).toBe(true);
    if (phase === "loading") {
      store.patchSession(local.chat, { transcriptState: "resident", transcriptDirty: false, messages: captured });
      await Promise.resolve();
      expect(slot(local.chat).status).toBe("streaming");
      expect(slot(local.chat).messages).toEqual([completed]);
      expect(h.readLocalTool).toHaveBeenCalledOnce();
    }
  },
);

it("publishes one compact tool start after both reads fail and completes that row normally", async () => {
  const local = placements[0];
  open(local, "codex");
  useSessionsStore.getState().patchSession(local.chat, { transcriptState: "resident" });
  const h = start();
  const content = [{ type: "content", content: { type: "text", text: "This result is too large." } }];
  h.readLocalTool.mockRejectedValue(new Error("offline"));
  h.emit("AGENT_SESSION_UPDATE", {
    agentId: "codex", chatId: local.chat, localToolResult: "tool-a",
    notification: { sessionId: local.route, update: { sessionUpdate: "tool_call", toolCallId: "a", status: "in_progress", content } },
  });
  await vi.advanceTimersByTimeAsync(0);
  h.frame();
  expect(h.readLocalTool).toHaveBeenCalledTimes(2);
  expect(slot(local.chat).messages).toMatchObject([{ id: "tool-a", status: "in_progress", content }]);
  h.emit("AGENT_SESSION_UPDATE", {
    agentId: "codex", chatId: local.chat, notification: { sessionId: local.route, update: {
      sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed", rawOutput: "finished",
    } },
  });
  h.frame();
  expect(slot(local.chat).messages).toMatchObject([{ id: "tool-a", status: "completed", rawOutput: "finished" }]);
});

function streamingLoad() {
  const local = placements[0];
  open(local, "codex");
  const store = useSessionsStore.getState();
  store.patchSession(local.chat, { transcriptState: "loading" });
  const h = start();
  const emit = (update: object, large = false) => {
    h.emit("AGENT_SESSION_UPDATE", {
      agentId: "codex", chatId: local.chat, ...(large && { localToolResult: "tool-a" }),
      notification: { sessionId: local.route, update: { toolCallId: "a", ...update } },
    });
    h.frame();
  };
  const earlier = { kind: "text", id: "earlier", role: "agent", text: "Earlier", createdAt: 1 } as const;
  const first = { kind: "tool", toolKind: "read", id: "tool-a", toolCallId: "a", title: "Inspect", status: "in_progress", createdAt: 2, updatedAt: 2 } as const;
  const last = { ...first, status: "completed", rawOutput: "full" };
  const finish = (hasStart = false) => store.patchSession(local.chat, {
    transcriptState: "resident", transcriptDirty: false, messages: hasStart ? [earlier, first] : [earlier],
  });
  const begin = () => emit({ sessionUpdate: "tool_call", title: "Inspect", status: "in_progress" });
  const settle = (large: boolean) => emit({ sessionUpdate: "tool_call_update", status: "completed", rawOutput: large ? "fallback" : "full" }, large);
  return { h, local, store, emit, earlier, first, last, finish, begin, settle, rows: () => slot(local.chat).messages };
}

for (const large of [true, false]) {
  it.each([true, false])(`recovers a ${large ? "large" : "small"} tool before later live text when the snapshot included its start: %s`, async hasStart => {
    const { h, local, last, begin, settle, finish, earlier, rows } = streamingLoad();
    if (!hasStart) begin();
    settle(large);
    expect(slot(local.chat).transcriptDirty).toBe(true);
    expect(h.readLocalTool).not.toHaveBeenCalled();
    h.readLocalTool.mockResolvedValue(last);
    finish(hasStart);
    h.emit("AGENT_SESSION_UPDATE", chunk(local, "Goodbye"));
    h.frame();
    await vi.advanceTimersByTimeAsync(0);
    expect(rows()).toMatchObject([earlier, last, { text: "Goodbye" }]);
    expect(h.readLocalTool).toHaveBeenCalledOnce();
    expect(slot(local.chat).status).toBe("streaming");
  });
}

it("waits for visibility and recovers only the tools started during this load in order", async () => {
  const { h, begin, settle, emit, finish, earlier, last, rows } = streamingLoad();
  h.visibility("hidden");
  begin();
  emit({ sessionUpdate: "tool_call", toolCallId: "b", title: "Second", status: "in_progress" });
  settle(true);
  emit({ sessionUpdate: "tool_call_update", toolCallId: "older", status: "completed" });
  const second = { ...last, id: "tool-b", toolCallId: "b" };
  h.readLocalTool.mockImplementation(async (_chat, id) => id === "a" ? last : second);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.readLocalTool).not.toHaveBeenCalled();
  h.visibility("visible");
  await vi.advanceTimersByTimeAsync(0);
  expect(rows()).toEqual([earlier, last, second]);
  expect(h.readLocalTool).toHaveBeenCalledTimes(2);
});

it.each(["empty", "failed", "retracted", "new execution", "evicted"] as const)(
  "never inserts an unconfirmed start from a load (%s)", async state => {
    const { h, local, store, begin, settle, emit, finish, last, earlier, rows } = streamingLoad();
    begin();
    settle(true);
    if (state === "failed") h.readLocalTool.mockRejectedValue(new Error("offline"));
    else h.readLocalTool.mockResolvedValue(state === "empty" ? undefined : last);
    finish();
    if (state === "retracted") emit({ sessionUpdate: "tool_result_retraction", toolCallIds: ["a"] });
    if (state === "new execution") store.patchSession(local.chat, { executionId: "next" });
    if (state === "evicted") store.evictTranscript(local.chat);
    await vi.advanceTimersByTimeAsync(0);
    expect(rows()).toEqual(state === "evicted" ? [] : [earlier]);
    expect(h.readLocalTool).toHaveBeenCalledTimes(state === "empty" || state === "failed" ? 2 : 1);
  },
);

it.each([true, false])("keeps a completion arriving after the load while the missing start is being read (large %s)", async large => {
  const { h, begin, finish, settle, first, last, earlier, rows } = streamingLoad();
  begin();
  h.readLocalTool.mockResolvedValueOnce(first).mockResolvedValueOnce(last);
  finish();
  settle(large);
  await vi.advanceTimersByTimeAsync(0);
  expect(rows()).toEqual([earlier, last]);
  expect(h.readLocalTool).toHaveBeenCalledTimes(2);
});

it("does not replay a buffered Local start after the catch-up has already confirmed it", async () => {
  const { h, local, finish, last, earlier, rows } = streamingLoad();
  h.readLocalTool.mockResolvedValue(last);
  for (const sessionUpdate of ["tool_call", "tool_call_update"]) {
    h.emit("AGENT_SESSION_UPDATE", {
      agentId: "codex", chatId: local.chat, notification: { sessionId: local.route, update: {
        toolCallId: "a", sessionUpdate, status: sessionUpdate === "tool_call" ? "in_progress" : "completed",
      } },
    });
  }
  finish();
  await Promise.resolve();
  h.frame();
  expect(rows()).toEqual([earlier, last]);
});

for (const status of ["completed", "failed"]) {
  it.each([true, false])(`keeps a ${status} notification on a confirmed start when recovery fails (large %s)`, async large => {
    const { h, finish, emit, rows } = streamingLoad();
    h.readLocalTool.mockRejectedValue(new Error("offline"));
    const text = large ? "This result is too large." : "Saved";
    const content = [{ type: "content", content: { type: "text", text } }];
    emit({ sessionUpdate: "tool_call_update", status, content, rawOutput: "x".repeat(100_000) }, large);
    finish(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.readLocalTool).toHaveBeenCalledTimes(2);
    expect(rows()[1]).toMatchObject({ status, content });
    expect(rows()[1]).toMatchObject({ rawOutput: undefined });
  });
}

it.each([true, false])("a completion during a held read of a known start survives failed recovery (large %s)", async large => {
  const { h, finish, begin, settle, rows } = streamingLoad();
  h.readLocalTool.mockRejectedValue(new Error("offline"));
  begin();
  finish(true);
  expect(h.readLocalTool).toHaveBeenCalledOnce();
  settle(large);
  await vi.advanceTimersByTimeAsync(0);
  expect(rows()[1]).toMatchObject({ status: "completed", rawOutput: large ? "fallback" : "full" });
  expect(h.readLocalTool).toHaveBeenCalledTimes(large ? 3 : 1);
});

it("uses only the terminal status when the ordinary completion has a large body", async () => {
  const { h, finish, emit, rows } = streamingLoad();
  h.readLocalTool.mockRejectedValue(new Error("offline"));
  const body = "x".repeat(100_000);
  emit({ sessionUpdate: "tool_call_update", status: "completed", rawOutput: body,
    content: [{ type: "content", content: { type: "text", text: body } }] });
  finish(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(rows()[1]).toMatchObject({ status: "completed", content: undefined, rawOutput: undefined });
});
