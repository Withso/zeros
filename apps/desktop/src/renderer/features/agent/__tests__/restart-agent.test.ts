import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderBinding } from "@zeros/protocol/identities";
import { legacyProviderBinding } from "@zeros/protocol/identities";
import { isCloudWorkspace, parseCloudScopedId } from "../../../platform/bridge/cloud-workspace-key";
import type { ChatThread } from "../../../state/store";
import { useWorkspaceStore } from "../../../state/workspace-store";
import { backgroundBlocksPrompt, hasBackgroundAgentWork, hasRunningBackgroundCommand, loadedBackgroundTaskState } from "../background-task-state";
import { classifyRpcError } from "../../../platform/bridge/failure";
import { closeActivityForSession, closeRouteForSession } from "../session-close-lifecycle";
import { beginQueuedEdit, endQueuedEdit } from "../queued-edits";
import { QueueHolds, SendQueue } from "../send-queue";
import * as admission from "../session-admission-policy";
import * as lifecycle from "../session-reload-lifecycle";
import { BLANK, useSessionsStore } from "../sessions-store";
import type { AgentRestartResult } from "../sessions-context";
import type { AgentMessage, AgentSessionState } from "../use-agent-session";
import { remoteGuardGlobals } from "./remote-guard-harness";

// The provider's real restart, resume, Stop and queue callbacks over the real
// session store. Only the engine connection and credential reads are replaced.
const source = readFileSync(new URL("../sessions-provider.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("provider.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks = ["pauseQueue", "resumeQueue", "markQueuedDelivery", "flushQueuedPrompt", "drainNextQueued", "drainOrDropQueue", "holdQueue",
  "releaseQueue", "ensureSession", "cancel", "loadIntoChat", "resumeInNewExecution", "getCloseActivity", "restartAgent"];
const helpers = ["resolveSpawnCwd", "failureFromAgentError"];
const pieces: string[] = [];
(function collect(node: ts.Node): void {
  if (ts.isFunctionDeclaration(node) && node.name && helpers.includes(node.name.text)) pieces.push(node.getText(ast));
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && callbacks.includes(node.name.text) &&
      node.initializer && ts.isCallExpression(node.initializer)) pieces.push(`const ${node.name.text} = ${node.initializer.arguments[0]!.getText(ast)};`);
  ts.forEachChild(node, collect);
})(ast);
const code = ts.transpileModule(`${pieces.join("\n")}\nglobalThis.actions = { ${callbacks.join(", ")} };`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const REMOTE = "remote://44444444-4444-4444-8444-444444444444/55555555-5555-4555-8555-555555555555";
const binding: ProviderBinding = { version: 1, kind: "native", providerId: "claude", resumeId: "conversation" };
const text = (id: string, extra: object = {}): AgentMessage => ({ id, kind: "text", role: "user", text: id, createdAt: 1, ...extra });

type Request = { timeout?: number; message: Record<string, unknown>; resolve: (value: unknown) => void; reject: (error: Error) => void };

function harness(slot: Partial<AgentSessionState>, { chat = {}, queued = [] }: { chat?: Partial<ChatThread>; queued?: string[] } = {}) {
  const folder = chat.folder ?? slot.cwd ?? "/repo";
  useWorkspaceStore.setState({ chats: [{ id: "chat", folder, agentId: "claude", agentName: "Claude", model: null, effort: "medium",
    permissionMode: "auto", title: "Chat", createdAt: 1, updatedAt: 1, ...chat } as ChatThread] });
  useSessionsStore.getState().setSession("chat", { ...BLANK, agentId: "claude", agentName: "Claude", executionId: "old", sessionId: "old",
    providerBinding: binding, cwd: folder, status: "ready", ...slot,
    messages: [...(slot.messages ?? [text("asked")]), ...queued.map(id => text(id, { queued: true }))] });
  const queue = new SendQueue<{ bubbleId: string; args: unknown[] }>();
  if (queued.length) queue.set("chat", queued.map(id => ({ bubbleId: id, args: ["chat", id] })));
  const requests: Request[] = [];
  const sent: string[] = [];
  const sending = new Map<string, symbol>();
  const map = () => ({ current: new Map() });
  const context: Record<string, unknown> = {
    ...lifecycle, ...admission, ENSURE_SESSION_ATTEMPTS: 1, ENSURE_SESSION_BACKOFF_MS: [0], BLANK, legacyProviderBinding, isCloudWorkspace, parseCloudScopedId, backgroundBlocksPrompt, hasBackgroundAgentWork, hasRunningBackgroundCommand,
    loadedBackgroundTaskState, classifyRpcError, closeActivityForSession, closeRouteForSession, useWorkspaceStore,
    getStore: useSessionsStore.getState,
    bridge: {
      executionIdentity: { kind: "local" }, send: vi.fn(),
      supportsEngineCapability: (name: string) => name === "acp.runtime.prepare",
      requestConnected: (message: Record<string, unknown>, timeout: number) => new Promise((resolve, reject) => { requests.push({ message, timeout, resolve, reject }); }),
      request: (message: Record<string, unknown>) => new Promise((resolve, reject) => { requests.push({ message, resolve, reject }); }),
    },
    sendQueueRef: { current: queue }, queueHeldRef: { current: new QueueHolds(chatId => useWorkspaceStore.getState().queuedEdits[chatId]?.messageId) }, sendingChatsRef: { current: sending },
    agentRestartsRef: map(), capabilityRefreshInFlightRef: map(), ensureInFlightRef: map(), loadFlightKeysRef: map(), loadFlightAdoptOnlyRef: map(),
    cancelGenerationsRef: map(), promptAbortRef: map(), prebindGoalSnapshotsRef: map(), prebindDirtySessionsRef: map(), flushBubbleRef: map(),
    cloudFlushRef: map(), cloudStopsRef: map(), beginCloudSendWaitRef: { current: null }, steerQueuedRef: { current: null }, releaseQueueRef: { current: vi.fn() },
    prebindBackgroundTasksRef: { current: { take: () => undefined, clearChat: vi.fn() } }, prebindConfigRef: { current: { bind: () => ({}) } },
    cloudSendPreparationRef: { current: { cancel: vi.fn(), has: () => false } }, cloudSendWaitRef: { current: { cancel: vi.fn() } },
    cloudPrompts: { available: () => false }, cloudCatalogGeneration: () => 1, flushLocalNotificationsRef: { current: vi.fn() },
    deriveProviderEnv: async () => ({}), deriveMcpSecretEnv: async () => ({ MCP_TOKEN: "new" }), deriveEnvVaultEnv: async () => ({}),
    resolveSpawnWorkspaceId: async () => "workspace", getProviderBinaryOverride: () => undefined, envForChat: () => ({}), chatEnvDriftKey: () => "env",
    sessionOptionsBlockSend: () => false, trackAgentSessionStarted: vi.fn(), window: globalThis, hasPromptAttachmentReferences: () => false, refreshQueuedAttachments: async () => true, reconcilePermissionModeAtBind: vi.fn(async () => {}),
    refreshModelCatalog: vi.fn(), reconcileChatMessages: vi.fn(), closeLateExecution: vi.fn(), cancelStalledAdmission: vi.fn(), evictUnretainedTranscripts: vi.fn(),
    adoptAgentPromptCorrelation: vi.fn(), toast: { error: vi.fn(), info: vi.fn() }, setTimeout, clearTimeout, console,
    sendPromptRef: { current: (_chat: string, prompt: string) => { sent.push(prompt); useSessionsStore.getState().patchSession("chat", { status: "streaming" }); } },
  };
  // As the provider declares it: loadIntoChat after ensureSession.
  context.loadIntoChatRef = { get current() { return actions.loadIntoChat; } };
  Object.assign(context, remoteGuardGlobals(context));
  vm.runInNewContext(code, context);
  const actions = context.actions as Record<string, (...args: unknown[]) => unknown>;
  const types = () => requests.map(({ message }) => message.type);
  /** Answers the next request of this type once it goes out. */
  const answer = async (type: string, value: object) => {
    await vi.waitFor(() => expect(types()).toContain(type));
    const [request] = requests.splice(types().indexOf(type), 1);
    request!.resolve(value);
    return request!.message;
  };
  return {
    context, queue, requests, sent, sending, types, answer, actions,
    slot: () => useSessionsStore.getState().sessions.chat,
    bridge: context.bridge as { send: ReturnType<typeof vi.fn> },
    toast: context.toast as { error: ReturnType<typeof vi.fn> },
    /** A start already under way; call the result when it is done. */
    starting: () => {
      const flights = (context.ensureInFlightRef as { current: Map<string, Promise<void>> }).current;
      let ready!: () => void;
      flights.set("chat", new Promise(done => { ready = () => { flights.delete("chat"); done(); }; }));
      return ready;
    },
    /** Picking Codex closes a chat without messages first; a handover keeps its session for now. */
    pickCodex: ({ closes, status = "ready" }: { closes: boolean; status?: AgentSessionState["status"] }) => {
      useWorkspaceStore.setState({ chats: useWorkspaceStore.getState().chats.map(chat => ({ ...chat, agentId: "codex", providerBinding: undefined })) });
      if (!closes) return;
      const generations = (context.cancelGenerationsRef as { current: Map<string, number> }).current;
      generations.set("chat", (generations.get("chat") ?? 0) + 1);
      const execution = status === "ready" ? "codex" : null;
      useSessionsStore.getState().detachSession("chat");
      useSessionsStore.getState().setSession("chat", { ...BLANK, agentId: "codex", executionId: execution, sessionId: execution, cwd: folder, status });
    },
    restart: (options?: { stop?: boolean }) => actions.restartAgent!("chat", options) as Promise<AgentRestartResult>,
    closed: () => answer("AGENT_CLOSE_SESSION", { type: "AGENT_SESSION_CLOSED" }),
    loaded: (patch: object = {}) => answer("AGENT_LOAD_SESSION", { type: "AGENT_SESSION_LOADED", executionId: "new", sessionId: "new", response: { providerBinding: binding }, ...patch }),
    cannotLoad: (kind: string, message: string) => answer("AGENT_LOAD_SESSION", { type: "AGENT_ERROR", message, failure: { kind, message, stage: "loadSession" } }),
  };
}

const originalChats = useWorkspaceStore.getState().chats;
beforeEach(() => { vi.stubGlobal("window", globalThis); useSessionsStore.getState().clearAll(); });
afterEach(() => { useWorkspaceStore.setState({ chats: originalChats }); useSessionsStore.getState().clearAll(); vi.unstubAllGlobals(); });

describe("restarting an idle chat", () => {
  it.each(["/personal/repo", "/organization/repo"])("ends the old process and resumes the same conversation in a new one in %s", async cwd => {
    const commands = [{ name: "deploy", description: "Theirs" }];
    const h = harness({ cwd, availableCommands: commands, usage: { ...BLANK.usage, used: 40, size: 100 } });
    const transcript = h.slot()!.messages;
    const restarting = h.restart();
    expect(h.slot()!.status).not.toBe("streaming");
    expect(await h.closed()).toMatchObject({ chatId: "chat", executionId: "old", localCapabilityRefresh: true });
    expect(await h.loaded()).toMatchObject({ chatId: "chat", cwd, providerBinding: binding, env: { MCP_TOKEN: "new" } });
    await expect(restarting).resolves.toBe("restarted");
    expect(h.slot()).toMatchObject({ status: "ready", executionId: "new", providerBinding: binding, availableCommands: commands, usage: { used: 40, size: 100 } });
    expect(h.slot()!.messages).toEqual(transcript);
    expect(h.context.reconcilePermissionModeAtBind).toHaveBeenCalledOnce();
    expect(h.requests).toEqual([]);
  });

  it("starts one new process when asked twice", async () => {
    const h = harness({});
    const first = h.restart(), second = h.restart();
    await h.closed();
    const third = h.restart();
    await h.loaded();
    await expect(Promise.all([first, second, third])).resolves.toEqual(["restarted", "restarted", "restarted"]);
    expect(h.requests).toEqual([]);
  });

  it("sends nothing until the new process is there, then keeps the order", async () => {
    const h = harness({}, { queued: ["first", "second"] });
    const restarting = h.restart();
    await h.closed();
    // A late event of the old process must not let the queue go to it.
    useSessionsStore.getState().patchSession("chat", { status: "ready" });
    h.actions.drainNextQueued!("chat");
    h.actions.releaseQueue!("chat");
    h.actions.drainOrDropQueue!("chat");
    expect(h.sent).toEqual([]);
    await h.loaded();
    await restarting;
    await vi.waitFor(() => expect(h.sent).toEqual(["first"]));
    expect(h.queue.get("chat")!.map(entry => entry.bubbleId)).toEqual(["second"]);
  });

  it("keeps a queue the person paused, and says so", async () => {
    const h = harness({}, { queued: ["later"] });
    h.actions.pauseQueue!("chat", "stop");
    const restarting = h.restart();
    await h.closed();
    await h.loaded();
    await expect(restarting).resolves.toBe("restarted");
    expect(h.sent).toEqual([]);
    expect(h.slot()).toMatchObject({ queuePaused: true, queuePauseReason: "stop" });
  });

  it("waits for an edit of a queued message to end", async () => {
    const h = harness({}, { queued: ["editing"] });
    h.actions.holdQueue!("chat");
    beginQueuedEdit("chat", { messageId: "editing", said: "editing", from: null, draft: { text: "editing", attachments: [] } });
    const restarting = h.restart();
    await h.closed();
    await h.loaded();
    await restarting;
    expect(h.sent).toEqual([]);
    endQueuedEdit("chat");
    h.actions.releaseQueue!("chat");
    await vi.waitFor(() => expect(h.sent).toEqual(["editing"]));
  });

  it("waits for a settings refresh or a start already under way", async () => {
    const h = harness({});
    const ready = h.starting();
    const restarting = h.restart();
    await Promise.resolve();
    expect(h.requests).toEqual([]);
    ready();
    await h.closed();
    await h.loaded();
    await expect(restarting).resolves.toBe("restarted");
  });

  it.each(["another agent", "a handover to another agent", "Stop"])("leaves the chat to %s that came while it waited", async change => {
    const h = harness({}, { chat: { providerBinding: binding } });
    const ready = h.starting();
    const restarting = h.restart();
    if (change === "Stop") await h.actions.cancel!("chat");
    else h.pickCodex({ closes: change === "another agent" });
    const slot = h.slot();
    ready();
    await expect(restarting).resolves.toBe("cancelled");
    expect(h.slot()).toBe(slot);
    expect(h.requests).toEqual([]);
  });

  it("starts Claude once in a new chat closed and opened again meanwhile", async () => {
    const h = harness({ providerBinding: null, messages: [] });
    const restarting = h.restart();
    await vi.waitFor(() => expect(h.types()).toContain("AGENT_CLOSE_SESSION"));
    useSessionsStore.getState().detachSession("chat");
    void h.actions.ensureSession!("chat", "claude", { cwd: "/repo" });
    await h.closed();
    await restarting;
    await vi.waitFor(() => expect(h.types()).toEqual(["AGENT_NEW_SESSION"]));
  });

  it.each(["AGENT_CLOSE_SESSION", "AGENT_NEW_SESSION"])("leaves a new chat to another agent picked during %s", async during => {
    const h = harness({ providerBinding: null, messages: [], availableCommands: [{ name: "deploy", description: "Claude's" }] });
    const restarting = h.restart();
    if (during === "AGENT_NEW_SESSION") { await h.closed(); await h.cannotLoad("session-expired", "No conversation yet"); }
    await vi.waitFor(() => expect(h.types()).toEqual([during]));
    h.pickCodex({ closes: true, status: during === "AGENT_CLOSE_SESSION" ? "warming" : "ready" });
    const slot = h.slot();
    await h.answer(during, { type: during === "AGENT_CLOSE_SESSION" ? "AGENT_SESSION_CLOSED" : "AGENT_SESSION_CREATED", executionId: "late", sessionId: "late", session: { sessionId: "late" } });
    await expect(restarting).resolves.toBe("cancelled");
    expect(h.slot()).toBe(slot);
    expect(h.requests).toEqual([]);
  });
});

describe("restarting while Claude works", () => {
  it.each<[string, Partial<AgentSessionState>]>([
    ["a reply", { status: "streaming" }],
    ["a background task", { backgroundTasks: [{ taskId: "dev", name: "pnpm dev", startedAt: 1, updatedAt: 1 }] }],
    ["a card that waits for an answer", { pendingPermission: { requestId: "ask" } as never }],
  ])("ends nothing for %s", async (_label, patch) => {
    const h = harness(patch, { queued: ["later"] });
    const before = h.slot();
    await expect(h.restart()).resolves.toBe("busy");
    expect(h.slot()).toBe(before);
    expect(h.requests).toEqual([]);
    expect(h.bridge.send).not.toHaveBeenCalled();
    expect(h.queue.get("chat")).toHaveLength(1);
  });

  it("ends nothing when only the engine knows of the work", async () => {
    const h = harness({}, { queued: ["later"] });
    const restarting = h.restart();
    await h.answer("AGENT_CLOSE_SESSION", { type: "AGENT_ERROR", message: "Later", localCapabilityRefreshDeferred: true });
    await expect(restarting).resolves.toBe("busy");
    expect(h.slot()).toMatchObject({ status: "streaming", executionId: "old" });
    expect(h.sent).toEqual(["later"]);
    expect(h.types()).not.toContain("AGENT_LOAD_SESSION");
  });

  it("stops the reply once agreed, then sends what was queued to the new process", async () => {
    const h = harness({ status: "streaming", activeTurnStartedAt: 1 }, { queued: ["first", "second"] });
    const abort = new AbortController();
    (h.context.promptAbortRef as { current: Map<string, AbortController> }).current.set("chat", abort);
    h.sending.set("chat", Symbol());
    const restarting = h.restart({ stop: true });
    expect(h.bridge.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "AGENT_CANCEL", executionId: "old" }));
    expect(await h.closed()).not.toHaveProperty("localCapabilityRefresh");
    expect(h.sent).toEqual([]);
    await h.loaded();
    await expect(restarting).resolves.toBe("restarted");
    // An old process that never answered must not hold back the new one.
    expect(abort.signal.aborted).toBe(true);
    expect(h.sending.has("chat")).toBe(false);
    expect(useSessionsStore.getState().cancellingChats.has("chat")).toBe(false);
    await vi.waitFor(() => expect(h.sent).toEqual(["first"]));
    expect(h.queue.isPaused("chat")).toBe(false);
  });
});

