import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getFollowUpBehavior, setFollowUpBehavior } from "../../settings/follow-up-behavior";
import { QUEUE_PAUSE_REASONS, queuedMessagesInSendOrder, QueueHolds, SendQueue } from "../send-queue";
import { composerSubmitState, providerFollowUpPolicy } from "../composer-submit-action";
import { sessionOptionsBlockSend } from "../session-config-options";
import { withoutQueueSkillMetadata } from "../composer-editor/segments";
import { CloudSendPreparation } from "../cloud-send-preparation";
import * as lifecycle from "../session-reload-lifecycle";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import { acceptCloudWorkspaceDocument, clearCloudWorkspaceCatalog } from "../../../state/cloud-workspace-catalog";
import { backgroundBlocksPrompt, hasBackgroundAgentWork, hasRunningBackgroundCommand } from "../background-task-state";
import { queuedTranscriptPresentation } from "./helpers/queued-transcript-presentation";
import { acceptsProvisionalLocalSend } from "../local-transcript-presentation";
import { definitiveCloudStopFailure } from "../cloud-turn-presentation";
import { restoreDeferredLocalPrompt, takeQueuedPromptDispatch, type QueuedPromptDispatch } from "../local-prompt-admission";
import { publishLocalQueue, replayLocalQueues } from "../local-queue-presence";
import type { LocalQueueJournal } from "../local-queue-journal";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { remoteGuardGlobals } from "./remote-guard-harness";
import { useWorkspaceStore } from "../../../state/workspace-store";
import type { ChatThread } from "../../../state/store";
import { CHAT_NOTES } from "./helpers/chat-notes";
// Loaded lazily so this suite still runs (and fails on its assertions) on a
// tree without the journal, which is how its zstack replay proves the bug.
const journalModule = await import("../local-queue-journal").catch(() => undefined);
const createMemoryLocalQueueJournal = (): LocalQueueJournal =>
  journalModule?.createMemoryLocalQueueJournal() ?? { read: async () => ({ entries: [] }), write: async () => {} };
const localQueuedPrompt = journalModule?.localQueuedPrompt;
const restoredLocalQueue = journalModule?.restoredLocalQueue;