describe("restarting a chat that isn't healthy or never began", () => {
  it.each(["failed", "reconnecting", "idle"] as const)("resumes from the saved conversation when the chat is %s", async status => {
    const h = harness({ status, executionId: null, sessionId: null, providerBinding: null, error: "Claude exited" }, { chat: { providerBinding: binding } });
    const restarting = h.restart();
    const close = await h.closed();
    expect(close).not.toHaveProperty("executionId");
    expect(close).not.toHaveProperty("localCapabilityRefresh");
    expect(await h.loaded()).toMatchObject({ providerBinding: binding });
    await expect(restarting).resolves.toBe("restarted");
    expect(h.slot()).toMatchObject({ status: "ready", error: null, failure: null });
  });

  it("starts a chat that never got a message fresh", async () => {
    const h = harness({ providerBinding: null, messages: [] });
    const restarting = h.restart();
    await h.closed();
    await h.cannotLoad("session-expired", "No conversation yet");
    await h.answer("AGENT_NEW_SESSION", { type: "AGENT_SESSION_CREATED", executionId: "new", sessionId: "new", session: { sessionId: "new" } });
    await expect(restarting).resolves.toBe("restarted");
    expect(h.slot()).toMatchObject({ status: "ready", executionId: "new", failure: null });
  });

  it("keeps the transcript and queue, and starts no empty chat, when the conversation can't be loaded", async () => {
    const h = harness({}, { queued: ["later"] });
    const restarting = h.restart();
    await h.closed();
    await h.cannotLoad("session-expired", "No conversation found");
    await expect(restarting).resolves.toBe("failed");
    expect(h.slot()).toMatchObject({ status: "failed", error: "Claude could not resume this conversation.", queuePaused: true });
    expect(h.slot()!.messages.map(message => message.id)).toEqual(["asked", "later"]);
    expect(h.queue.get("chat")).toHaveLength(1);
    expect(h.toast.error).not.toHaveBeenCalled();
    expect(h.requests).toEqual([]);
  });

  it("keeps why the person paused the queue when the restart fails", async () => {
    const h = harness({}, { queued: ["later"] });
    h.actions.pauseQueue!("chat", "stop");
    const restarting = h.restart();
    await h.closed();
    await h.cannotLoad("auth-required", "Sign in");
    await expect(restarting).resolves.toBe("failed");
    expect(h.queue.pauseReason("chat")).toBe("stop");
    expect(h.slot()).toMatchObject({ queuePaused: true, queuePauseReason: "stop" });
  });

  it("keeps the queue when the old process can't be ended", async () => {
    const h = harness({}, { queued: ["later"] });
    const restarting = h.restart();
    await vi.waitFor(() => expect(h.requests).toHaveLength(1));
    h.requests[0]!.reject(new Error("timed out"));
    await expect(restarting).resolves.toBe("failed");
    expect(h.queue.get("chat")).toHaveLength(1);
    expect(h.types()).not.toContain("AGENT_LOAD_SESSION");
  });

  it("does not bring back a chat closed meanwhile", async () => {
    const h = harness({});
    const restarting = h.restart();
    await vi.waitFor(() => expect(h.requests).toHaveLength(1));
    useSessionsStore.getState().detachSession("chat");
    await h.closed();
    await expect(restarting).resolves.toBe("cancelled");
    expect(h.slot()).toBeUndefined();
    expect(h.requests).toEqual([]);
  });
});