// Exercise the actual provider callbacks with an in-memory bridge/store. This
// keeps Stop/Send now races deterministic without mounting unrelated app UI.
const source = readFileSync(
  new URL("../sessions-provider.tsx", import.meta.url),
  "utf8",
);
const ast = ts.createSourceFile(
  "provider.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
const names = new Set([
  "pauseQueue",
  "resumeQueue",
  "markQueuedDelivery",
  "prioritizeQueued",
  "syncQueuedOrder",
  "reorderQueued",
  "cancel",
  "steerQueued",
  "drainNextQueued",
  "flushQueuedPrompt",
  "refreshQueuedAttachments",
  "holdQueue",
  "releaseQueue",
  "editQueued",
  "onItsWay",
  "removeQueued",
  "sendPrompt",
  "isLocalQueueChat",
  "publishQueue",
  "saveLocalQueue",
  "showWaiting",
  "restoreLocalQueue",
  "discardLocalQueue",
  "persistAuthPrompt",
  "drainAfterTranscript",
]);
const callbacks: string[] = [];
let followQueue = "";
function collect(node: ts.Node): void {
  if (ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect" && node.arguments[0]!.getText(ast).includes("queue.onChange ="))
    followQueue = node.arguments[0]!.getText(ast);
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    names.has(node.name.text)
  ) {
    callbacks.push(`const ${node.getText(ast)};`);
  }
  ts.forEachChild(node, collect);
}
collect(ast);
const code = ts.transpileModule(
  callbacks.join("\n") + `\nglobalThis.followQueue = ${followQueue}; globalThis.actions = {${[...names].filter(name => !["flushQueuedPrompt", "refreshQueuedAttachments", "isLocalQueueChat"].includes(name)).join(",")}};`,
  {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  },
).outputText;

function setup(agentId = "claude", status = "streaming", journal: LocalQueueJournal = createMemoryLocalQueueJournal()) {
  type Entry = { bubbleId: string; args: unknown[]; steerRequest?: unknown; backgroundRestartExecution?: string };
  const queue = new SendQueue<Entry>();
  const requests: Array<{
    message: Record<string, unknown>;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }> = [];
  const sent: unknown[][] = [];
  const sending = new Set(status === "streaming" ? ["chat"] : []);
  const messages = ["B", "C", "D"].map((id) => ({
    id,
    kind: "text",
    role: "user",
    text: id,
    queued: true,
  }));
  // Only test-harness boundaries are dynamic; callbacks retain their real types.
  const store: any = {
    sessions: {
      chat: {
        agentId,
        sessionId: "execution",
        executionId: "execution",
        status,
        cwd: "/repo",
        initialize: { protocolVersion: 1, agentCapabilities: { steering: true } },
        messages,
      },
    },
    patchSession(id: string, patch: object) {
      Object.assign(this.sessions[id], patch);
    },
    setPendingLocalTurn: vi.fn(),
    setCancelling: vi.fn(),
    presentCloudStop: vi.fn(),
    recordCloudTurnEnd: vi.fn(),
    rejectCloudStopPresentation: vi.fn(),
  };
  queue.set(
    "chat",
    messages.map((m) => ({ bubbleId: m.id, args: ["chat", m.text] })),
  );
  const flush = new Map<string, QueuedPromptDispatch>();
  const dispatches: QueuedPromptDispatch[] = [];
  const context: any = {
    cloudPrompts: { available: () => false }, migrateCloudSends: vi.fn(async () => {}), handOverToCloud: vi.fn(async () => true), cloudHandoffRef: { current: { mayChange: () => false } },
    providerFollowUpPolicy,
    sessionOptionsBlockSend,
    acceptsProvisionalLocalSend,
    localQueueJournal: () => journal,
    publishLocalQueue,
    localQueuedPrompt,
    restoredLocalQueue,
    parseCloudScopedId: () => null,
    deferredLocalQueuesRef: { current: new Map() },
    localQueueReadRef: { current: new Set<string>() },
    settleQueuedEditRef: { current: vi.fn() },
    ...lifecycle,
    backgroundBlocksPrompt,
    hasBackgroundAgentWork, hasRunningBackgroundCommand,
    takeQueuedPromptDispatch,
    askForNotifications: vi.fn(),
    restoreDeferredLocalPrompt,
    definitiveCloudStopFailure,
    isCloudWorkspace,
    parseCloudWorkspaceKey,
    cloudComputerV2: false,
    cloudCatalogGeneration: () => "account",
    hasCloudWorkspaceAccountAccess: () => true,
    useWorkspaceStore: { getState: () => ({ chats: [] }) },
    getAgentsSnapshot: () => [],
    listAgents: vi.fn(),
    pendingAuthenticationPrompts: () => [],
    prepareForSend: vi.fn(() => null),
    authPersistenceRef: { current: new Map() },
    persistAuthenticationPrompt: vi.fn(async () => {}),
    settleSendQueue: vi.fn(),
    releaseQueueRef: { current: (chatId: string) => context.actions.drainNextQueued(chatId) },
    retryCloudQueuedPrompt: vi.fn(),
    notifyAgentSendFailure: vi.fn(),
    refreshModelCatalog: vi.fn(),
    cloudFlushRef: { current: new Map() },
    cloudStopsRef: { current: new Map() },
    beginCloudSendWaitRef: { current: vi.fn() },
    capUserAppend: (list: unknown[], message: unknown) => [...list, message],
    crypto: {
      randomUUID: (() => {
        let id = 0;
        return () => `attempt-${++id}`;
      })(),
    },
    useCallback: (fn: unknown) => fn,
    getStore: () => store,
    sendQueueRef: { current: queue },
    queuedMessagesInSendOrder,
    withoutQueueSkillMetadata,
    queueHeldRef: { current: new QueueHolds() },
    cancelGenerationsRef: { current: new Map() },
    cloudSendPreparationRef: { current: new CloudSendPreparation() },
    cloudSendWaitRef: { current: { cancel: vi.fn() } },
    flushLocalNotificationsRef: { current: vi.fn() },
    sendingChatsRef: { current: sending },
    flushBubbleRef: { current: flush },
    ensureInFlightRef: { current: new Map() },
    sendPromptRef: {
      current: (...args: unknown[]) => {
        sent.push(args);
        sending.add("chat");
        store.sessions.chat.status = "streaming";
        const dispatch = takeQueuedPromptDispatch(flush, "chat");
        if (dispatch) dispatches.push(dispatch);
        store.sessions.chat.messages = store.sessions.chat.messages.map(
          (m: { id: string }) => (m.id === dispatch?.bubbleId ? { ...m, queued: false } : m),
        );
      },
    },
    steerQueuedRef: { current: null },
    bridge: {
      executionIdentity: { kind: "local" },
      request: (
        message: Record<string, unknown>,
        options: { timeoutMs?: number } = {},
      ) =>
        new Promise((resolve, reject) => {
          const timeoutMs = options.timeoutMs ?? 5_000;
          const timer = timeoutMs > 0
            ? setTimeout(() => reject(new Error("bridge timeout")), timeoutMs)
            : undefined;
          requests.push({
            message,
            resolve: (value) => { clearTimeout(timer); resolve(value); },
            reject: (error) => { clearTimeout(timer); reject(error); },
          });
        }),
      send: vi.fn(),
    },
    loadedBackgroundTaskState: () => ({}),
    awaitComposerMode: vi.fn(() => undefined),
    cancelStalledAdmission: vi.fn(),
    evictUnretainedTranscripts: vi.fn(),
    toast: { error: vi.fn() }, ...CHAT_NOTES,
    backgroundChatToast: (_chatId: string, options: object) => options,
    queueMicrotask,
    activeProviderTurnId: () => "A",
    hasPromptAttachmentReferences: (payload: { bubbleAttachments?: unknown[] }) => !!payload.bubbleAttachments?.length,
    refreshPromptAttachments: vi.fn(async (payload: object) => payload),
    promoteToEnd: (
      list: Array<{ id: string }>,
      id: string,
      message: object,
    ) => [...list.filter((m) => m.id !== id), message],
  };
  Object.assign(context, remoteGuardGlobals(context));
  vm.runInNewContext(code, context);
  context.steerQueuedRef.current = context.actions.steerQueued;
  const finish = async () => {
    sending.delete("chat");
    store.sessions.chat.status = "ready";
    context.actions.drainNextQueued("chat");
    await Promise.resolve();
  };
  return {
    queue,
    requests,
    sent,
    dispatches,
    store,
    actions: context.actions,
    finish,
    context,
  };
}

afterEach(() => {
  vi.useRealTimers();
  setFollowUpBehavior("queue");
});

it("drops an edit undone during its authoritative reload", async () => {
  const h = setup();
  h.context.prepareForSend.mockImplementationOnce(() => null).mockImplementationOnce(async () => {
    lifecycle.bumpCancelGeneration(h.context.cancelGenerationsRef.current, "chat");
    h.store.sessions.chat.messages = h.store.sessions.chat.messages.filter((row: AgentMessage) => row.id !== "edit");
  });
  const queued = h.queue.get("chat")!.slice(), accepted = vi.fn();
  await h.actions.sendPrompt("chat", "edited", ...Array(5).fill(undefined), accepted, ...Array(4).fill(undefined), async () => "edit");
  expect(accepted).toHaveBeenCalledOnce();
  expect(h.queue.get("chat")).toEqual(queued);
  await h.finish();
  expect(h.sent[0]?.[1]).toBe("B");
});

it.each(["streaming", "idle"])("dispatches a replacement alone ahead of a stopped queue while %s", async status => {
  const h = setup("claude", status);
  h.actions.pauseQueue("chat", "stop");
  if (status === "idle") {
    h.store.sessions.chat.sessionId = null;
    h.context.chatComposerEnv = () => undefined;
    h.context.ensureSessionRef = { current: vi.fn(async () => {}) };
  }
  await h.actions.sendPrompt("chat", "edited", ...Array(10).fill(undefined), async () => "edit");
  if (status === "idle") expect(h.context.ensureSessionRef.current).toHaveBeenCalledOnce();
  await h.finish();
  expect(h.sent.map(args => args[1])).toEqual(["edited"]);
  await h.finish();
  expect(h.sent).toHaveLength(1);
  expect(h.queue.pauseReason("chat")).toBe("stop");
  expect(h.queue.get("chat")?.map(entry => entry.bubbleId)).toEqual(["B", "C", "D"]);
});

it("keeps an admitted replacement active in front of earlier waiting prompts until dispatch", async () => {
  const h = setup();
  const queued = h.queue.get("chat")?.map(entry => entry.bubbleId) ?? [];
  await h.actions.sendPrompt("chat", "edited", ...Array(10).fill(undefined), async () => "replacement");
  expect(h.queue.get("chat")?.map(entry => entry.bubbleId)).toEqual(["replacement", ...queued]);
  expect(h.store.sessions.chat.messages.at(-1)).toMatchObject({ id: "replacement", queuedPresentation: "active-turn" });
});

it("excludes queued skill metadata from the Local failure recovery write", async () => {
  const h = setup();
  const message = {
    id: "B", kind: "text", role: "user", text: "/review",
    recoveryFailure: { kind: "auth-required", message: "Sign in" },
    segments: [{ type: "text", text: "/review", editorSkill: { path: "/repo/skills/review/SKILL.md" } }],
  };
  h.actions.persistAuthPrompt("chat", message);
  await vi.waitFor(() => expect(h.context.persistAuthenticationPrompt).toHaveBeenCalledWith(
    h.context.bridge, "chat", { ...message, segments: [{ type: "text", text: "/review" }] },
  ));
  expect(message.segments[0]).toHaveProperty("editorSkill");
});

it.each([true, false])("overrides an exact-execution restart deferral on Send now with visible tasks: %s", async (visible) => {
  const h = setup("claude", "ready");
  if (visible) h.store.sessions.chat.backgroundTasks = [{ taskId: "task", status: "running" }];
  h.queue.get("chat")![0]!.backgroundRestartExecution = "execution";
  h.actions.drainNextQueued("chat");
  expect(h.sent).toEqual([]);
  await h.actions.steerQueued("chat", "B", true);
  expect(h.sent).toHaveLength(1);
  expect(h.dispatches).toEqual([{ bubbleId: "B", localBackgroundOverride: true }]);
});

it.each(["/repo", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"])("lets macOS ask about notifications when somebody sends a message in %s", async folder => {
  const h = setup();
  h.store.sessions.chat.cwd = folder;
  h.context.cloudComputerV2 = isCloudWorkspace(folder);
  expect(h.context.askForNotifications).not.toHaveBeenCalled();
  await h.actions.sendPrompt("chat", "Next", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "queue");
  expect(h.context.askForNotifications).toHaveBeenCalledOnce();
});

describe("ACP follow-up policy", () => {
  it("queues every follow-up for a queue-only session even when the preference requests steer", async () => {
    const h = setup("fixture");
    h.store.sessions.chat.followUpPolicy = "queue";
    await h.actions.sendPrompt("chat", "Queue this", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "steer");
    expect(h.queue.get("chat")?.at(-1)?.args[1]).toBe("Queue this");
    expect(await h.actions.steerQueued("chat", "B", true)).toBe(false);
    expect(h.requests).toEqual([]);
  });

  it("steers immediately for a steering session even when the preference requests queue", async () => {
    const h = setup("fixture");
    h.store.sessions.chat.followUpPolicy = "steer";
    await h.actions.sendPrompt("chat", "Steer this", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "queue");
    await vi.waitFor(() => expect(h.requests).toHaveLength(1));
    expect(h.requests[0].message).toMatchObject({ type: "AGENT_STEER", prompt: [{ type: "text", text: "Steer this" }] });
    h.requests[0].resolve({ type: "AGENT_STEERED", outcome: "delivered", turnId: "A" });
  });
});

it("marks Send now for the engine, but not an answer to an optional question", async () => {
  const h = setup("claude");
  const sent = h.actions.steerQueued("chat", "B", true);
  await vi.waitFor(() => expect(h.requests).toHaveLength(1));
  expect(h.requests[0].message).toMatchObject({ type: "AGENT_STEER", userMessageId: "B", sendNow: true });
  h.requests[0].resolve({ type: "AGENT_STEERED", outcome: "delivered", turnId: "A" });
  await sent;
  const answered = h.actions.steerQueued("chat", "C", false, undefined, false);
  await vi.waitFor(() => expect(h.requests).toHaveLength(2));
  expect(h.requests[1].message).toMatchObject({ type: "AGENT_STEER", userMessageId: "C" });
  expect(h.requests[1].message).not.toHaveProperty("sendNow");
  h.requests[1].resolve({ type: "AGENT_STEERED", outcome: "delivered", turnId: "A" });
  await answered;
});

describe.each(["claude", "codex", "cursor"])("%s follow-up submission", agentId => {
  it.each(["/personal/project", "/organization/project", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"])(
    "keeps Steer visible in the correct surface for %s while native consumption is pending", async folder => {
      const h = setup(agentId);
      h.store.sessions.chat.cwd = folder;
      h.context.cloudComputerV2 = isCloudWorkspace(folder);
      await h.actions.sendPrompt("chat", "Steer now", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "steer");
      await vi.waitFor(() => expect(h.requests).toHaveLength(1));
      const projected = queuedTranscriptPresentation(h.store.sessions.chat.messages, h.store.sessions.chat);
      const steer = h.store.sessions.chat.messages.at(-1);
      expect(isCloudWorkspace(folder) ? projected.queuedMessages.at(-1) : projected.visibleMessages[0]).toMatchObject({ text: "Steer now", steeredTurnId: "A" });
      expect(projected.visibleMessages).toHaveLength(isCloudWorkspace(folder) ? 0 : 1);
      expect(projected.queuedMessages.map(message => message.id)).toEqual(isCloudWorkspace(folder) ? ["B", "C", "D", steer.id] : ["B", "C", "D"]);
      expect(h.store.sessions.chat.cloudSendWait).toBeUndefined();
      const bubbleId = steer.id;
      h.store.sessions.chat.messages.push({ id: "continued", kind: "text", role: "agent", text: "Still working", createdAt: 10 });
      h.requests[0]!.resolve({ type: "AGENT_STEERED", outcome: "delivered", turnId: "A" });
      await vi.waitFor(() => expect(h.queue.get("chat")).toHaveLength(3));
      expect(queuedTranscriptPresentation(h.store.sessions.chat.messages).visibleMessages.map(message => message.id)).toEqual([bubbleId, "continued"]);
    },
  );

  it.each([
    ["queue", "/personal/project"],
    ["queue", "/organization/project"],
    ["queue", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
    ["steer", "/personal/project"],
    ["steer", "/organization/project"],
    ["steer", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
  ] as const)(
    "keeps the primary Queue action distinct from Enter with saved %s behavior in %s", async (savedBehavior, folder) => {
      setFollowUpBehavior(savedBehavior);
      expect(getFollowUpBehavior()).toBe(savedBehavior);
      const h = setup(agentId);
      h.store.sessions.chat.cwd = folder;
      h.context.cloudComputerV2 = isCloudWorkspace(folder);
      const composerSubmit = composerSubmitState({
        streaming: true,
        hasDraft: true,
        editingQueuedMessage: false,
      });
      const submitExtras = composerSubmit.followUpBehaviorOverride
        ? { followUpBehavior: composerSubmit.followUpBehaviorOverride }
        : undefined;
      const send = (text: string, followUpBehavior: "queue" | "steer") =>
        h.actions.sendPrompt("chat", text, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, followUpBehavior);
      await send(
        "Queue from the primary action",
        submitExtras?.followUpBehavior ?? getFollowUpBehavior(),
      );
      expect(h.requests).toEqual([]);
      expect(h.queue.get("chat")?.map(entry => entry.args[1])).toEqual([
        "B",
        "C",
        "D",
        "Queue from the primary action",
      ]);
      await send("Enter follow-up", getFollowUpBehavior());
      if (savedBehavior === "steer") {
        await vi.waitFor(() => expect(h.requests).toHaveLength(1));
        expect(h.requests[0]!.message).toMatchObject({
          type: "AGENT_STEER",
          prompt: [{ type: "text", text: "Enter follow-up" }],
          sendNow: true,
        });
        h.requests[0]!.resolve({ type: "AGENT_STEERED", outcome: "delivered", turnId: "A" });
      } else {
        expect(h.requests).toEqual([]);
        expect(h.queue.get("chat")?.map(entry => entry.args[1])).toEqual([
          "B",
          "C",
          "D",
          "Queue from the primary action",
          "Enter follow-up",
        ]);
      }
      expect(h.store.sessions.chat.messages.at(-1)).toMatchObject({
        text: "Enter follow-up",
      });
    },
  );

  it("keeps Queue as the default while a turn is working", async () => {
    const h = setup(agentId);
    await h.actions.sendPrompt("chat", "new follow-up");
    expect(h.requests).toEqual([]);
    expect(h.queue.get("chat")?.map(entry => entry.args[1])).toEqual(["B", "C", "D", "new follow-up"]);
  });

  it("dispatches Steer immediately without waiting for the current turn to finish", async () => {
    const h = setup(agentId);
    await h.actions.sendPrompt("chat", "new instruction", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "steer");
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0].message).toMatchObject({ type: "AGENT_STEER", prompt: [{ type: "text", text: "new instruction" }] });
    h.requests[0].resolve({ type: "AGENT_STEERED", outcome: "delivered", turnId: "A" });
    await vi.waitFor(() => expect(h.queue.get("chat")?.map(entry => entry.bubbleId)).toEqual(["B", "C", "D"]));
    expect(h.store.sessions.chat.messages.at(-1)).toMatchObject({ text: "new instruction", queued: false });
  });

  it("prepares cloud attachment payloads before immediate steering", async () => {
    const h = setup(agentId);
    h.context.cloudComputerV2 = true;
    h.store.sessions.chat.cwd = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const prepare = vi.fn(async () => ({ text: "Inspect attached context", attachments: [{ type: "text", text: "Saved attachment content" }] }));
    await h.actions.sendPrompt("chat", "Inspect attached context", undefined, undefined, undefined, undefined, undefined, undefined,
      { prepare }, undefined, "steer");
    await vi.waitFor(() => expect(h.requests).toHaveLength(1));
    expect(prepare).toHaveBeenCalledOnce();
    expect(h.requests[0].message).toMatchObject({ type: "AGENT_STEER", prompt: [
      { type: "text", text: "Inspect attached context" }, { type: "text", text: "Saved attachment content" },
    ] });
    h.requests[0].resolve({ type: "AGENT_STEERED", outcome: "delivered", turnId: "A" });
    await vi.waitFor(() => expect(h.queue.get("chat")).toHaveLength(3));
  });

  it("keeps skill metadata in the editable queue but excludes it from the steer request", async () => {
    const h = setup(agentId);
    const segments = [{
      type: "text",
      text: "/review",
      editorSkill: { name: "review", path: "/repo/skills/review/SKILL.md" },
    }];
    h.queue.get("chat")![0].args[5] = segments;
    const steer = h.actions.steerQueued("chat", "B", true);
    await vi.waitFor(() => expect(h.requests).toHaveLength(1));
    expect(h.requests[0].message).toMatchObject({ type: "AGENT_STEER", bubble: { segments: [{ type: "text", text: "/review" }] } });
    expect(JSON.stringify(h.requests[0].message)).not.toContain("editorSkill");
    expect(h.queue.get("chat")![0].args[5]).toEqual(segments);
    h.requests[0].resolve({ type: "AGENT_STEERED", outcome: "delivered", turnId: "A" });
    await steer;
  });
});

describe("undispatched cloud cancellation", () => {
  it.each(["waiting", "failed"])("retains the %s queued opening send as Not sent after Stop without cancelling a native turn", async state => {
    const h = setup("codex", "ready");
    h.context.cloudComputerV2 = true;
    h.store.sessions.chat.cwd = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    h.store.sessions.chat.cloudSendWait = { state, phase: "sending", turnId: "B" };
    h.store.sessions.chat.messages[0].queuedPresentation = "active-turn";
    const original = h.queue.get("chat")![0];
    const attachments = [{ type: "image", data: "synthetic-retained-payload" }];
    original.args.push(undefined, attachments);
    const stop = h.actions.cancel("chat");
    // Always release the old implementation's request, so an intended
    // assertion red cannot leave a timer/transport flight behind.
    for (const request of h.requests) request.resolve({ type: "AGENT_CANCELLED" });
    await stop;
    expect(h.requests).toEqual([]);
    expect(h.store.sessions.chat.messages.map((m: { id: string }) => m.id)).toEqual(["B", "C", "D"]);
    expect(h.queue.get("chat")?.map(row => row.bubbleId)).toEqual(["B", "C", "D"]);
    expect(h.queue.get("chat")![0]).toBe(original);
    expect(h.queue.get("chat")![0].args.at(-1)).toBe(attachments);
    expect(h.store.sessions.chat.cloudSendWait).toMatchObject({ state: "failed", turnId: "B", message: expect.stringContaining("Stopped") });
    expect(h.queue.isPaused("chat")).toBe(true);
    expect(h.context.cloudSendWaitRef.current.cancel).toHaveBeenCalledExactlyOnceWith("chat");
    h.actions.drainNextQueued("chat");
    expect(h.sent).toEqual([]);
  });
});

describe.each(["/personal/project", "/organization/project"])("Local Stop in %s", (cwd) => {
  it("sends a new instruction after the stopped attachment flush releases its claim", async () => {
    const h = setup("claude", "ready");
    h.store.sessions.chat.cwd = cwd;
    h.queue.get("chat")![0]!.args[4] = [{ delivery: "reference" }];
    let resolveAttachment!: (attachment: object) => void;
    h.context.refreshPromptAttachments.mockReturnValueOnce(new Promise<object>((resolve) => {
      resolveAttachment = resolve;
    }));
    h.actions.drainNextQueued("chat");
    expect(h.queue.isSending("chat", "B")).toBe(true);

    await h.actions.cancel("chat");
    h.actions.holdQueue("chat");
    await h.actions.sendPrompt("chat", "After Stop");
    h.actions.releaseQueue("chat");
    expect(h.sent).toEqual([]);

    resolveAttachment({});
    await vi.waitFor(() => expect(h.sent.map((args) => args[1])).toEqual(["After Stop"]));
    expect(h.queue.get("chat")!.map((entry) => entry.bubbleId)).toEqual(["B", "C", "D"]);
  });

  it("does not let a stopped turn's late steer error pause a new instruction", async () => {
    const h = setup("claude");
    h.store.sessions.chat.cwd = cwd;
    const steer = h.actions.steerQueued("chat", "B");
    expect(h.requests).toHaveLength(1);
    await h.actions.cancel("chat");
    await h.actions.sendPrompt("chat", "After Stop");
    await h.finish();
    expect(h.sent).toEqual([]);

    h.requests[0]!.reject(new Error("The old provider disconnected"));
    await steer;
    await vi.waitFor(() => expect(h.sent.map((args) => args[1])).toEqual(["After Stop"]));
    expect(h.queue.get("chat")![0]).toMatchObject({ bubbleId: "B", steerRequest: expect.any(Object) });
  });
});

describe("cloud steering preparation ownership", () => {
  it("cancels a ready cloud preparation even when it has no Waiting presentation", async () => {
    const h = setup("codex", "ready");
    h.context.cloudComputerV2 = true;
    h.store.sessions.chat.cwd = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const stopped = h.actions.cancel("chat");
    expect(h.context.cloudSendWaitRef.current.cancel).toHaveBeenCalledExactlyOnceWith("chat");
    expect(h.queue.isPaused("chat")).toBe(true);
    expect(h.requests).toHaveLength(1);
    h.requests[0]!.resolve({ type: "AGENT_CANCELLED" });
    await stopped;
    expect(h.sent).toEqual([]);
  });

  it.each(["stop", "execution", "workspace", "account"])("does not deliver an attachment prepared after %s changes", async changed => {
    const h = setup("claude");
    h.context.cloudComputerV2 = true;
    h.store.sessions.chat.cwd = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    let release!: (payload: { text: string }) => void;
    const prepare = vi.fn(() => new Promise(resolve => { release = resolve; }));
    await h.actions.sendPrompt("chat", "pending attachment", undefined, undefined, undefined, undefined, undefined, undefined,
      { prepare }, undefined, "steer");
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    if (changed === "stop") {
      h.context.cancelGenerationsRef.current.set("chat", 1);
      h.queue.pause("chat");
    } else if (changed === "execution") h.store.sessions.chat.executionId = "replacement";
    else if (changed === "workspace") h.store.sessions.chat.cwd = "/other";
    else h.context.cloudCatalogGeneration = () => "another-account";
    release({ text: "prepared attachment" });
    await vi.waitFor(() => expect(h.queue.isSending("chat")).toBe(false));
    expect(h.requests).toEqual([]);
    expect(h.queue.get("chat")?.at(-1)?.args[1]).toBe("pending attachment");
    expect(h.store.sessions.chat.messages.at(-1).queuedDelivery).toBeUndefined();
  });
});

describe.each(["/repo", "/organization/repo", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"])(
  "background queue ownership in %s",
  cwd => {
    it.each(["npm run dev -- --port 3000", "pnpm test src/server/router.test.ts", "pnpm build --filter server", undefined])(
      "drains the follow-up while the background command %s remains live", async command => {
      const h = setup("claude", "ready");
      const slot = h.store.sessions.chat;
      slot.cwd = cwd;
      slot.backgroundTasks = [{ taskId: "task", taskType: "local_bash", name: "Background task",
        command, startedAt: 1, updatedAt: 1 }];
      slot.waitingForBackgroundTasks = true;
      slot.backgroundActivity = { state: "idle", startedAt: 1 };

      const cloud = parseCloudWorkspaceKey(cwd);
      if (cloud) {
        const { organizationId, workspaceId } = cloud;
        const sharing = { createdByUserId: organizationId, viewerRole: "creator" as const, readOnly: false,
          canManage: true, following: false, pinned: false, followerIds: [], followerCount: 0 };
        const doc = { id: workspaceId, organizationId, teamId: organizationId, createdBy: organizationId,
          name: "Fixture", placement: "cloud" as const, status: "ready" as const, version: 1,
          createdAt: "2026-09-26T00:00:00Z", updatedAt: "2026-09-26T00:00:00Z", deletedAt: null, error: null,
          capabilities: { canWrite: true, canManage: true, canStart: true, startUnavailableReason: null },
          repository: { forge: "github.com" as const, owner: "example", name: "fixture", revision: "main" },
          generation: { number: 1, architecture: "x86_64" as const,
            resources: { cpuMillicores: 2000, memoryMiB: 4096, storageMiB: 20480 }, observedState: "running" as const, lastObservedAt: null } };

        expect(backgroundBlocksPrompt(slot)).toBe(true);
        acceptCloudWorkspaceDocument({ ...doc, sharing: { ...sharing, teamWriting: true, canExecute: true } });
        expect(backgroundBlocksPrompt(slot)).toBe(true);
        acceptCloudWorkspaceDocument({ ...doc, version: 2, sharing });
      }

      try {
        h.actions.drainNextQueued("chat");
        await Promise.resolve();

        expect(h.sent).toEqual([["chat", "B"]]);
        expect(slot.messages.find((message: { id: string }) => message.id === "B").queued).toBe(false);
        expect(slot.backgroundTasks).toHaveLength(1);
        expect(hasBackgroundAgentWork(slot)).toBe(true);
      } finally {
        if (cloud) clearCloudWorkspaceCatalog();
      }
    });

    it("accepts a new follow-up into the queue while only background work remains", () => {
      expect(lifecycle.shouldQueuePrompt({ status: "ready", hasLocalSend: false,
        hasQueuedSends: false, queueHeld: false, flushing: false, hasBackgroundWork: true })).toBe(true);
    });

    it("keeps follow-ups queued while Claude is requesting action in the background", async () => {
      const h = setup("claude", "ready");
      h.store.sessions.chat.cwd = cwd;
      h.store.sessions.chat.backgroundTasks = [{ taskId: "child", status: "running", description: "Verify changes", startedAt: 1 }];
      h.store.sessions.chat.waitingForBackgroundTasks = true;
      h.store.sessions.chat.backgroundActivity = { state: "requires_action", startedAt: 1 };
      h.actions.drainNextQueued("chat");
      await Promise.resolve();
      expect(h.sent).toEqual([]);
      expect(h.queue.get("chat")?.map(entry => entry.bubbleId)).toEqual(["B", "C", "D"]);

      h.store.sessions.chat.backgroundTasks = [];
      h.store.sessions.chat.waitingForBackgroundTasks = false;
      h.store.sessions.chat.backgroundActivity = null;
      h.actions.drainNextQueued("chat");
      await Promise.resolve();
      expect(h.sent).toEqual([["chat", "B"]]);
    });

    it("holds the queue while the parent is reporting after its last background task exits", async () => {
      const h = setup("claude", "ready");
      h.store.sessions.chat.cwd = cwd;
      h.store.sessions.chat.backgroundTasks = [];
      h.store.sessions.chat.backgroundActivity = { state: "running", startedAt: 1 };
      h.actions.releaseQueue("chat");
      await Promise.resolve();
      expect(h.sent).toEqual([]);
    });

    it("sends an explicit steer immediately while the parent is waiting on background tasks", async () => {
      const h = setup("claude", "ready");
      h.store.sessions.chat.cwd = cwd;
      h.store.sessions.chat.backgroundTasks = [{ taskId: "child", status: "running" }];
      h.store.sessions.chat.waitingForBackgroundTasks = true;
      await h.actions.sendPrompt("chat", "redirect the task", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "steer");
      expect(h.sent).toEqual([["chat", "redirect the task", undefined, undefined, undefined, undefined, undefined]]);
      expect(h.queue.get("chat")?.map(entry => entry.bubbleId)).toEqual(["B", "C", "D"]);
    });
  },
);

describe("cloud Stop acknowledgement", () => {
  it("retains a dispatched unaccepted prompt when Remove is called outside the queue UI", () => {
    const h = setup("codex");
    const slot = h.store.sessions.chat;
    slot.cwd = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    slot.cloudPromptPending = true;
    slot.foregroundTurnId = "pending-command";
    const prompt = { id: "pending-command", kind: "text", role: "user", text: "Keep this prompt", queued: false };
    slot.messages.push(prompt);
    h.actions.removeQueued("chat", prompt.id);
    expect(slot.messages).toContain(prompt);
    expect(slot.cloudPromptPending).toBe(true);
    expect(h.queue.get("chat")?.map(entry => entry.bubbleId)).toEqual(["B", "C", "D"]);
    expect(h.requests).toHaveLength(0);
  });

  it("sends a correlated owned request and a late acknowledgement does not clear a newer turn", async () => {
    const h = setup("codex"); h.store.sessions.chat.cwd = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const pending = h.actions.cancel("chat");
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0].message).toMatchObject({ type: "AGENT_CANCEL", chatId: "chat", id: expect.any(String), executionId: "execution" });
    expect(h.context.bridge.send).not.toHaveBeenCalled();
    h.store.sessions.chat.status = "streaming"; h.store.sessions.chat.activeTurnStartedAt = 100;
    h.requests[0].resolve({ type: "WORKSPACE_RESPONSE", result: { paused: true, conversationId: "chat" } }); await pending;
    expect(h.store.sessions.chat).toMatchObject({ status: "streaming", activeTurnStartedAt: 100 });
  });
});

describe.each(["claude", "codex", "cursor"])(
  "%s queue and Stop workflow",
  (agentId) => {
    it("waits for slow native delivery without pausing or losing the receipt", async () => {
      vi.useFakeTimers();
      const h = setup(agentId);
      const settled = vi.fn();
      const pending = h.actions.steerQueued("chat", "C").then(settled);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(settled).not.toHaveBeenCalled();
      expect(h.queue.isPaused("chat")).toBe(false);
      expect(h.store.sessions.chat.messages.find((m: { id: string }) => m.id === "C"))
        .toMatchObject({ queued: true, queuedDelivery: "sending" });
      // Other follow-ups remain editable/deletable while native delivery waits.
      h.actions.editQueued("chat", "B", { text: "edited B" });
      h.actions.removeQueued("chat", "D");
      await h.actions.steerQueued("chat", "C");
      expect(h.requests).toHaveLength(1);

      h.requests[0]!.resolve({ type: "AGENT_STEERED", outcome: "delivered", turnId: "A" });
      await pending;
      expect(settled).toHaveBeenCalledExactlyOnceWith(true);
      expect(h.store.sessions.chat.messages.find((m: { id: string }) => m.id === "C"))
        .toMatchObject({ queued: false, queuedDelivery: undefined, steeredTurnId: "A" });
      await h.finish();
      expect(h.sent.map(args => args[1])).toEqual(["edited B"]);
    });

    it("restores edit and delete after Stop returns a delayed instruction to the queue", async () => {
      vi.useFakeTimers();
      const h = setup(agentId);
      const pending = h.actions.steerQueued("chat", "C");
      await vi.advanceTimersByTimeAsync(60_000);
      await h.actions.cancel("chat");
      await h.finish();
      h.requests[0]!.resolve({ type: "AGENT_STEERED", outcome: "queued" });
      expect(await pending).toBe(true);
      expect(h.queue.isPaused("chat")).toBe(true);
      expect(h.queue.get("chat")!.map(entry => entry.bubbleId)).toEqual(["B", "C", "D"]);
      expect(h.store.sessions.chat.messages.find((m: { id: string }) => m.id === "C"))
        .toMatchObject({ queued: true, queuedDelivery: undefined });
      h.actions.editQueued("chat", "C", { text: "edited C" });
      expect(h.queue.get("chat")!.find(entry => entry.bubbleId === "C")!.args[1]).toBe("edited C");
      h.actions.removeQueued("chat", "C");
      expect(h.queue.get("chat")!.map(entry => entry.bubbleId)).toEqual(["B", "D"]);
      expect(h.sent).toEqual([]);
    });

    it("does not steer after Stop while a composer mode selection is pending", async () => {
      const h = setup(agentId);
      let confirm!: () => void;
      h.context.awaitComposerMode.mockReturnValue(new Promise<void>((resolve) => { confirm = resolve; }));
      const sending = h.actions.steerQueued("chat", "C");
      expect(h.requests).toHaveLength(0);
      h.actions.cancel("chat");
      confirm();
      expect(await sending).toBe(false);
      expect(h.requests).toHaveLength(0);
      expect(h.queue.get("chat")?.find((entry) => entry.bubbleId === "C")?.steerRequest).toBeUndefined();
    });

    it("keeps a message editable when its composer mode selection fails before delivery", async () => {
      const h = setup(agentId);
      h.context.awaitComposerMode.mockReturnValue(Promise.reject(new Error("mode selection failed")));
      expect(await h.actions.steerQueued("chat", "C")).toBe(false);
      expect(h.requests).toHaveLength(0);
      expect(h.queue.get("chat")?.find((entry) => entry.bubbleId === "C")?.steerRequest).toBeUndefined();
    });

    it("preserves an uncertain original attempt when its receipt retry is rejected", async () => {
      const h = setup(agentId);
      const first = h.actions.steerQueued("chat", "C");
      h.requests[0]!.reject(new Error("reply lost"));
      await first;
      await h.finish();
      h.store.sessions.chat.sessionId = "replacement";
      h.store.sessions.chat.executionId = "replacement";
      const retry = h.actions.steerQueued("chat", "C");
      h.requests[1]!.resolve({ type: "AGENT_ERROR", code: "SESSION_ACCESS_DENIED" });
      await retry;
      expect(h.queue.isPaused("chat")).toBe(true);
      expect(h.store.sessions.chat.messages.find((m: { id: string }) => m.id === "C"))
        .toMatchObject({ queued: true, queuedDelivery: "unconfirmed" });
      h.actions.editQueued("chat", "C", { text: "changed" });
      expect(h.queue.get("chat")!.find(e => e.bubbleId === "C")!.args[1]).toBe("C");
      const again = h.actions.steerQueued("chat", "C");
      expect(h.sent).toEqual([]);
      expect(h.requests[2]!.message).toMatchObject({
        attemptId: h.requests[0]!.message.attemptId,
        sessionId: "execution",
      });
      h.requests[2]!.resolve({ type: "AGENT_STEERED", outcome: "delivered", turnId: "A" });
      await again;
      expect(h.queue.get("chat")!.map(e => e.bubbleId)).not.toContain("C");
    });

    it("keeps a first-attempt admission rejection editable", async () => {
      const h = setup(agentId);
      const first = h.actions.steerQueued("chat", "C");
      h.requests[0]!.resolve({ type: "AGENT_ERROR", code: "SESSION_ACCESS_DENIED" });
      await first;
      expect(h.queue.isPaused("chat")).toBe(true);
      expect(h.queue.get("chat")!.find(e => e.bubbleId === "C")!.steerRequest).toBeUndefined();
      h.actions.editQueued("chat", "C", { text: "changed" });
      expect(h.queue.get("chat")!.find(e => e.bubbleId === "C")!.args[1]).toBe("changed");
    });

    it("never resends an interrupted receipt from a retired execution", async () => {
      const h = setup(agentId);
      const first = h.actions.steerQueued("chat", "C");
      h.requests[0]!.reject(new Error("reply lost"));
      await first;
      await h.finish();
      h.store.sessions.chat.sessionId = "replacement";
      h.store.sessions.chat.executionId = "replacement";
      const retry = h.actions.steerQueued("chat", "C");
      h.requests[1]!.resolve({ type: "AGENT_STEERED", outcome: "interrupted" });
      await retry;
      await h.finish();
      expect(h.sent).toEqual([]);
      expect(h.queue.isPaused("chat")).toBe(true);
      expect(h.queue.get("chat")!.map(e => e.bubbleId)).toEqual(["B", "D"]);
      expect(h.store.sessions.chat.messages.find((m: { id: string }) => m.id === "C"))
        .toMatchObject({ queued: false, steeredTurnId: "A" });
    });

    it("retries an unconfirmed delivery receipt without resolving its files again", async () => {
      const h = setup(agentId);
      const entry = h.queue.get("chat")![0]!;
      entry.args[4] = [{ delivery: "reference" }];
      h.context.refreshPromptAttachments.mockResolvedValue({ bubbleAttachments: entry.args[4] });
      const first = h.actions.steerQueued("chat", "B");
      await vi.waitFor(() => expect(h.requests).toHaveLength(1));
      h.requests[0]!.reject(new Error("reply lost"));
      await first;
      h.context.refreshPromptAttachments.mockRejectedValue(new Error("file since deleted"));
      const retry = h.actions.steerQueued("chat", "B");
      expect(h.requests[1]!.message.attemptId).toBe(h.requests[0]!.message.attemptId);
      h.requests[1]!.resolve({ type: "AGENT_STEERED", outcome: "delivered" });
      await retry;
      expect(h.context.refreshPromptAttachments).toHaveBeenCalledTimes(1);
    });

    it("ignores preparation completion after the queue owner is replaced", async () => {
      const h = setup(agentId, "ready");
      h.queue.get("chat")![0]!.args[4] = [{ delivery: "reference" }];
      let finish!: (payload: object) => void;
      h.context.refreshPromptAttachments.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
      h.actions.drainNextQueued("chat");
      h.queue.delete("chat");
      h.queue.set("chat", [{ bubbleId: "replacement", args: ["chat", "newer instruction"] }]);
      finish({});
      await Promise.resolve();
      await Promise.resolve();
      expect(h.sent).toEqual([]);
      expect(h.queue.get("chat")![0]!.args[1]).toBe("newer instruction");
      expect(h.queue.isPaused("chat")).toBe(false);
    });

    it.each(["drain", "send now", "steer"])("refreshes moved attachment paths before %s", async (action) => {
      const h = setup(agentId, action === "steer" ? "streaming" : "ready");
      const oldPath = ".context/local/attachments/att/file.pdf";
      const newPath = ".context/shared/attachments/att/file.pdf";
      const original = { name: "file.pdf", kind: "file", mimeType: "application/pdf", attachmentId: "att", diskPath: oldPath, delivery: "reference" };
      const entry = h.queue.get("chat")![0]!;
      entry.args = ["chat", "B", "B", [{ type: "text", text: oldPath }], [original], [{ type: "attachment", ...original }]];
      h.context.refreshPromptAttachments.mockResolvedValue({ attachments: [{ type: "text", text: newPath }], bubbleAttachments: [{ ...original, diskPath: newPath }], segments: [{ type: "attachment", ...original, diskPath: newPath }] });
      const pending = action === "drain" ? h.actions.drainNextQueued("chat") : h.actions.steerQueued("chat", "B");
      await vi.waitFor(() => expect(action === "steer" ? h.requests : h.sent).toHaveLength(1));
      if (action === "steer") {
        expect(h.requests[0]!.message.prompt).toEqual([{ type: "text", text: "B" }, { type: "text", text: newPath }]);
        expect(h.requests[0]!.message.bubble).toMatchObject({ attachments: [{ diskPath: newPath }], segments: [{ diskPath: newPath }] });
        h.requests[0]!.resolve({ type: "AGENT_STEERED", outcome: "delivered" });
      } else {
        expect(h.sent[0]![3]).toEqual([{ type: "text", text: newPath }]);
        expect(h.sent[0]![4]).toMatchObject([{ diskPath: newPath }]);
      }
      await pending;
    });

    it.each(["drain", "steer"])("keeps an unavailable attachment queued on %s without sending stale paths", async (action) => {
      const h = setup(agentId, action === "steer" ? "streaming" : "ready");
      h.queue.get("chat")![0]!.args[4] = [{ delivery: "reference" }];
      h.context.refreshPromptAttachments.mockRejectedValue(new Error("The saved attachment is not available"));
      if (action === "drain") h.actions.drainNextQueued("chat");
      else await h.actions.steerQueued("chat", "B");
      await vi.waitFor(() => expect(h.queue.isPaused("chat")).toBe(true));
      expect(h.sent).toEqual([]);
      expect(h.requests).toEqual([]);
      expect(h.queue.get("chat")!.map(e => e.bubbleId)).toEqual(["B", "C", "D"]);
      expect(h.queue.get("chat")![0]!.steerRequest).toBeUndefined();
      expect(h.queue.isSending("chat")).toBe(false);
    });

    it.each(["drain", "steer"])("honors Stop while %s resolves attachments", async (action) => {
      const h = setup(agentId, action === "steer" ? "streaming" : "ready");
      h.queue.get("chat")![0]!.args[4] = [{ delivery: "reference" }];
      let finish!: (payload: object) => void;
      h.context.refreshPromptAttachments.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
      const pending = action === "drain" ? h.actions.drainNextQueued("chat") : h.actions.steerQueued("chat", "B");
      await h.actions.cancel("chat");
      expect(finish).toBeTypeOf("function");
      finish({});
      await pending;
      await Promise.resolve();
      expect(h.sent).toEqual([]);
      expect(h.requests).toEqual([]);
      expect(h.queue.get("chat")![0]!.steerRequest).toBeUndefined();
      expect(h.queue.isPaused("chat")).toBe(true);
    });

    it("preserves editable B/C/D, then sends selected C → edited B → D automatically", async () => {
      const h = setup(agentId);
      await h.actions.cancel("chat");
      expect(h.queue.get("chat")?.map((e) => e.bubbleId)).toEqual([
        "B",
        "C",
        "D",
      ]);
      expect(h.store.sessions.chat.queuePaused).toBe(true);
      h.actions.holdQueue("chat");
      h.actions.editQueued("chat", "B", { text: "edited B" });
      h.actions.releaseQueue("chat");
      await h.finish();
      expect(h.sent).toEqual([]);
      await h.actions.steerQueued("chat", "C");
      expect(h.sent.map((args) => args[1])).toEqual(["C"]);
      expect(h.store.sessions.chat.queuePaused).toBe(false);
      await h.finish();
      await h.finish();
      expect(h.sent.map((args) => args[1])).toEqual(["C", "edited B", "D"]);
    });

    it("honors a selected send while the stopped A is still settling", async () => {
      const h = setup(agentId);
      await h.actions.cancel("chat");
      await h.actions.steerQueued("chat", "C");
      expect(h.sent).toEqual([]);
      await h.finish();
      expect(h.sent.map((args) => args[1])).toEqual(["C"]);
    });

    it("does not resume when a queued steering receipt arrives after Stop", async () => {
      const h = setup(agentId);
      const pending = h.actions.steerQueued("chat", "C");
      expect(h.requests).toHaveLength(1);
      await h.actions.cancel("chat");
      await h.finish();
      h.requests[0]!.resolve({ type: "AGENT_STEERED", outcome: "queued" });
      await pending;
      await Promise.resolve();
      expect(h.sent).toEqual([]);
      expect(h.queue.get("chat")?.map((e) => e.bubbleId)).toEqual([
        "B",
        "C",
        "D",
      ]);
      expect(h.queue.isPaused("chat")).toBe(true);
      expect(
        h.store.sessions.chat.messages.find((m: { id: string }) => m.id === "C")
          .queuedDelivery,
      ).toBeUndefined();
    });

    it("keeps confirmed late delivery attached to stopped A and does not resend it", async () => {
      const h = setup(agentId);
      const pending = h.actions.steerQueued("chat", "C");
      await h.actions.cancel("chat");
      await h.finish();
      h.requests[0]!.resolve({
        type: "AGENT_STEERED",
        outcome: "delivered",
        turnId: "A",
      });
      await pending;
      await Promise.resolve();
      expect(h.sent).toEqual([]);
      expect(h.queue.get("chat")?.map((e) => e.bubbleId)).toEqual(["B", "D"]);
      expect(
        h.store.sessions.chat.messages.find(
          (m: { id: string }) => m.id === "C",
        ),
      ).toMatchObject({ queued: false, steeredTurnId: "A" });
    });

    it("retries a lost acknowledgement using the same attempt, without flushing unknown delivery", async () => {
      const h = setup(agentId);
      const first = h.actions.steerQueued("chat", "C");
      h.requests[0]!.reject(new Error("bridge timeout"));
      await first;
      await h.finish();
      expect(h.sent).toEqual([]);
      const retry = h.actions.steerQueued("chat", "C");
      expect(h.requests[1]!.message.attemptId).toBe(
        h.requests[0]!.message.attemptId,
      );
      h.requests[1]!.resolve({ type: "AGENT_STEERED", outcome: "queued" });
      await retry;
      await Promise.resolve();
      expect(h.sent.map((args) => args[1])).toEqual(["C"]);
    });

    it("ignores a late reply after this chat's queue was replaced", async () => {
      const h = setup(agentId);
      const pending = h.actions.steerQueued("chat", "C");
      h.queue.delete("chat");
      h.queue.set("chat", [{ bubbleId: "new", args: ["chat", "new"] }]);
      h.store.sessions.chat = {
        agentId,
        sessionId: "replacement",
        status: "ready",
        messages: [
          { id: "new", kind: "text", role: "user", queued: true, text: "new" },
        ],
      };
      h.context.sendingChatsRef.current.clear();
      h.requests[0]!.reject(new Error("old transport closed"));
      await pending;
      await Promise.resolve();
      expect(h.queue.isPaused("chat")).toBe(false);
      expect(h.sent).toEqual([]);
      expect(h.queue.get("chat")?.map((e) => e.bubbleId)).toEqual(["new"]);
    });

    it("blocks edits, deletion and duplicate submission while delivery is unconfirmed", async () => {
      const h = setup(agentId);
      const pending = h.actions.steerQueued("chat", "C");
      await h.actions.steerQueued("chat", "C");
      h.actions.editQueued("chat", "C", { text: "changed" });
      h.actions.removeQueued("chat", "C");
      expect(h.requests).toHaveLength(1);
      expect(
        h.queue.get("chat")?.find((e) => e.bubbleId === "C")?.args[1],
      ).toBe("C");
      h.requests[0]!.resolve({ type: "AGENT_STEERED", outcome: "queued" });
      await pending;
    });

    it("sends selected C next when the native provider returns it as a follow-up", async () => {
      const h = setup(agentId);
      const pending = h.actions.steerQueued("chat", "C");
      h.requests[0]!.resolve({ type: "AGENT_STEERED", outcome: "queued" });
      await pending;
      const messages: AgentMessage[] = h.store.sessions.chat.messages;
      expect(messages.filter(message => message.kind === "text" && message.queued).map(message => message.id))
        .toEqual(["C", "B", "D"]);
      await h.finish(); await h.finish(); await h.finish();
      expect(h.sent.map((args) => args[1])).toEqual(["C", "B", "D"]);
    });

  it("can send a preserved message when Stop cancelled session admission", async () => {
      const h = setup(agentId, "idle");
      h.store.sessions.chat.sessionId = null;
      h.store.sessions.chat.executionId = null;
      await h.actions.cancel("chat");
      await h.actions.steerQueued("chat", "C");
      expect(h.sent.map((args) => args[1])).toEqual(["C"]);
      expect(h.queue.get("chat")?.map((e) => e.bubbleId)).toEqual(["B", "D"]);
    });
  },
);


it.each(["codex", "claude"])("keeps an unread Cloud Send now message in the existing paused queue for %s", async agent => {
  const h = setup(agent);
  h.store.sessions.chat.cwd = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  h.context.cloudComputerV2 = true;
  await h.actions.sendPrompt("chat", "Correction", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "steer");
  await vi.waitFor(() => expect(h.requests).toHaveLength(1));
  const id = h.requests[0]!.message.userMessageId;
  const stop = h.actions.cancel("chat");
  expect(h.requests[1]!.message.type).toBe("AGENT_CANCEL");
  h.requests[1]!.resolve({ type: "WORKSPACE_RESPONSE", result: { conversationId: "chat", state: "cancelled" } });
  await stop;
  h.requests[0]!.resolve({ type: "AGENT_STEERED", outcome: "queued" });
  await vi.waitFor(() => expect(h.queue.isSending("chat")).toBe(false));
  const slot = h.store.sessions.chat;
  const rows = queuedTranscriptPresentation(slot.messages, slot);
  expect(rows.visibleMessages.some(m => m.id === id)).toBe(false);
  expect(rows.queuedMessages.filter(m => m.id === id)).toMatchObject([{ text: "Correction", queuedEditable: true }]);
  expect(h.queue.pauseReason("chat")).toBe("stop");
  expect(h.sent).toEqual([]);
});

it.each(["end", "reverse replies", "stop"])("keeps two unread Codex sends in order after %s", async ending => {
  const h = setup("codex");
  const b = h.actions.steerQueued("chat", "B");
  const c = h.actions.steerQueued("chat", "C");
  if (ending === "stop") await h.actions.cancel("chat");
  await h.finish();
  for (const i of ending === "reverse replies" ? [1, 0] : [0, 1]) {
    h.requests[i]!.resolve({ type: "AGENT_STEERED", outcome: "queued" });
    await (i === 0 ? b : c);
  }
  await Promise.resolve();
  if (ending === "stop") {
    expect(h.sent).toEqual([]);
    expect(h.queue.pauseReason("chat")).toBe("stop");
    expect(h.queue.get("chat")?.map(row => row.bubbleId)).toEqual(["B", "C", "D"]);
    expect(h.store.sessions.chat.messages.map((row: AgentMessage) => row.id)).toEqual(["B", "C", "D"]);
  } else {
    await h.finish();
    expect(h.sent.map(args => args[1])).toEqual(["B", "C"]);
  }
});

describe("ARCH receipt-owned optimistic steering", () => {
  it("does not move or rebind an old receipt retry to a newer provider turn", async () => {
    const h = setup("claude");
    const first = h.actions.steerQueued("chat", "C");
    h.requests[0]!.reject(new Error("reply lost"));
    await first;
    h.store.sessions.chat.executionId = "replacement";
    h.store.sessions.chat.sessionId = "replacement";
    h.store.sessions.chat.status = "streaming";
    h.store.sessions.chat.messages.push({ id: "next-turn", kind: "text", role: "user", text: "New turn", createdAt: 20 });
    h.context.activeProviderTurnId = () => "next-turn";
    const before = h.store.sessions.chat.messages.map((message: { id: string }) => message.id);
    const retry = h.actions.steerQueued("chat", "C");
    const pending = h.store.sessions.chat.messages.find((message: { id: string }) => message.id === "C");
    const pendingOrder = h.store.sessions.chat.messages.map((message: { id: string }) => message.id);
    h.requests[1]!.resolve({ type: "AGENT_STEERED", outcome: "delivered", turnId: "A" });
    await retry;
    expect(h.requests[1]!.message).toMatchObject({ attemptId: h.requests[0]!.message.attemptId, executionId: "execution", sessionId: "execution" });
    expect(h.sent).toEqual([]);
    expect(pending.steeredTurnId).not.toBe("next-turn");
    expect(pendingOrder).toEqual(before);
  });

  it.each([
    { agent: "claude", folder: "/personal/project", outcome: "delivered", replaceExecution: false },
    { agent: "codex", folder: "/organization/project", outcome: "interrupted", replaceExecution: true },
    { agent: "cursor", folder: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", outcome: "rejected", replaceExecution: true },
  ])("keeps $agent's original turn and position through a $outcome receipt in $folder", async ({ agent, folder, outcome, replaceExecution }) => {
    const h = setup(agent);
    h.store.sessions.chat.cwd = folder;
    h.context.cloudComputerV2 = isCloudWorkspace(folder);
    const first = h.actions.steerQueued("chat", "C");
    h.requests[0]!.reject(new Error("reply lost"));
    await first;
    if (replaceExecution) {
      h.store.sessions.chat.executionId = "replacement";
      h.store.sessions.chat.sessionId = "replacement";
    }
    h.store.sessions.chat.messages.push({ id: "next-turn", kind: "text", role: "user", text: "Next turn", createdAt: 20 });
    h.context.activeProviderTurnId = () => "next-turn";
    const before = h.store.sessions.chat.messages.map((message: { id: string }) => message.id);
    const retry = h.actions.steerQueued("chat", "C");
    const pending = h.store.sessions.chat.messages.find((message: { id: string }) => message.id === "C");
    const pendingOrder = h.store.sessions.chat.messages.map((message: { id: string }) => message.id);
    h.requests[1]!.resolve(outcome === "rejected"
      ? { type: "AGENT_ERROR", code: "SESSION_ACCESS_DENIED" }
      : { type: "AGENT_STEERED", outcome, turnId: "A" });
    await retry;
    expect(h.requests[1]!.message).toMatchObject({ attemptId: h.requests[0]!.message.attemptId,
      executionId: "execution", sessionId: "execution" });
    expect(h.sent).toEqual([]);
    expect(pending.steeredTurnId).toBe("A");
    expect(pendingOrder).toEqual(before);
    expect(h.store.sessions.chat.messages.map((message: { id: string }) => message.id)).toEqual(before);
    expect(h.store.sessions.chat.messages.find((message: { id: string }) => message.id === "C").steeredTurnId).toBe("A");
    if (outcome === "rejected") {
      expect(h.queue.get("chat")!.find(entry => entry.bubbleId === "C")!.steerRequest).toBeDefined();
      expect(h.queue.isPaused("chat")).toBe(true);
    }
  });
});

describe("reordering queued follow-ups", () => {
  it("moves an entry before another or to the end, and reports no-ops", () => {
    const queue = new SendQueue<{ bubbleId: string }>();
    queue.set("chat", ["B", "C", "D"].map(bubbleId => ({ bubbleId })));
    const order = () => queue.get("chat")!.map(entry => entry.bubbleId);
    expect(queue.move("chat", "D", "B")).toBe(true);
    expect(order()).toEqual(["D", "B", "C"]);
    expect(queue.move("chat", "D", null)).toBe(true);
    expect(order()).toEqual(["B", "C", "D"]);
    expect(queue.move("chat", "B", "C")).toBe(false);
    expect(queue.move("chat", "B", "missing")).toBe(false);
    expect(queue.move("chat", "missing", null)).toBe(false);
    expect(order()).toEqual(["B", "C", "D"]);
  });

  it("sends in the order the user set and keeps the card rows in that order", async () => {
    const h = setup("claude", "streaming");
    expect(h.actions.reorderQueued("chat", "D", "B")).toBe(true);
    expect(h.queue.get("chat")!.map(entry => entry.bubbleId)).toEqual(["D", "B", "C"]);
    expect(h.store.sessions.chat.messages.map((message: { id: string }) => message.id)).toEqual(["D", "B", "C"]);
    await h.finish();
    expect(h.sent.map(args => args[1])).toEqual(["D"]);
  });

  it("never moves a row that is being delivered", () => {
    const h = setup("claude", "streaming");
    h.queue.claim("chat", "C");
    expect(h.actions.reorderQueued("chat", "C", "B")).toBe(false);
    h.queue.release("chat", "C");
    h.queue.get("chat")![2]!.steerRequest = { attemptId: "attempt" };
    expect(h.actions.reorderQueued("chat", "D", "B")).toBe(false);
    expect(h.queue.get("chat")!.map(entry => entry.bubbleId)).toEqual(["B", "C", "D"]);
  });

  it("keeps the new order across a Local restart", async () => {
    const journal = createMemoryLocalQueueJournal();
    const before = setup("claude", "streaming", journal);
    before.context.localQueueReadRef.current.add("chat");
    before.actions.reorderQueued("chat", "D", "B");
    before.actions.saveLocalQueue("chat");
    await vi.waitFor(async () => expect((await journal.read("chat")).entries.map(entry => entry.text)).toEqual(["D", "B", "C"]));
    const after = setup("claude", "ready", journal);
    after.queue.delete("chat");
    after.store.sessions.chat.transcriptState = "resident";
    after.store.sessions.chat.messages = [];
    await after.actions.restoreLocalQueue("chat");
    expect(after.queue.get("chat")?.map(entry => entry.bubbleId)).toEqual(["D", "B", "C"]);
  });
});

describe("Local queued follow-ups across a restart", () => {
  it.each(["codex", "cursor"])("replays paused, restored and cleared %s queues without sending their contents", async agent => {
    const journal = createMemoryLocalQueueJournal();
    const before = setup(agent, "streaming", journal);
    before.context.localQueueReadRef.current.add("chat");
    before.queue.pause("chat", "stop");
    before.actions.saveLocalQueue("chat");
    await vi.waitFor(async () => expect((await journal.read("chat")).entries).toHaveLength(3));
    const h = setup(agent, "ready", journal);
    h.queue.delete("chat");
    h.store.sessions.chat.transcriptState = "resident";
    h.store.sessions.chat.messages = [];
    const send = vi.fn();
    const bridge = h.context.bridge;
    bridge.send = send;
    const ready = vi.fn();
    bridge.on = (_event: string, cb: () => void) => { ready.mockImplementation(cb); };
    let connected = false;
    bridge.supportsEngineCapability = (name: string) => connected && name === "local.chatQueue.v1";
    h.queue.onChange = h.actions.publishQueue;
    replayLocalQueues(bridge, h.context.localQueueReadRef.current, h.queue, h.actions.publishQueue);
    await h.actions.restoreLocalQueue("chat");
    expect(h.queue.isPaused("chat")).toBe(true);
    expect(send).not.toHaveBeenCalled();
    ready(); // An older engine never advertises the capability.
    expect(send).not.toHaveBeenCalled();
    connected = true;
    ready();
    expect(send).toHaveBeenCalledWith({ type: "LOCAL_CHAT_QUEUE_STATE", chatId: "chat", pending: true });
    connected = false;
    h.queue.delete("chat");
    expect(send).toHaveBeenCalledTimes(1);
    connected = true;
    ready();
    expect(send).toHaveBeenLastCalledWith({ type: "LOCAL_CHAT_QUEUE_STATE", chatId: "chat", pending: false });
    bridge.executionIdentity.kind = "cloud";
    ready();
    expect(send).toHaveBeenCalledTimes(2);
    bridge.executionIdentity.kind = "local";
    send.mockImplementation(() => { throw new Error("socket closed"); });
    expect(() => h.actions.publishQueue("chat")).not.toThrow();
    h.actions.saveLocalQueue("chat");
    await vi.waitFor(async () => expect((await journal.read("chat")).entries).toEqual([]));
  });

  const restart = (journal: LocalQueueJournal) => {
    const h = setup("claude", "ready", journal);
    // A fresh renderer: history is resident, nothing is queued in memory.
    h.queue.delete("chat");
    h.store.sessions.chat.transcriptState = "resident";
    h.store.sessions.chat.messages = [{ id: "A", kind: "text", role: "agent", text: "Earlier reply", createdAt: 1 }];
    return h;
  };

  it.each(["delivered", "queued"])("recovers a Codex send across reload and Stop without a new attempt (%s)", async outcome => {
    const journal = createMemoryLocalQueueJournal();
    const before = setup("codex", "streaming", journal);
    before.context.localQueueReadRef.current.add("chat");
    const original = before.actions.steerQueued("chat", "C");
    await before.actions.cancel("chat");
    before.actions.saveLocalQueue("chat");
    await vi.waitFor(async () => expect((await journal.read("chat")).pauseReason).toBe("stop"));
    const after = restart(journal);
    after.store.sessions.chat.agentId = "codex";
    await after.actions.restoreLocalQueue("chat");
    expect(after.requests).toHaveLength(1);
    expect(after.requests[0]!.message).toMatchObject({
      type: "AGENT_STEER", receiptOnly: true, attemptId: before.requests[0]!.message.attemptId, userMessageId: "C", sessionId: "execution",
    });
    const row = () => after.store.sessions.chat.messages.find((m: { id: string }) => m.id === "C");
    expect(row()).toMatchObject({ queued: true, queuedDelivery: "sending" });
    const reply = { type: "AGENT_STEERED", outcome, turnId: "A" };
    after.requests[0]!.resolve(reply);
    before.requests[0]!.resolve(reply);
    await original;
    await vi.waitFor(() => expect(row().queuedDelivery).toBeUndefined());
    expect(row().queued).toBe(outcome === "queued");
    expect(after.queue.get("chat")?.map(entry => entry.bubbleId)).toEqual(outcome === "queued" ? ["B", "C", "D"] : ["B", "D"]);
    expect(after.store.sessions.chat.queuePauseReason).toBe("stop");
    expect(after.sent).toEqual([]);
  });

  it("keeps the files and paused queue when a restarted engine has no Codex receipt", async () => {
    const journal = createMemoryLocalQueueJournal();
    const file = { type: "image", data: "eA==", mimeType: "image/png" } as const;
    await journal.write("chat", [{ bubbleId: "B", text: "Check this", createdAt: 2, attachments: [file],
      steerRequest: { agentId: "codex", attemptId: "saved", sessionId: "old", turnId: "A" } }]);
    const h = restart(journal);
    h.store.sessions.chat.agentId = "codex";
    await h.actions.restoreLocalQueue("chat");
    expect(h.requests[0]!.message).toMatchObject({ receiptOnly: true, attemptId: "saved", sessionId: "old" });
    h.requests[0]!.resolve({ type: "AGENT_STEERED", outcome: "queued" });
    await vi.waitFor(() => expect(h.queue.get("chat")![0].steerRequest).toBeUndefined());
    expect(h.queue.get("chat")![0].args[3]).toEqual([file]);
    expect(h.store.sessions.chat.messages.at(-1)).toMatchObject({ id: "B", queued: true, queuedEditable: true });
    expect(h.queue.pauseReason("chat")).toBe("reload");
    expect(h.sent).toEqual([]);
  });

  it("restores saved follow-ups paused, in order, without sending them", async () => {
    const journal = createMemoryLocalQueueJournal();
    const before = setup("claude", "streaming", journal);
    before.context.localQueueReadRef.current.add("chat");
    before.actions.saveLocalQueue("chat");
    await vi.waitFor(async () => expect((await journal.read("chat")).entries.map(entry => entry.text)).toEqual(["B", "C", "D"]));

    const after = restart(journal);
    await after.actions.restoreLocalQueue("chat");
    expect(after.sent).toEqual([]);
    expect(after.queue.isPaused("chat")).toBe(true);
    expect(after.store.sessions.chat.queuePaused).toBe(true);
    expect(after.queue.get("chat")?.map(entry => entry.bubbleId)).toEqual(["B", "C", "D"]);
    expect(after.store.sessions.chat.messages.map((message: { id: string; queued?: boolean }) => [message.id, !!message.queued]))
      .toEqual([["A", false], ["B", true], ["C", true], ["D", true]]);

    // An explicit send resumes the queue and delivers the first follow-up.
    after.actions.resumeQueue("chat");
    after.actions.drainNextQueued("chat");
    await vi.waitFor(() => expect(after.sent[0]?.[1]).toBe("B"));
  });

  it("brings back why the queue was paused, and says reload for a queue that was still flowing", async () => {
    const journal = createMemoryLocalQueueJournal();
    const before = setup("claude", "streaming", journal);
    before.context.localQueueReadRef.current.add("chat");
    await before.actions.cancel("chat");
    before.actions.saveLocalQueue("chat");
    await vi.waitFor(async () => expect(await journal.read("chat")).toMatchObject({ pauseReason: "stop" }));
    const stopped = restart(journal);
    await stopped.actions.restoreLocalQueue("chat");
    expect(stopped.store.sessions.chat).toMatchObject({ queuePaused: true, queuePauseReason: "stop" });

    const flowing = createMemoryLocalQueueJournal();
    await flowing.write("chat", [{ bubbleId: "saved", createdAt: 1, text: "Saved" }]);
    const reloaded = restart(flowing);
    await reloaded.actions.restoreLocalQueue("chat");
    expect(reloaded.store.sessions.chat).toMatchObject({ queuePaused: true, queuePauseReason: "reload" });
    reloaded.actions.saveLocalQueue("chat");
    await vi.waitFor(async () => expect(await flowing.read("chat")).toMatchObject({ pauseReason: "reload" }));
    reloaded.actions.resumeQueue("chat");
    expect(reloaded.store.sessions.chat.queuePauseReason).toBeUndefined();
    reloaded.actions.saveLocalQueue("chat");
    await vi.waitFor(async () => expect(await flowing.read("chat")).not.toHaveProperty("pauseReason"));
  });

  it("saves the pause and its reason through the queue's change hook, without a manual save", async () => {
    const journal = createMemoryLocalQueueJournal();
    const h = setup("claude", "streaming", journal);
    h.context.localQueueReadRef.current.add("chat");
    h.queue.onChange = chatId => queueMicrotask(() => h.actions.saveLocalQueue(chatId));
    const stop = h.actions.cancel("chat");
    for (const request of h.requests) request.resolve({ type: "AGENT_CANCELLED" });
    await stop;
    await vi.waitFor(async () => expect(await journal.read("chat")).toMatchObject({ pauseReason: "stop", entries: [{ bubbleId: "B" }, { bubbleId: "C" }, { bubbleId: "D" }] }));
    h.actions.resumeQueue("chat");
    await vi.waitFor(async () => expect(await journal.read("chat")).not.toHaveProperty("pauseReason"));
    expect((await journal.read("chat")).entries.map(entry => entry.bubbleId)).toEqual(["B", "C", "D"]);
  });

  it("never brings back an unconfirmed delivery reason, because the uncertain steer is not saved", async () => {
    const journal = createMemoryLocalQueueJournal();
    const before = setup("claude", "streaming", journal);
    before.context.localQueueReadRef.current.add("chat");
    const steer = before.actions.steerQueued("chat", "C");
    before.requests[0]!.reject(new Error("reply lost"));
    await steer;
    expect(before.store.sessions.chat.queuePauseReason).toBe("unconfirmed");
    before.actions.saveLocalQueue("chat");
    await vi.waitFor(async () => expect((await journal.read("chat")).entries.map(entry => entry.bubbleId)).toEqual(["B", "D"]));
    expect(await journal.read("chat")).toMatchObject({ pauseReason: "reload" });
    const after = restart(journal);
    await after.actions.restoreLocalQueue("chat");
    expect(after.store.sessions.chat).toMatchObject({ queuePaused: true, queuePauseReason: "reload" });
  });

  it("keeps a Stop made before the saved queue finished restoring", async () => {
    const journal = createMemoryLocalQueueJournal();
    await journal.write("chat", [{ bubbleId: "saved", createdAt: 1, text: "Saved" }], "send-failed");
    const h = restart(journal);
    h.queue.set("chat", [{ bubbleId: "live", args: ["chat", "Live"] }]);
    h.actions.pauseQueue("chat", "stop");
    await h.actions.restoreLocalQueue("chat");
    expect(h.queue.get("chat")?.map(entry => entry.bubbleId)).toEqual(["live", "saved"]);
    expect(h.store.sessions.chat.queuePauseReason).toBe("stop");
  });

  it("keeps a claimed follow-up saved until it leaves the queue for dispatch", async () => {
    const journal = createMemoryLocalQueueJournal();
    const h = setup("claude", "streaming", journal);
    h.context.localQueueReadRef.current.add("chat");
    // A claim (for example while attachments are re-checked) is not delivery.
    h.queue.claim("chat", "B");
    h.actions.saveLocalQueue("chat");
    await vi.waitFor(async () => expect((await journal.read("chat")).entries.map(entry => entry.bubbleId)).toEqual(["B", "C", "D"]));
    h.queue.set("chat", h.queue.get("chat")!.filter(entry => entry.bubbleId !== "B"));
    h.actions.saveLocalQueue("chat");
    await vi.waitFor(async () => expect((await journal.read("chat")).entries.map(entry => entry.bubbleId)).toEqual(["C", "D"]));
  });

  it("does not overwrite a saved queue before it has been read back", async () => {
    const journal = createMemoryLocalQueueJournal();
    await journal.write("chat", [{ bubbleId: "saved", createdAt: 1, text: "Saved" }]);
    const h = restart(journal);
    h.actions.saveLocalQueue("chat");
    await Promise.resolve();
    expect((await journal.read("chat")).entries.map(entry => entry.bubbleId)).toEqual(["saved"]);
  });

  it("does not save the queue of a deleted chat again when its turn ends late", async () => {
    const journal = createMemoryLocalQueueJournal();
    const h = setup("claude", "streaming", journal);
    h.context.localQueueReadRef.current.add("chat");
    h.context.useWorkspaceStore = { getState: () => ({ chats: [], retiredDraftChatIds: ["chat"] }) };
    h.actions.saveLocalQueue("chat");
    await new Promise(resolve => setTimeout(resolve));
    expect((await journal.read("chat")).entries).toEqual([]);
  });

  it("erases a reset chat's saved follow-ups even when they were never read back", async () => {
    const journal = createMemoryLocalQueueJournal();
    await journal.write("chat", [{ bubbleId: "saved", createdAt: 1, text: "Saved" }]);
    const h = restart(journal);
    h.actions.discardLocalQueue("chat");
    await vi.waitFor(async () => expect(await journal.read("chat")).toEqual({ entries: [] }));
    // A later reopen has nothing to bring back.
    await h.actions.restoreLocalQueue("chat");
    expect(h.queue.get("chat")).toBeUndefined();
  });

  it("keeps cloud chats out of the Local journal", async () => {
    const journal = createMemoryLocalQueueJournal();
    const h = setup("claude", "streaming", journal);
    h.store.sessions.chat.cwd = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    h.context.localQueueReadRef.current.add("chat");
    h.actions.saveLocalQueue("chat");
    await h.actions.restoreLocalQueue("chat");
    await Promise.resolve();
    expect(await journal.read("chat")).toEqual({ entries: [] });
  });
});

// After a restart a Local chat paints its cached window before the engine
// answers. A send typed over that paint shows at once as the active turn and
// waits; it goes out only after the engine's own window is resident.
describe.each(["/personal/repo", "/organization/repo"])("a send over a cached Local transcript in %s", (cwd) => {
  const cached = (journal?: LocalQueueJournal) => {
    const h = setup("claude", "idle", journal);
    h.queue.delete("chat");
    Object.assign(h.store.sessions.chat, {
      cwd, sessionId: null, executionId: null, status: "idle",
      transcriptState: "loading", transcriptPresentation: { source: "cache" },
      messages: [{ id: "A", kind: "text", role: "agent", text: "Earlier reply", createdAt: 1 }],
    });
    Object.assign(h.context, { replayLocalQueues, localQueueSavesRef: { current: new Set() },
      restoreLocalQueueRef: { current: h.actions.restoreLocalQueue } });
    h.context.bridge.on = vi.fn();
    h.context.followQueue();
    return h;
  };

  it("saves an early follow-up alongside older work even while an adopted turn is running", async () => {
    const journal = createMemoryLocalQueueJournal();
    await journal.write("chat", [{ bubbleId: "old", createdAt: 1, text: "Older" }], "turn-failed");
    const h = cached(journal);
    h.store.sessions.chat.status = "streaming";
    await h.actions.sendPrompt("chat", "First");
    Object.assign(h.store.sessions.chat, { transcriptState: "resident", transcriptPresentation: null });
    await h.actions.restoreLocalQueue("chat");
    h.actions.drainAfterTranscript("chat");
    await h.actions.sendPrompt("chat", "Second");
    expect(h.sent).toEqual([]);
    await vi.waitFor(async () => expect(await journal.read("chat")).toMatchObject({
      entries: [{ text: "First" }, { text: "Second" }, { text: "Older" }], pauseReason: "turn-failed",
    }));
    const reopened = cached(journal);
    Object.assign(reopened.store.sessions.chat, { transcriptState: "resident", transcriptPresentation: null });
    await reopened.actions.restoreLocalQueue("chat");
    expect(reopened.queue.get("chat")?.map(entry => entry.args[1])).toEqual(["First", "Second", "Older"]);
    expect(reopened.queue.pauseReason("chat")).toBe("turn-failed");
    await h.finish();
    await vi.waitFor(async () => expect((await journal.read("chat")).entries.map(entry => entry.text)).toEqual(["Second", "Older"]));
    await h.finish();
    expect(h.sent.map(args => args[1])).toEqual(["First", "Second"]);
    expect(h.queue.pauseReason("chat")).toBe("turn-failed");
    await vi.waitFor(async () => expect((await journal.read("chat")).entries.map(entry => entry.text)).toEqual(["Older"]));
  });

  it("dispatches two early sends in order before restoring a saved pause", async () => {
    const journal = createMemoryLocalQueueJournal();
    await journal.write("chat", [{ bubbleId: "old", createdAt: 1, text: "Older" }], "turn-failed");
    const h = cached(journal);
    await h.actions.sendPrompt("chat", "First");
    await h.actions.sendPrompt("chat", "Second");
    Object.assign(h.store.sessions.chat, { transcriptState: "resident", transcriptPresentation: null });
    await h.actions.restoreLocalQueue("chat");
    h.actions.drainAfterTranscript("chat");
    await vi.waitFor(() => expect(h.sent.map(args => args[1])).toEqual(["First"]));
    expect(h.queue.isPaused("chat")).toBe(false);
    await h.finish();
    await vi.waitFor(() => expect(h.sent.map(args => args[1])).toEqual(["First", "Second"]));
    await vi.waitFor(() => expect(h.queue.pauseReason("chat")).toBe("turn-failed"));
    expect(h.queue.get("chat")?.map(entry => entry.bubbleId)).toEqual(["old"]);
  });

  it("shows the prompt at once and sends it once the engine window is resident", async () => {
    const h = cached();
    await h.actions.sendPrompt("chat", "Next step");
    expect(h.sent).toEqual([]);
    const bubble = h.store.sessions.chat.messages.at(-1);
    expect(bubble).toMatchObject({ role: "user", text: "Next step", queued: true, queuedPresentation: "active-turn" });
    expect(h.queue.get("chat")?.map(entry => entry.bubbleId)).toEqual([bubble.id]);

    // Nothing drains it while the rows on screen are still the cached copy.
    h.store.sessions.chat.status = "ready";
    h.actions.drainNextQueued("chat");
    h.actions.drainAfterTranscript("chat");
    expect(h.sent).toEqual([]);

    h.store.sessions.chat.status = "idle";
    Object.assign(h.store.sessions.chat, { transcriptState: "resident", transcriptPresentation: null });
    h.actions.drainAfterTranscript("chat");
    await vi.waitFor(() => expect(h.sent.map(args => args[1])).toEqual(["Next step"]));
    expect(h.dispatches.map(dispatch => dispatch.bubbleId)).toEqual([bubble.id]);
    expect(h.queue.get("chat")).toBeUndefined();
  });

  it("leaves a resident chat's ordinary queue to its own drain", async () => {
    const h = setup("claude", "streaming");
    Object.assign(h.store.sessions.chat, { cwd, transcriptState: "resident" });
    h.actions.drainAfterTranscript("chat");
    await Promise.resolve();
    expect(h.sent).toEqual([]);
    expect(h.queue.get("chat")?.map(entry => entry.bubbleId)).toEqual(["B", "C", "D"]);
  });
});


describe("queue pause reasons", () => {
  const reason = (h: ReturnType<typeof setup>) => h.store.sessions.chat.queuePauseReason;

  it("gives every pause a known reason, including a failed cloud turn and an unconfirmed Local reconnect", () => {
    const calls: Array<{ reasons: string[]; owner: string }> = [];
    const visit = (node: ts.Node, owner: string): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) owner = node.name.text;
      if (ts.isIfStatement(node) && node.expression.getText(ast).includes("ownsRecovery()")) owner = "ownsRecovery";
      if (ts.isCallExpression(node) && node.expression.getText(ast) === "pauseQueue") {
        const arg = node.arguments[1];
        const literals = !arg ? [] : ts.isConditionalExpression(arg) ? [arg.whenTrue, arg.whenFalse] : [arg];
        calls.push({ owner, reasons: literals.map(literal => ts.isStringLiteral(literal) ? literal.text : literal.getText(ast)) });
      }
      ts.forEachChild(node, child => visit(child, owner));
    };
    visit(ast, "");
    const restored = calls.find(call => call.owner === "restoreLocalQueue");
    expect(restored?.reasons).toEqual(['sendQueueRef.current.pauseReason(chatId) ?? saved.pauseReason ?? "reload"']);
    for (const call of calls.filter(call => call !== restored))
      for (const value of call.reasons) expect(QUEUE_PAUSE_REASONS).toContain(value);
    expect(calls.filter(call => call.owner === "settleCloudPromptFailure").map(call => call.reasons)).toEqual([["turn-failed"]]);
    expect(calls.filter(call => call.owner === "ownsRecovery").map(call => call.reasons)).toEqual([["reconnect"]]);
    expect(calls.length).toBeGreaterThanOrEqual(12);
  });

  it.each(["/personal/project", "/organization/project", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"])(
    "says Stop paused it in %s and clears the reason on an explicit send", async folder => {
      const h = setup("claude");
      h.store.sessions.chat.cwd = folder;
      h.context.cloudComputerV2 = isCloudWorkspace(folder);
      const stop = h.actions.cancel("chat");
      for (const request of h.requests) request.resolve({ type: "AGENT_CANCELLED" });
      await stop;
      expect(h.store.sessions.chat).toMatchObject({ queuePaused: true, queuePauseReason: "stop" });
      await h.finish();
      h.actions.resumeQueue("chat");
      expect(h.store.sessions.chat.queuePaused).toBe(false);
      expect(reason(h)).toBeUndefined();
    },
  );

  it("says Stop paused an undispatched cloud send while Not sent still owns the header", async () => {
    const h = setup("codex", "ready");
    h.context.cloudComputerV2 = true;
    h.store.sessions.chat.cwd = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    h.store.sessions.chat.cloudSendWait = { state: "waiting", phase: "sending", turnId: "B" };
    await h.actions.cancel("chat");
    expect(h.store.sessions.chat.cloudSendWait).toMatchObject({ state: "failed" });
    expect(reason(h)).toBe("stop");
  });

  it.each(["drain", "steer"])("says the send failed when %s cannot reach its attachment", async action => {
    const h = setup("claude", action === "steer" ? "streaming" : "ready");
    h.queue.get("chat")![0]!.args[4] = [{ delivery: "reference" }];
    h.context.refreshPromptAttachments.mockRejectedValue(new Error("The saved attachment is not available"));
    if (action === "drain") h.actions.drainNextQueued("chat");
    else await h.actions.steerQueued("chat", "B");
    await vi.waitFor(() => expect(reason(h)).toBe("send-failed"));
    // The message is still queued: the toast's Retry is its Send now.
    const [title, options] = h.context.toast.error.mock.calls.at(-1)!;
    expect(title).toBe("Queued message wasn't sent");
    expect(options.action.label).toBe("Retry");
    const steer = vi.spyOn(h.context.steerQueuedRef, "current");
    options.action.onClick();
    expect(steer).toHaveBeenCalledExactlyOnceWith("chat", "B", true);
  });

  it("says the send failed when the agent refuses a first steering attempt", async () => {
    const h = setup("claude");
    const first = h.actions.steerQueued("chat", "C");
    h.requests[0]!.resolve({ type: "AGENT_ERROR", code: "SESSION_ACCESS_DENIED" });
    await first;
    expect(reason(h)).toBe("send-failed");
  });

  it("says delivery is unconfirmed after a lost reply, an interrupted receipt or a refused receipt retry", async () => {
    const h = setup("claude");
    const first = h.actions.steerQueued("chat", "C");
    h.requests[0]!.reject(new Error("reply lost"));
    await first;
    expect(reason(h)).toBe("unconfirmed");
    await h.finish();
    h.actions.resumeQueue("chat");
    expect(reason(h)).toBeUndefined();
    h.store.sessions.chat.status = "streaming";
    const retry = h.actions.steerQueued("chat", "C");
    h.requests[1]!.resolve({ type: "AGENT_ERROR", code: "SESSION_ACCESS_DENIED" });
    await retry;
    expect(reason(h)).toBe("unconfirmed");

    const interrupted = setup("claude");
    const steer = interrupted.actions.steerQueued("chat", "C");
    interrupted.requests[0]!.resolve({ type: "AGENT_STEERED", outcome: "interrupted", turnId: "A" });
    await steer;
    expect(reason(interrupted)).toBe("unconfirmed");
  });

  it("does not rewrite the session when the same reason pauses it again", async () => {
    const h = setup("claude");
    h.actions.pauseQueue("chat", "stop");
    const patch = vi.spyOn(h.store, "patchSession");
    h.actions.pauseQueue("chat", "stop");
    expect(patch).not.toHaveBeenCalled();
    h.actions.pauseQueue("chat", "send-failed");
    expect(patch).toHaveBeenCalledExactlyOnceWith("chat", { queuePaused: true, queuePauseReason: "send-failed" });
  });
});

describe("remote conversations never use the Local queue or journal", () => {
  const REMOTE = "remote://44444444-4444-4444-8444-444444444444/55555555-5555-4555-8555-555555555555";
  const row = (patch: Partial<ChatThread>): ChatThread => ({ id: "chat", folder: "/repo", agentId: "claude", agentName: "Claude",
    model: null, effort: "medium", permissionMode: "auto", title: "Fixture chat", createdAt: 1, updatedAt: 1, ...patch });
  // Session ownership (an ordinary execution id behind a remote cwd) and
  // stored chat ownership (the row names a remote host) are both remote.
  const owners: Array<[string, (h: ReturnType<typeof setup>) => void]> = [
    ["a remote session cwd", h => { h.store.sessions.chat.cwd = REMOTE; }],
    ["a remote stored folder", () => { useWorkspaceStore.setState({ chats: [row({ folder: REMOTE })] }); }],
    ["a remote stored parent", () => { useWorkspaceStore.setState({ chats: [row({ parentChatId: `${REMOTE}/parent` })] }); }],
  ];
  const originalChats = useWorkspaceStore.getState().chats;
  // The workspace store schedules draft persistence on a renderer timer.
  beforeEach(() => { vi.stubGlobal("window", globalThis); });
  afterEach(() => { useWorkspaceStore.setState({ chats: originalChats }); vi.unstubAllGlobals(); });
  const spyJournal = () => {
    const journal = createMemoryLocalQueueJournal();
    return Object.assign(journal, { write: vi.fn(journal.write.bind(journal)), read: vi.fn(journal.read.bind(journal)) });
  };

  it("publishes queue state only on the Local legs of Local → Host → Local and Local → Cloud → Local", () => {
    const h = setup("codex");
    const send = vi.fn();
    Object.assign(h.context.bridge, { send, supportsEngineCapability: () => true });
    for (const cwd of ["/repo", REMOTE, "/repo", REMOTE.replace("remote:", "cloud:"), "/repo"]) {
      h.store.sessions.chat.cwd = cwd;
      h.actions.publishQueue("chat");
      expect(send).toHaveBeenCalledTimes(cwd === "/repo" ? 1 : 0);
      send.mockClear();
    }
  });

  it.each(owners)("refuses an AGENT_PROMPT send for %s before queueing, journaling or the optimistic bubble", async (_label, own) => {
    const journal = spyJournal(), h = setup("claude", "ready", journal), notify = vi.fn();
    h.context.notifyRemoteUnavailable = notify;
    h.context.localQueueReadRef.current.add("chat");
    own(h);
    const messages = h.store.sessions.chat.messages, queued = h.queue.get("chat");
    await expect(h.actions.sendPrompt("chat", "Remote prompt")).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    await Promise.resolve();
    expect(notify).toHaveBeenCalledExactlyOnceWith("chat");
    expect(h.sent).toEqual([]);
    expect(h.requests).toEqual([]);
    expect(h.context.bridge.send).not.toHaveBeenCalled();
    expect(h.queue.get("chat")).toBe(queued);
    expect(h.store.sessions.chat.messages).toBe(messages);
    expect(h.store.setPendingLocalTurn).not.toHaveBeenCalled();
    expect(journal.write).not.toHaveBeenCalled();
  });

  it.each(owners)("never reads or writes the Local journal for %s", async (_label, own) => {
    const journal = spyJournal(), h = setup("claude", "ready", journal);
    own(h);
    h.context.localQueueReadRef.current.add("chat");
    h.actions.saveLocalQueue("chat");
    h.context.localQueueReadRef.current.delete("chat");
    h.store.sessions.chat.transcriptState = "resident";
    await h.actions.restoreLocalQueue("chat");
    h.actions.discardLocalQueue("chat");
    await Promise.resolve();
    expect(journal.write).not.toHaveBeenCalled();
    expect(journal.read).not.toHaveBeenCalled();
  });

  it.each(owners)("neither steers nor flushes queued content for %s", async (_label, own) => {
    const h = setup("claude", "ready"), notify = vi.fn();
    h.context.notifyRemoteUnavailable = notify;
    own(h);
    expect(await h.actions.steerQueued("chat", "B", true)).toBe(false);
    h.actions.drainNextQueued("chat");
    await Promise.resolve();
    expect(h.sent).toEqual([]);
    expect(h.dispatches).toEqual([]);
    expect(h.requests).toEqual([]);
    expect(h.context.bridge.send).not.toHaveBeenCalled();
    expect(h.queue.isSending("chat", "B")).toBe(false);
    expect(notify).toHaveBeenCalledWith("chat");
  });

  it("still journals the same queue for a Local session (control)", async () => {
    const journal = spyJournal(), h = setup("claude", "ready", journal);
    h.context.localQueueReadRef.current.add("chat");
    useWorkspaceStore.setState({ chats: [row({})] });
    h.actions.saveLocalQueue("chat");
    await vi.waitFor(() => expect(journal.write).toHaveBeenCalledOnce());
  });
});