it.each([["Cloud", CLOUD], ["another computer", REMOTE]])("restarts nothing in a chat in %s", async (_place, cwd) => {
  const h = harness({ cwd });
  const before = h.slot();
  await expect(h.restart({ stop: true })).resolves.toBe("cancelled");
  expect(h.slot()).toBe(before);
  expect(h.requests).toEqual([]);
  expect(h.bridge.send).not.toHaveBeenCalled();
});

describe("managed Local agent admission", () => {
  it.each(["opencode", "antigravity"])("finishes preparing %s before starting the chat clock", async agentId => {
    const h = harness({ agentId, sessionId: null, executionId: null, providerBinding: null, status: "idle" });
    const admission = h.actions.ensureSession!("chat", agentId);
    await vi.waitFor(() => expect(h.types()).toEqual(["WORKSPACE_REQUEST"]));
    expect(h.requests[0]!.timeout).toBe(0);
    expect(h.requests[0]!.message).toMatchObject({ op: "acp.runtime", params: { agentId, action: "prepare" } });
    await h.answer("WORKSPACE_REQUEST", { type: "WORKSPACE_RESPONSE", result: {} });
    await h.answer("AGENT_NEW_SESSION", { type: "AGENT_SESSION_CREATED", session: { sessionId: "new" } });
    await admission;
    expect(h.slot()?.status).toBe("ready");
  });

  it.each(["cloud", "override", "older engine"])("skips managed preparation for %s", async mode => {
    const h = harness({ agentId: "opencode", sessionId: null, executionId: null, providerBinding: null, status: "idle",
      cwd: mode === "cloud" ? CLOUD : "/repo" });
    if (mode === "override") h.context.getProviderBinaryOverride = () => "/custom/opencode";
    if (mode === "older engine") Object.assign(h.bridge, { supportsEngineCapability: () => false });
    const admission = h.actions.ensureSession!("chat", "opencode");
    await vi.waitFor(() => expect(h.types()).toEqual(["AGENT_NEW_SESSION"]));
    await h.answer("AGENT_NEW_SESSION", { type: "AGENT_SESSION_CREATED", session: { sessionId: "new" } });
    await admission;
  });

  it("leaves a stalled install for explicit Retry and prepares afresh", async () => {
    const h = harness({ agentId: "opencode", sessionId: null, executionId: null, providerBinding: null, status: "idle" });
    const first = h.actions.ensureSession!("chat", "opencode");
    const message = "Couldn’t download OpenCode. Nothing arrived for a minute. Check your connection.";
    await h.answer("WORKSPACE_REQUEST", { type: "WORKSPACE_ERROR", code: "WORKSPACE_OP_FAILED", message });
    await first;
    expect(h.slot()).toMatchObject({ status: "failed", failure: { message } });
    const retry = h.actions.ensureSession!("chat", "opencode");
    await h.answer("WORKSPACE_REQUEST", { type: "WORKSPACE_RESPONSE", result: {} });
    await h.answer("AGENT_NEW_SESSION", { type: "AGENT_SESSION_CREATED", session: { sessionId: "new" } });
    await retry;
    expect(h.slot()?.status).toBe("ready");
  });

  it("stops just this chat during a download, without starting a late session", async () => {
    const h = harness({ agentId: "opencode", sessionId: null, executionId: null, providerBinding: null, status: "idle" });
    const admission = h.actions.ensureSession!("chat", "opencode");
    await vi.waitFor(() => expect(h.types()).toEqual(["WORKSPACE_REQUEST"]));
    await h.actions.cancel!("chat");
    await h.answer("WORKSPACE_REQUEST", { type: "WORKSPACE_RESPONSE", result: {} });
    await admission;
    expect(h.types()).toEqual([]);
    expect(h.slot()?.status).toBe("idle");
  });
});
