import { TranscriptRereads } from "../transcript-rereads";
import { cloudRetryAfterMs, retryableCloudRequest } from "../../../platform/cloud-request-retry";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as drafts from "../composer-live-drafts";
import type { Me } from "../../team/control-plane";
import { cloudWorkspaceAccountAccess } from "../../team/cloud-workspace-account-access";
import { cloudWorkspaceKey, isCloudWorkspace, parseCloudWorkspaceKey, parseCloudScopedId } from "../../../platform/bridge/cloud-workspace-key";
import { isSubmittedComposerDocument, sendClearsChatDraft } from "../composer-submission";
import { deliverReply } from "../chat-selection";
import * as lifecycle from "../session-reload-lifecycle";
import * as retention from "../transcript-retention";
import { BLANK, useSessionsStore } from "../sessions-store";
import { queuedMessagesInSendOrder, QueueHolds, SendQueue } from "../send-queue";
import { CloudSendWait, CloudSendWaitError } from "../cloud-send-wait";
import { CloudSendPreparation } from "../cloud-send-preparation";
import { cloudQueuedPrompt } from "../cloud-queued-prompt";
import { isRecoverable } from "../../../platform/bridge/failure";
import { CloudWorkspaceWakeEndedError } from "../../../state/cloud-workspace-wake";
import { isCloudWorkspaceLifecyclePending } from "../../../state/cloud-workspace-catalog";
import { notifyAgentSendFailure } from "../agent-send-failure-toast";
import { backgroundBlocksPrompt } from "../background-task-state";
import { takeQueuedPromptDispatch, type QueuedPromptDispatch } from "../local-prompt-admission";
import { getFollowUpBehavior } from "../../settings/follow-up-behavior";
import { queuedTranscriptPresentation } from "./helpers/queued-transcript-presentation";
import { QUEUED_EDIT_HANDLERS } from "./helpers/queued-edit-handlers";
import { hasDesignFrameAttachmentSelection } from "../design-frame-selection";
import { providerFollowUpPolicy } from "../composer-submit-action";
import { sessionOptionsBlockSend } from "../session-config-options";
import { acceptsProvisionalLocalSend } from "../local-transcript-presentation";
import { remoteGuardGlobals } from "./remote-guard-harness";
import { appendComposerContent } from "../harness-switch";
import { CHAT_NOTES } from "./helpers/chat-notes";

const encoding = vi.hoisted(() => ({ run: vi.fn() }));
const mocks = vi.hoisted(() => ({ failureToast: vi.fn() }));
vi.mock("../../../shared/ui/primitives/elements/toast", () => ({ toast: { error: mocks.failureToast } }));
vi.mock("../encode-attachments", async original => ({ ...await original<typeof import("../encode-attachments")>(), encodeAttachments: encoding.run }));

const source = readFileSync(new URL("../agent-chat.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("composer.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function callbacks(sourceFile: ts.SourceFile, names: readonly string[]) {
  const declarations: string[] = [];
  function collect(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && names.includes(node.name.text)) declarations.push(`const ${node.getText(sourceFile)};`);
    ts.forEachChild(node, collect);
  }
  collect(sourceFile);
  return ts.transpileModule(declarations.join("\n") + `\nglobalThis.actions = {${names.join(",")}};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
}
const composerCode = callbacks(ast, ["parkComposerTurn", "parkUnreadableTranscriptSend", "releaseSent", "runSend", "handleSend", "drainParkedTurns"]);
let pendingSubmissionEffect: ts.Expression | undefined;
ast.forEachChild(function findPendingSubmissionEffect(node) {
  if (ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect" &&
    node.arguments[0]?.getText(ast).includes('"CONSUME_CHAT_SUBMISSION"')) {
    pendingSubmissionEffect = node.arguments[0];
  }
  node.forEachChild(findPendingSubmissionEffect);
});
if (!pendingSubmissionEffect) throw new Error("Missing pending submission effect");
const pendingSubmissionCode = ts.transpileModule(`(${pendingSubmissionEffect.getText(ast)})();`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const providerSource = readFileSync(new URL("../sessions-provider.tsx", import.meta.url), "utf8");
const providerAst = ts.createSourceFile("provider.tsx", providerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const providerCode = callbacks(providerAst, ["pauseQueue", "resumeQueue", "retryCloudQueuedPrompt", "markQueuedDelivery", "refreshQueuedAttachments", "flushQueuedPrompt", "drainNextQueued",
  "sendPrompt", "beginCloudSendWait", "onItsWay", "removeQueued", "syncQueuedOrder", "reorderQueued", "editQueued", "getQueuedDraft", "holdQueue", "releaseQueue", "hydrateChat"]);

const waits: CloudSendWait[] = [];
beforeEach(() => {
  vi.useFakeTimers(); encoding.run.mockReset().mockResolvedValue({ blocks: [{ type: "text", text: "confirmed-file" }],
    bubbleAttachments: [{ name: "image.png", kind: "image", delivery: "reference", diskPath: ".context/image.png" }], bubbleAttachmentById: new Map(), skipped: [] });
});
afterEach(() => { for (const wait of waits.splice(0)) wait.clear(); vi.useRealTimers(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }

function harness(cloud = true, status = "stopped", resident = true) {
  const folder = cloud ? "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222" : "/local";
  const wake = deferred(), initialize = deferred(), queue = new SendQueue<any>(), flush = new Map<string, QueuedPromptDispatch>();
  const doc = { status, generation: { number: 7 }, capabilities: { canWrite: true }, deletedAt: null, error: null as { message: string } | null };
  const slot: any = { agentId: "codex", cwd: folder, status: "warming", transcriptState: resident ? "resident" : "loading", messages: [], sessionId: null };
  const store = { sessions: { chat: slot } as Record<string, typeof slot>, patchSession: (id: string, patch: object) => Object.assign(store.sessions[id], patch),
    pendingLocalTurns: {} as Record<string, string>,
    setSession: (id: string, value: typeof slot) => { store.sessions[id] = value; },
    setPendingLocalTurn: vi.fn((id: string, turnId: string | null) => {
      if (turnId) store.pendingLocalTurns[id] = turnId; else delete store.pendingLocalTurns[id];
    }), hydrateChatPolicies: vi.fn(async () => {}) };
  const wait = new CloudSendWait(); waits.push(wait);
  const prepare = vi.fn<(chatId: string, wakeIntent?: { id: string }) => Promise<void>>(() => wake.promise), delivered = vi.fn(), toasts = { error: vi.fn(), warning: vi.fn(), info: vi.fn() };
  const failureNotice = vi.fn();
  let cancellation = 0, sequence = 0;
  const sending = new Set<string>();
  const workspace = { chatComposerDrafts: {} as Record<string, { json: object | null }>, chats: [{ id: "chat", folder, agentId: "codex" }], pendingAutoSend: {} as Record<string, number>,
    parkedTurns: {} as Record<string, Array<{ id: string; text: string; attachments: unknown[]; json?: object | null }>> };
  const account = { me: {
    user: { id: "nonstaff-member", email: "fixture@example.test", displayName: null, staffRole: null },
    organizations: [{ id: "11111111-1111-4111-8111-111111111111", slug: "fixture", name: "Fixture organization", logo: null,
      isPersonal: false, role: "member", defaultTeamId: null, workspaceCapabilities: { local: false, cloud: true },
      teamCapabilities: { multiple: false, canCreate: false } }],
    teams: [],
  } as Me | null };
  let connectionStatus = "connected";
  const connectionListeners = new Set<() => void>();
  class WorkspaceRuntimeClient {
    status = "connected";
    statusForWorkspace() { return connectionStatus; }
    onWorkspaceStatusChange(_folder: string, changed: () => void) {
      connectionListeners.add(changed); return () => connectionListeners.delete(changed);
    }
  }
  const connection = (status: string) => { connectionStatus = status; for (const changed of connectionListeners) changed(); };

  const provider: any = { ...lifecycle, ...retention, backgroundBlocksPrompt, takeQueuedPromptDispatch, askForNotifications: vi.fn(), Error, BLANK: {}, useCallback: (fn: unknown) => fn, isCloudWorkspace, parseCloudWorkspaceKey, parseCloudScopedId,
    providerFollowUpPolicy, sessionOptionsBlockSend, queuedMessagesInSendOrder,
    cloudPrompts: { available: () => false, send: vi.fn() }, migrateCloudSends: vi.fn(async () => {}), handOverToCloud: vi.fn(async () => true), cloudHandoffRef: { current: { mayChange: () => false } },
    listAgents: vi.fn(),
    hasCloudWorkspaceAccountAccess: (organizationId: string) => cloudWorkspaceAccountAccess(account.me, organizationId),
    cloudComputerV2: cloud && cloudWorkspaceAccountAccess(account.me), WorkspaceRuntimeClient, bridge: new WorkspaceRuntimeClient(), getStore: () => store, useWorkspaceStore: { getState: () => workspace },
    refreshModelCatalog: vi.fn(), cloudCatalogGeneration: () => 1, cloudWorkspaceDocument: () => doc, prepareForSend: prepare, cloudSendWaitRef: { current: wait },
    subscribeCloudWorkspaces: () => () => {}, cloudWorkspaceStopVersion: () => 0, isCloudWorkspaceLifecyclePending,
    cloudSendPreparationRef: { current: { cancel: vi.fn() } }, beginCloudSendWaitRef: { current: null }, hydrateCloudSendRef: { current: null },
    sendQueueRef: { current: queue }, sendingChatsRef: { current: sending }, queueHeldRef: { current: new QueueHolds() },
    cancelGenerationsRef: { current: new Map() }, flushBubbleRef: { current: flush }, cloudFlushRef: { current: new Map() },
    ensureSessionRef: { current: vi.fn(async () => { await initialize.promise; Object.assign(store.sessions.chat, { status: "ready", sessionId: "replacement-route" }); }) },
    sendPromptRef: { current: (...args: unknown[]) => {
      const dispatch = takeQueuedPromptDispatch(flush, "chat"); provider.cloudFlushRef.current.delete("chat"); delivered(dispatch?.bubbleId, args); sending.add("chat"); store.sessions.chat.status = "streaming";
      store.sessions.chat.messages = store.sessions.chat.messages.map((m: any) => m.id === dispatch?.bubbleId ? { ...m, queued: false } : m);
    } },
    chatComposerEnv: () => undefined, chatEnvDriftKey: () => "", CloudSendWaitError, CloudWorkspaceWakeEndedError, isRecoverable,
    ControlPlaneError: class extends Error {}, performance, Date,
    notifyAgentSendFailure: failureNotice,
    redactLogSecrets: (s: string) => s, crypto: { randomUUID: () => `message-${++sequence}` },
    capUserAppend: (messages: unknown[], message: unknown) => [...messages, message], evictUnretainedTranscripts: vi.fn(),
    hasPromptAttachmentReferences: () => false, refreshPromptAttachments: vi.fn(), toast: toasts, ...CHAT_NOTES, settleSendQueue: vi.fn(), drainAfterTranscript: vi.fn(), acceptsProvisionalLocalSend, persistAuthPrompt: vi.fn(),
    HYDRATE_WINDOW: 100, hydrateInFlightRef: { current: new Map() }, pendingHydratesRef: { current: new Set() },
    transcriptRereadsRef: { current: new TranscriptRereads() }, cloudRetryAfterMs, retryableCloudRequest,
    takeFreshLocalChat: () => false, consumeFreshCloudChat: () => false, localTranscriptCache: { peek: () => null, read: async () => null },
    presentCachedTranscript: vi.fn(), transcriptCacheFor: () => null, canReplaceCloudTranscript: () => true,
    presentKnownEmptyLocalTranscript: () => false, retainMessageReferences: (_current: unknown[], next: unknown[]) => next,
    persistMessageWindow: vi.fn(async () => ({ source: "control-plane", messages: [{ id: "past", kind: "text", role: "user", text: "History" }] })),
    reconcileHistoryMessages: (messages: unknown[]) => messages, messageSnapshotsEqual: (a: unknown[], b: unknown[]) => JSON.stringify(a) === JSON.stringify(b),
    reconcileChatMessages: vi.fn(),
  };
  Object.assign(provider, remoteGuardGlobals(provider));
  vm.runInNewContext(providerCode, provider);
  provider.beginCloudSendWaitRef.current = provider.actions.beginCloudSendWait;
  provider.hydrateCloudSendRef.current = provider.actions.hydrateChat;
  const draft = { displayText: "Inspect this attachment", json: { type: "doc", content: [{ type: "paragraph" }] },
    attachments: [{ id: "image", name: "image.png", kind: "image", mimeType: "image/png", size: 10, data: "", validation: { ok: true } }],
    segments: [{ type: "text", text: "Inspect this attachment" }] };
  let current: any = draft, taken: any, following = false;
  const clear = vi.fn(() => { current = { ...draft, displayText: "", attachments: [], segments: [], json: {} }; });
  const dispatch = vi.fn(), localSend = vi.fn(async () => {}), cloudError = vi.fn();
  const composer: any = { ...lifecycle, beginCloudComposerSend: drafts.beginCloudComposerSend, getFollowUpBehavior, hasDesignFrameAttachmentSelection, chatId: "chat", readOnly: false, cloudComputerV2: cloud, chatThread: workspace.chats[0], workspaceProvisioning: false,
    sleepRules: cloud, cloudWorkspaceKey, sentCloudDraft: vi.fn(),
    session: { transcriptState: resident ? "resident" : "loading", status: "reconnecting", agentId: "codex", startSession: vi.fn(async () => {}),
      sendPrompt: cloud ? (...args: unknown[]) => provider.actions.sendPrompt("chat", ...args.slice(0, 5), undefined, args[5], args[6], args[7], args[8], args[9]) : localSend },
    agentSessions: { getSendGeneration: () => cancellation }, cloudWorkspaceDocument: () => doc, parseCloudWorkspaceKey, isCloudWorkspace,
    cloudQueuedPrompt, redactLogSecrets: (s: string) => s, setCloudSendError: cloudError,
    notifyAgentSendFailure: failureNotice, crypto: provider.crypto, sideChatHandoffFor: async () => "", markSideChatSeedSent: vi.fn(),
    designFrameContext: { capture: () => null }, keptQueuedEdit: undefined, hasPendingTextAttachmentDelivery: () => false, transcriptAttachesRef: { current: new Set() },
    composerAttachmentsReading: () => false, waitForComposerAttachmentReads: vi.fn(async () => {}), waitForPendingTextAttachmentDeliveries: vi.fn(async () => {}),
    useSessionsStore: { getState: () => store }, useWorkspaceStore: { getState: () => workspace }, transcriptParkedChatRef: { current: null },
    serializeComposerState: () => current, sendPastPermission: () => "send", planReview: null, parkedPlanReview: null, setDismissedPlanReview: vi.fn(),
    bareInlineSlashCommand: () => null, sentSlashCommands: [],
    composerLiveRef: { current: { text: "", attachments: [], json: null } }, recallRef: { current: null }, dispatch, recordWorkspaceActivity: vi.fn(), agentsList: null, envForChat: () => ({}),
    setCloudSendPreparing: vi.fn(), setSendPreparing: vi.fn(), encodeComposerAttachments: encoding.run, reportSkippedAttachments: vi.fn(),
    expandMentionsInText: (text: string) => text, browserPickerSelection: null, toMessageSegments: () => draft.segments, isSubmittedComposerDocument, sendClearsChatDraft,
    clearComposer: clear, clearComposerEditor: clear, composerEditor: { isDestroyed: false }, setLiveChatDraft: vi.fn(),
    // What leaves the box and what stays is the editor's, see composer-box-content.test.ts.
    followSent: () => { taken = current; following = true; }, unfollowSent: () => { following = false; },
    takeOutSent: () => { following = false; return current === taken ? (clear(), { left: null }) : { left: current }; }, pendingSendScrollCountRef: { current: 0 }, sendInFlightRef: { current: false }, startCloudSubmitSpan: () => vi.fn(), toast: toasts, ...CHAT_NOTES,
    appendComposerContent, parkedTurnContent: (d: { json?: object | null; attachments: unknown[] }) => ({ json: d.json ?? null, attachments: d.attachments }),
    serializeComposerContent: (content: { json: { text?: string } | null }) => ({ isEmpty: false, displayText: content.json?.text ?? "", json: content.json,
      attachments: [], segments: [{ type: "text", text: content.json?.text ?? "" }] }),
    updateLiveDraftRef: { current: vi.fn() }, setParkedNotSentReason: vi.fn(), canReadCloudWorkspace: () => false,
    MAX_PARKED_TURNS: 20, newParkedTurnId: () => `row-${++sequence}`, parkedDrainingRef: { current: false }, setParkedSendingId: vi.fn(),
  };
  vm.runInNewContext(composerCode, composer);
  return { account, provider, composer, queue, store, prepare, delivered, clear, dispatch, cloudError, toasts, draft, failureNotice, connection,
    send: () => composer.actions.handleSend(), following: () => following, ready: () => { doc.status = "ready"; wake.resolve(); initialize.resolve(); },
    type: (text: string) => { current = { ...draft, displayText: text, json: { text }, attachments: [], segments: [{ type: "text", text }] }; },
    finish: () => { sending.clear(); store.sessions.chat.status = "ready"; provider.actions.drainNextQueued("chat"); },
    stop: () => { cancellation++; provider.cancelGenerationsRef.current.set("chat", cancellation); wait.cancel("chat"); },
  };
}

describe("cloud composer readiness queue", () => {
  it.each([false, true])("finishes a retry after switching away during startup only if still writable (readOnly %s)", async readOnly => {
    const retryAgentTurn = vi.fn(async () => {});
    const prompt = { id: "refused" };
    const context = { chatId: "original", interactive: false, readOnly, agentSessions: {}, dispatch: vi.fn(),
      askAutoFix: vi.fn(), retryAgentTurn, useCallback: (fn: unknown) => fn, prompt };
    await vm.runInNewContext(callbacks(ast, ["retryTurn"]) + "\nactions.retryTurn(prompt, [], false)", context);
    if (readOnly) expect(retryAgentTurn).not.toHaveBeenCalled();
    else expect(retryAgentTurn).toHaveBeenCalledExactlyOnceWith({ chatId: "original", prompt, events: [], newChat: false }, expect.anything());
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])("saves what the box shows once a message is out, but not an earlier one that nobody changed (cloud: %s, shown: %s)", async (cloud, shown) => {
    const h = harness(cloud, "ready"), held = deferred();
    encoding.run.mockImplementation(async () => { await held.promise; return { blocks: [], bubbleAttachments: [], bubbleAttachmentById: new Map(), skipped: [] }; });
    if (cloud) h.composer.session.sendPrompt = async (...args: Array<() => void>) => { await held.promise; args[5]!(); };
    const sending = h.send(); h.ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.composer.setLiveChatDraft).not.toHaveBeenCalled();
    h.type("Fix the login");
    h.composer.recallRef.current = { shown: () => shown };
    held.resolve(); await vi.advanceTimersByTimeAsync(0); await sending;
    const draft = shown ? { text: "", attachments: [], json: null } : { text: "Fix the login", attachments: [], json: { text: "Fix the login" } };
    expect([h.composer.composerLiveRef.current, h.composer.setLiveChatDraft.mock.calls]).toEqual([draft, [["chat", draft]]]);
    expect(h.dispatch.mock.calls.map(([action]) => action).filter(action => /DRAFT/.test(action.type))).toEqual([shown ? { type: "CLEAR_CHAT_DRAFT", chatId: "chat" } : { type: "SET_CHAT_DRAFT", chatId: "chat", draft }]);
  });

  it.each([true, false])("releases the sent draft once when sleep rules are enabled (%s)", async enabled => {
    const h = harness();
    h.composer.sleepRules = enabled;
    await h.send();
    expect(h.composer.sentCloudDraft).toHaveBeenCalledTimes(enabled ? 1 : 0);
    if (enabled) expect(h.composer.sentCloudDraft).toHaveBeenCalledWith(h.composer.chatThread.folder, "chat");
  });

  it("never prepares frame context or sends when the editor is empty", async () => {
    const h = harness(false, "ready");
    h.type(" ");
    h.composer.capabilitiesBridge = {};
    h.composer.designFrameContext.capture = () => ({ workspaceId: "local", directoryId: "design", frame: "welcome.html", intent: "design" });
    h.composer.prepareDesignFrameAttachments = vi.fn(async () => []);
    expect(await h.send()).toBe(false);
    expect(h.composer.prepareDesignFrameAttachments).not.toHaveBeenCalled();
    expect(h.composer.session.sendPrompt).not.toHaveBeenCalled();
    expect(h.toasts.error).not.toHaveBeenCalled();
  });

  it("captures local context before a side chat waits for transcript hydration", async () => {
    const h = harness(false, "ready");
    const loaded = deferred();
    const capture = vi.fn(() => null);
    h.composer.designFrameContext.capture = capture;
    h.composer.sideChatHandoffFor = () => loaded.promise;
    const sending = h.send();
    expect(capture).toHaveBeenCalledOnce();
    loaded.resolve();
    await sending;
  });
  it("submits an outbox-capable Send without waiting for a disconnected bridge or agent admission", async () => {
    const h = harness(true, "ready"), saved = deferred();
    h.connection("disconnected"); h.provider.bridge = null;
    h.provider.cloudPrompts.available = () => true;
    h.provider.cloudPrompts.send.mockImplementation(async (_chat: string, _input: unknown, options: { committed?(): void }) => { await saved.promise; options.committed?.(); });
    const sending = h.send(); await vi.advanceTimersByTimeAsync(0);
    expect(h.provider.cloudPrompts.send).toHaveBeenCalledWith("chat", expect.objectContaining({ text: expect.any(String), cloudQueue: expect.anything() }), expect.objectContaining({ mode: "prompt" }));
    expect(h.clear).not.toHaveBeenCalled(); saved.resolve(); await sending; await vi.advanceTimersByTimeAsync(0);
    expect(h.clear).toHaveBeenCalledOnce(); expect(h.queue.size).toBe(0);
    expect(h.prepare).not.toHaveBeenCalled(); expect(h.provider.ensureSessionRef.current).not.toHaveBeenCalled();
    expect(h.delivered).not.toHaveBeenCalled(); expect(h.store.sessions.chat.cloudSendWait).toBeUndefined();
  });
  it("retains the draft if the durable Send fails before its private commit", async () => {
    const h = harness(true, "ready"); h.provider.cloudPrompts.available = () => true;
    h.provider.cloudPrompts.send.mockRejectedValue(new Error("Private message storage is unavailable"));
    await h.send(); expect(h.clear).not.toHaveBeenCalled(); expect(h.queue.size).toBe(0);
    expect(h.dispatch).not.toHaveBeenCalledWith({ type: "CLEAR_CHAT_DRAFT", chatId: "chat" });
    expect(h.composer.serializeComposerState()).toBe(h.draft);
    expect(h.failureNotice).toHaveBeenCalledOnce(); expect(h.prepare).not.toHaveBeenCalled();
  });
  it("consumes ordinary attachments only on commit and never captures Local Design context in cloud", async () => {
    const h = harness(true, "ready"),
      frame = { workspaceId: "local-source", directoryId: "design", frame: "sign-in/index.html", intent: "code" };
    expect(hasDesignFrameAttachmentSelection(frame)).toBe(true);
    h.composer.designFrameContext.capture = vi.fn(() => frame);
    h.composer.parkedPlanReview = { id: "review" };
    h.provider.cloudPrompts.available = () => true;
    const delivered = h.provider.cloudPrompts.send;
    delivered.mockResolvedValueOnce(undefined);
    await h.send();
    expect(h.composer.serializeComposerState().attachments).toEqual(h.draft.attachments);
    expect(h.composer.setDismissedPlanReview).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalledWith({ type: "CLEAR_CHAT_DRAFT", chatId: "chat" });

    delivered.mockRejectedValueOnce(new Error("Cannot save"));
    await h.send();
    expect(h.composer.serializeComposerState().attachments).toEqual(h.draft.attachments);

    delivered.mockImplementationOnce(async (_chat: string, _input: unknown, options: { committed?(): void }) => options.committed?.());
    await h.send();
    expect(h.composer.designFrameContext.capture).not.toHaveBeenCalled();
    expect(h.composer.setDismissedPlanReview).toHaveBeenCalledExactlyOnceWith("review");
    expect(h.composer.serializeComposerState().attachments).toEqual([]);
    expect(h.dispatch).toHaveBeenCalledWith({ type: "CLEAR_CHAT_DRAFT", chatId: "chat" });
  });
  it.each([false, true])("releases only the committed cloud draft while HTTPS is held (edited during commit=%s)", async edited => {
    const h = harness(true, "ready"), commit = deferred(), https = deferred();
    h.provider.cloudPrompts.available = () => true;
    h.provider.cloudPrompts.send.mockImplementation(async (_chat: string, _input: unknown, options: { committed?(): void; accepted?(): void }) => {
      await commit.promise;
      const row = { id: "saved", kind: "text", role: "user", text: h.draft.displayText };
      h.store.patchSession("chat", { cloudOutbox: { rows: [row], states: {} } });
      options.committed?.();
      await https.promise;
      options.accepted?.();
    });
    let finished = false;
    const sending = h.send().then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.clear).not.toHaveBeenCalled();
    if (edited) h.type("New text while saving");
    commit.resolve(); await vi.advanceTimersByTimeAsync(0);
    try {
      expect(h.store.sessions.chat.cloudOutbox).toMatchObject({ rows: [{ id: "saved" }], states: {} });
      expect(finished).toBe(false);
      if (edited) {
        expect(h.clear).not.toHaveBeenCalled();
        expect(h.dispatch).not.toHaveBeenCalledWith({ type: "CLEAR_CHAT_DRAFT", chatId: "chat" });
        expect(h.composer.serializeComposerState().displayText).toBe("New text while saving");
        const left = { text: "New text while saving", attachments: [], json: { text: "New text while saving" } };
        expect(h.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "SET_CHAT_DRAFT", chatId: "chat", draft: left });
        expect(h.composer.setLiveChatDraft).toHaveBeenCalledWith("chat", left);
        expect(h.composer.composerLiveRef.current).toEqual(left);
      } else {
        expect(h.clear).toHaveBeenCalledOnce();
        expect(h.composer.serializeComposerState().displayText).toBe("");
        expect(h.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "CLEAR_CHAT_DRAFT", chatId: "chat" });
        h.type("Next prompt while HTTPS is pending");
      }
    } finally { https.resolve(); await sending; }
    expect(h.clear).toHaveBeenCalledTimes(edited ? 0 : 1);
    expect(h.composer.serializeComposerState().displayText).toBe(edited ? "New text while saving" : "Next prompt while HTTPS is pending");
  });
  it.each([false, true])("keeps what a Local chat gets while its file is read, as its draft (chat closed meanwhile: %s)", async closed => {
    const h = harness(false, "ready"), read = deferred(), before = { json: { text: "what the closed chat saved" } };
    encoding.run.mockImplementation(async () => { await read.promise; return { blocks: [], bubbleAttachments: [], bubbleAttachmentById: new Map(), skipped: [] }; });
    const sending = h.send(); await vi.advanceTimersByTimeAsync(0);
    h.type("And this one");
    if (closed) {
      h.composer.composerEditor.isDestroyed = true;
      h.composer.composerLiveRef.current = { text: "", attachments: [], json: before.json };
      h.composer.useWorkspaceStore.getState().chatComposerDrafts.chat = before;
    }
    read.resolve(); await sending;
    expect(h.composer.session.sendPrompt).toHaveBeenCalledExactlyOnceWith(h.draft.displayText, h.draft.displayText, ...Array(7).fill(expect.toSatisfy(() => true)));
    const left = { text: "And this one", attachments: [], json: { text: "And this one" } };
    expect(h.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "SET_CHAT_DRAFT", chatId: "chat", draft: left });
    expect(h.composer.setLiveChatDraft).toHaveBeenCalledTimes(closed ? 0 : 1);
  });
  it("leaves a draft alone that another composer of the chat saved while the message went", async () => {
    const h = harness(false, "ready"), read = deferred();
    encoding.run.mockImplementation(async () => { await read.promise; return { blocks: [], bubbleAttachments: [], bubbleAttachmentById: new Map(), skipped: [] }; });
    const sending = h.send(); await vi.advanceTimersByTimeAsync(0);
    h.type("And this one");
    h.composer.composerEditor.isDestroyed = true;
    h.composer.useWorkspaceStore.getState().chatComposerDrafts.chat = { json: { text: "Newer" } };
    read.resolve(); await sending;
    expect(h.composer.session.sendPrompt).toHaveBeenCalledOnce();
    expect(h.dispatch).not.toHaveBeenCalled();
  });
  it.each<[string, boolean, (h: ReturnType<typeof harness>, held: Promise<void>) => void]>([
    ["a Local file can't be read", false, (_h, held) => encoding.run.mockImplementation(async () => { await held; throw new Error("The file is gone."); })],
    ["a Local file isn't taken", false, (_h, held) => encoding.run.mockImplementation(async () => { await held; return { blocks: [], bubbleAttachments: [], bubbleAttachmentById: new Map(), skipped: [{ name: "image.png" }] }; })],
    ["Cloud can't save it", true, (h, held) => { h.composer.session.sendPrompt = async () => { await held; throw new Error("No space is left."); }; }],
  ])("stops following a message that stays in the box (%s)", async (_why, cloud, refuse) => {
    const h = harness(cloud, "ready"), held = deferred();
    refuse(h, held.promise);
    const sending = h.send(); h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.following()).toBe(true);
    held.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect([await sending, h.following()]).toEqual([false, false]);
    expect(h.clear).not.toHaveBeenCalled();
  });
  it.each([false, true])("follows nothing after Enter in an empty box (cloud: %s)", async cloud => {
    const h = harness(cloud, "ready");
    h.type("");
    expect([await h.send(), h.following()]).toEqual([false, false]);
  });
  it("reports a transcript reply committed even when delivery fails afterwards, and keeps the saved draft", async () => {
    const h = harness(true, "ready");
    h.provider.cloudPrompts.available = () => true;
    h.provider.cloudPrompts.send.mockImplementation(async (_chat: string, _input: unknown, options: { committed?(): void }) => {
      const row = { id: "saved", kind: "text", role: "user", text: "> quote\n\nreply" };
      h.store.patchSession("chat", { cloudOutbox: { rows: [row], states: {} } });
      options.committed?.();
      throw new Error("journal write failed");
    });
    // The outbox owns the saved row now: the reply counts as done and closes,
    // so it can't be sent again.
    expect(await deliverReply((onCommitted) => h.composer.actions.handleSend("> quote\n\nreply", { keepDraft: true, onCommitted }))).toBe(true);
    expect(h.dispatch).not.toHaveBeenCalledWith({ type: "CLEAR_CHAT_DRAFT", chatId: "chat" });
    expect(h.clear).not.toHaveBeenCalled();
  });
  it.each([true, false])("consumes a Cloud chat's pending submission only after a commit (committed: %s)", async (committed) => {
    const h = harness(true, "ready");
    const ready = deferred();
    h.provider.cloudPrompts.available = () => true;
    h.provider.cloudPrompts.send.mockImplementation(async (_chat: string, _input: unknown, options: { committed?(): void }) => {
      await ready.promise;
      if (committed) options.committed?.();
      throw new Error(committed ? "delivery failed after commit" : "rejected before commit");
    });
    let sending: Promise<boolean> | undefined;
    vm.runInNewContext(pendingSubmissionCode, {
      ...h.composer, interactive: true, activeChatId: "chat", cloudWorkspaceExists: true,
      pendingSub: { id: "first-turn", text: "Start this chat" },
      handleSend: (...args: unknown[]) => (sending = h.composer.actions.handleSend(...args)),
    });
    const consume = { type: "CONSUME_CHAT_SUBMISSION", id: "first-turn" };
    expect(sending).toBeDefined();
    expect(h.dispatch).not.toHaveBeenCalledWith(consume);
    ready.resolve();
    await sending;
    if (committed) expect(h.dispatch).toHaveBeenCalledWith(consume);
    else expect(h.dispatch).not.toHaveBeenCalledWith(consume);
  });
  it("closes a Local transcript reply only once the session retains it", async () => {
    const h = harness(false, "ready");
    Object.assign(h.store.sessions.chat, { status: "ready" });
    h.composer.session.status = "ready";
    // No bridge yet: the send settles without retaining anything.
    h.composer.session.sendPrompt = vi.fn(async () => {});
    expect(await deliverReply((onCommitted) => h.composer.actions.handleSend("> quote\n\nreply", { keepDraft: true, onCommitted }))).toBe(false);
    h.composer.session.sendPrompt = vi.fn(async (...args: unknown[]) => { (args[5] as () => void)(); });
    expect(await deliverReply((onCommitted) => h.composer.actions.handleSend("> quote\n\nreply", { keepDraft: true, onCommitted }))).toBe(true);
    expect(h.dispatch).not.toHaveBeenCalledWith({ type: "CLEAR_CHAT_DRAFT", chatId: "chat" });
  });
  it("does not report a refused transcript reply as committed", async () => {
    const h = harness(true, "ready");
    h.provider.cloudPrompts.available = () => true;
    h.provider.cloudPrompts.send.mockImplementation(async () => { throw new Error("rejected before saving"); });
    // Nothing was saved, so the reply stays open with its text.
    expect(await deliverReply((onCommitted) => h.composer.actions.handleSend("> quote\n\nreply", { keepDraft: true, onCommitted }))).toBe(false);
  });
  it("keeps a send queued through a 25-second drop, re-adopts its session and delivers once on reconnect", async () => {
    const h = harness(true, "ready");
    Object.assign(h.store.sessions.chat, { status: "ready", sessionId: "old-route" });
    h.connection("disconnected");
    await h.send();
    const id = h.queue.get("chat")![0].bubbleId;
    await vi.advanceTimersByTimeAsync(25_000);
    expect(h.failureNotice).not.toHaveBeenCalled();
    expect(h.queue.get("chat")).toHaveLength(1);
    expect(h.delivered).not.toHaveBeenCalled();
    h.connection("connected"); h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.provider.ensureSessionRef.current).toHaveBeenCalledOnce();
    expect(h.delivered).toHaveBeenCalledOnce();
    expect(h.delivered.mock.calls[0][0]).toBe(id);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.delivered).toHaveBeenCalledOnce(); expect(h.failureNotice).not.toHaveBeenCalled();
  });

  it("pauses the ten-second agent budget across disconnects while retaining connected time", async () => {
    const h = harness(true, "ready"); await h.send();
    await vi.advanceTimersByTimeAsync(3_500);
    h.connection("disconnected"); await vi.advanceTimersByTimeAsync(40_000);
    expect(h.failureNotice).not.toHaveBeenCalled();
    h.connection("connecting"); await vi.advanceTimersByTimeAsync(10_000);
    expect(h.failureNotice).not.toHaveBeenCalled();
    h.connection("connected"); await vi.advanceTimersByTimeAsync(6_499);
    expect(h.failureNotice).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.failureNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "queued_timeout" }));
    expect(h.delivered).not.toHaveBeenCalled();
  });

  it("keeps a disconnected send cancelled by Stop from dispatching on a later reconnect", async () => {
    const h = harness(true, "ready"); h.connection("disconnected"); await h.send();
    await vi.advanceTimersByTimeAsync(25_000);
    h.stop(); h.connection("connected"); h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).not.toHaveBeenCalled(); expect(h.failureNotice).not.toHaveBeenCalled();
    expect(h.queue.get("chat")).toHaveLength(1);
  });

  it.each(["edit", "remove", "delivery"])("does not turn a queued %s into resident history", async action => {
    const h = harness(true, "ready", false);
    useSessionsStore.getState().clearAll();
    useSessionsStore.getState().setSession("chat", { ...BLANK, ...h.store.sessions.chat, transcriptState: "loading" });
    h.provider.getStore = useSessionsStore.getState;
    await h.send();
    const id = h.queue.get("chat")![0].bubbleId;
    if (action === "edit") h.provider.actions.editQueued("chat", id, { text: "Revised prompt" });
    else if (action === "remove") h.provider.actions.removeQueued("chat", id);
    else h.provider.actions.markQueuedDelivery("chat", id, "sending");
    expect(useSessionsStore.getState().sessions.chat.transcriptState).toBe("loading");
    expect(h.delivered).not.toHaveBeenCalled();
  });

  it("gives a replacement queue head its own wait and ignores the removed head's late preparation", async () => {
    const h = harness(true, "ready");
    const oldPreparation = deferred(), nextPreparation = deferred();
    h.prepare.mockImplementationOnce(() => oldPreparation.promise).mockImplementation(() => nextPreparation.promise);
    await h.send();
    const removed = h.queue.get("chat")![0].bubbleId;
    h.type("Next prompt"); await h.send();
    const next = h.queue.get("chat")![1].bubbleId;
    h.provider.actions.removeQueued("chat", removed);
    expect(h.store.sessions.chat.cloudSendWait).toMatchObject({ state: "waiting", turnId: next });
    oldPreparation.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).not.toHaveBeenCalled();
    h.ready(); nextPreparation.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toHaveBeenCalledOnce();
    expect(h.delivered.mock.calls[0][0]).toBe(next);
  });

  it("does not turn an optimistic cloud bubble into history authority in the real session store", async () => {
    const h = harness(true, "ready", false);
    useSessionsStore.getState().clearAll();
    useSessionsStore.getState().setSession("chat", { ...BLANK, ...h.store.sessions.chat, transcriptState: "loading" });
    h.provider.getStore = useSessionsStore.getState;
    await h.send();
    const slot = useSessionsStore.getState().sessions.chat;
    expect(slot.transcriptState).toBe("loading");
    expect(slot.messages).toHaveLength(1);
    expect(slot.activeTurnStartedAt).toBeNull();
    expect(h.delivered).not.toHaveBeenCalled();
  });

  it("dispatches a freshly created cloud chat without reading nonexistent history", async () => {
    const h = harness(true, "ready", false);
    h.provider.consumeFreshCloudChat = () => true;
    h.provider.persistMessageWindow.mockRejectedValue(new Error("command_conflict"));
    await h.send(); h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.store.sessions.chat.transcriptState).toBe("resident");
    expect(h.provider.persistMessageWindow).not.toHaveBeenCalled();
    expect(h.delivered).toHaveBeenCalledOnce();
  });

  it("keeps a pre-dispatch message in the queue without starting a running-turn clock", async () => {
    const h = harness(true, "ready");
    await h.send();
    expect(queuedTranscriptPresentation(h.store.sessions.chat.messages).queuedMessages).toHaveLength(1);
    expect(h.store.pendingLocalTurns.chat).toBeUndefined();
    expect(h.store.sessions.chat.activeTurnStartedAt ?? null).toBeNull();
    expect(h.store.sessions.chat.cloudSendWait).toMatchObject({ state: "waiting", phase: "sending" });
  });

  it.each([false, true])("bounds failed history reads at ten seconds without losing confirmed or optimistic rows (hung=%s)", async hung => {
    const h = harness(true, "ready", false);
    const confirmed = { id: "confirmed", kind: "text", role: "agent", text: "Confirmed answer", createdAt: 1 };
    h.store.sessions.chat.messages = [confirmed];
    h.store.sessions.chat.hasTranscript = true;
    h.provider.persistMessageWindow.mockImplementation(() => hung ? new Promise(() => {}) : Promise.reject(new Error("command_conflict")));
    await h.send(); h.ready(); await vi.advanceTimersByTimeAsync(10_000);
    const slot = h.store.sessions.chat;
    expect(slot.cloudSendWait).toMatchObject({ state: "failed", message: "Couldn't load chat history. Retry to send your message." });
    expect(slot.messages).toContain(confirmed);
    expect(slot.messages.some((row: any) => row.text === h.draft.displayText)).toBe(true);
    expect(h.provider.persistMessageWindow.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(h.provider.persistMessageWindow.mock.calls.length).toBeLessThanOrEqual(5);
    expect(h.failureNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "history_unavailable", onRetry: expect.any(Function) }));
    expect(h.delivered).not.toHaveBeenCalled();
  });

  it("bounds workspace wake at 180 seconds without dispatching a late preparation", async () => {
    const h = harness(); await h.send();
    expect(h.store.sessions.chat.cloudSendWait).toMatchObject({ state: "waiting", phase: "starting-workspace" });
    await vi.advanceTimersByTimeAsync(179_999);
    expect(h.store.sessions.chat.cloudSendWait.state).toBe("waiting");
    expect(h.failureNotice).not.toHaveBeenCalled();
    expect(h.store.sessions.chat.activeTurnStartedAt ?? null).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.store.sessions.chat.cloudSendWait.state).toBe("failed");
    expect(h.failureNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "workspace_start_timeout" }));
    expect(h.queue.get("chat")).toHaveLength(1);
    h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).not.toHaveBeenCalled();
  });

  it("sends a new chat's first message with the chat's agent when nobody has opened the chat since its machine became ready", async () => {
    const h = harness(); Object.assign(h.store.sessions.chat, { agentId: null, status: "idle" });
    await h.send(); h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.failureNotice).not.toHaveBeenCalled();
    expect(h.provider.ensureSessionRef.current).toHaveBeenCalledWith("chat", "codex", expect.objectContaining({ cwd: h.store.sessions.chat.cwd }));
    expect(h.delivered).toHaveBeenCalledOnce();
  });

  it("retains the original wake deadline and display origin through readiness re-entry", async () => {
    const h = harness(); await h.send();
    const startedAt = h.store.sessions.chat.cloudSendWait.startedAt;
    expect(startedAt).toBe(Date.now());
    await vi.advanceTimersByTimeAsync(80_000);
    h.provider.cloudSendWaitRef.current.cancel("chat");
    h.provider.actions.beginCloudSendWait("chat");
    expect(h.store.sessions.chat.cloudSendWait.startedAt).toBe(startedAt);
    await vi.advanceTimersByTimeAsync(99_999);
    expect(h.store.sessions.chat.cloudSendWait.state).toBe("waiting");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.failureNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "workspace_start_timeout" }));
    h.failureNotice.mock.calls[0][0].onRetry();
    expect(h.store.sessions.chat.cloudSendWait).toMatchObject({ state: "waiting", startedAt: Date.now() });
    expect(h.store.sessions.chat.cloudSendWait.startedAt).not.toBe(startedAt);
    h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toHaveBeenCalledOnce();
  });

  it("saves an empty queued editor when its existing frozen additional payload survives, without using a new canvas selection", async () => {
    const h = harness(true, "ready");
    h.type("");
    h.composer.editingQueuedRef = { current: "queued" };
    h.composer.queueSaveInFlightRef = { current: false };
    h.composer.queueEditGenerationRef = { current: 1 };
    h.composer.exitQueuedEdit = vi.fn();
    h.composer.session.editQueued = vi.fn();
    const prepareAdditional = vi.fn(async () => h.draft.attachments);
    h.composer.session.getQueuedDraft = () => ({ prepareAdditional });
    Object.assign(h.composer, { queueSelectedRef: { current: null }, setQueueSelectedId: vi.fn(), dockQueue: [], queuedMessages: [] });
    const saveQueuedEdit = vm.runInNewContext(`${QUEUED_EDIT_HANDLERS}; saveQueuedEdit`, h.composer) as () => Promise<boolean>;
    expect(await saveQueuedEdit()).toBe(true);
    expect(h.composer.session.editQueued).toHaveBeenCalledWith("queued", expect.objectContaining({ cloudQueue: expect.objectContaining({ draft: expect.objectContaining({ prepareAdditional }) }) }));
    expect(prepareAdditional).not.toHaveBeenCalled();
    h.composer.session.editQueued.mockClear();
    h.composer.session.getQueuedDraft = () => undefined;
    expect(await saveQueuedEdit()).toBe(false);
    expect(h.composer.session.editQueued).not.toHaveBeenCalled();
  });

  it.each(["legacy", "grouped"].flatMap(shape => [false, true].map(prepared => ({ shape, prepared }))))("does not persist $shape canvas-only selection while a transcript is unreadable (prepared=$prepared)", async ({ shape, prepared }) => {
    const target = { workspaceId: "local", directoryId: "design", frame: "home.html", intent: "code" };
    const references = shape === "legacy" ? target : [target, { ...target, frame: "pricing.html" }];
    const h = harness(false, "ready", prepared);
    h.composer.workspaceProvisioning = prepared;
    h.composer.session.hydrateChat = vi.fn(async () => {});
    h.composer.serializeComposerState = () => ({ isEmpty: true, displayText: "", attachments: [], json: { type: "doc", content: [] }, segments: [] });
    h.composer.designFrameContext.capture = () => references;
    await h.send();
    const parked = h.dispatch.mock.calls.find(([action]) => action.type === "PARK_TURN")?.[0];
    expect(parked?.turn.designFrame).toBeUndefined();
    if (!prepared) {
      expect(h.dispatch).not.toHaveBeenCalled();
      expect(h.toasts.info).not.toHaveBeenCalled();
    }
  });

  it.each([{ label: "removed", references: null }, { label: "empty group", references: [] }, { label: "invalid group", references: [{}] }])("does not arm empty sends for $label references", async ({ references }) => {
    for (const prepared of [false, true]) {
      const h = harness(false, "ready", prepared);
      h.composer.workspaceProvisioning = prepared;
      h.composer.session.hydrateChat = vi.fn(async () => {});
      h.composer.serializeComposerState = () => ({ isEmpty: true, displayText: "", attachments: [], json: { type: "doc", content: [] }, segments: [] });
      h.composer.designFrameContext.capture = () => references;
      await h.send();
      expect(h.dispatch).not.toHaveBeenCalled();
      expect(h.toasts.info).not.toHaveBeenCalled();
    }
  });

  it("parks text and ordinary attachments without freezing the canvas selection", async () => {
    const h = harness(false, "ready");
    const saved = { workspaceId: "local", directoryId: "design", frame: "home.html", intent: "code" };
    h.composer.workspaceProvisioning = true;
    h.composer.useWorkspaceStore.getState().pendingAutoSend = {};
    h.composer.designFrameContext.capture = () => ({ ...saved, selectionEvent: 7, ownerRevision: 3 });
    await h.send();
    const parked = h.dispatch.mock.calls.find(([action]) => action.type === "PARK_TURN")?.[0];
    expect(parked.turn.text).toBe(h.draft.displayText);
    expect(parked.turn.attachments).toEqual(h.draft.attachments);
    expect(parked.turn.designFrame).toBeUndefined();
  });

  it.each([false, true])("moves a first message sent during setup out of the composer into the queue row (cloud: %s)", async cloud => {
    const h = harness(cloud, "ready");
    h.composer.workspaceProvisioning = true;
    await h.send();
    const actions = h.dispatch.mock.calls.map(([action]) => action);
    expect(actions).toEqual([{ type: "PARK_TURN", chatId: "chat",
      turn: { id: expect.any(String), text: h.draft.displayText, attachments: h.draft.attachments, json: h.draft.json } }]);
    expect(actions.some(action => action.type === "SET_CHAT_DRAFT")).toBe(false);
    // The composer is free for the next message, and nothing was sent yet.
    expect(h.clear).toHaveBeenCalledOnce();
    expect(h.delivered).not.toHaveBeenCalled();
    expect(h.composer.session.startSession).not.toHaveBeenCalled();
  });

  it.each([false, true])("adds a second Send during setup as its own row, never merged into the first (cloud: %s)", async cloud => {
    const h = harness(cloud, "ready");
    h.composer.workspaceProvisioning = true;
    const workspace = h.composer.useWorkspaceStore.getState();
    h.dispatch.mockImplementation((action: { type: string; chatId: string; turn: never }) => {
      if (action.type === "PARK_TURN") {
        workspace.parkedTurns[action.chatId] = [...workspace.parkedTurns[action.chatId] ?? [], action.turn];
        workspace.pendingAutoSend[action.chatId] ??= 1;
      }
    });
    h.type("Fix the flaky upload test");
    await h.send();
    h.type("Also check the retry path");
    await h.send();
    const parks = h.dispatch.mock.calls.map(([action]) => action).filter(action => action.type === "PARK_TURN");
    expect(parks.map(action => action.turn.text)).toEqual(["Fix the flaky upload test", "Also check the retry path"]);
    expect(parks[0].turn.id).not.toBe(parks[1].turn.id);
    expect(parks[1].turn.json).toEqual({ text: "Also check the retry path" });
    expect(workspace.parkedTurns.chat.map((row: { text: string }) => row.text)).toEqual(["Fix the flaky upload test", "Also check the retry path"]);
    expect(h.clear).toHaveBeenCalledTimes(2);
    expect(h.delivered).not.toHaveBeenCalled();
  });

  it.each([false, true])("adds a Send as its own row while waiting rows still need their session, never ahead of them (cloud: %s)", async cloud => {
    const h = harness(cloud, "ready");
    h.composer.useWorkspaceStore.getState().parkedTurns = { chat: [{ id: "a", text: "first", attachments: [], json: { type: "doc", content: [] } }] };
    h.composer.useWorkspaceStore.getState().pendingAutoSend = { chat: 1 };
    h.type("Also check the retry path");
    await h.send();
    expect(h.dispatch.mock.calls.map(([action]) => action)).toEqual([expect.objectContaining({ type: "PARK_TURN",
      turn: expect.objectContaining({ text: "Also check the retry path" }) })]);
    expect(h.delivered).not.toHaveBeenCalled();
    if (!cloud) expect(h.composer.session.sendPrompt).not.toHaveBeenCalled();
    // While the rows go out (their arm consumed), a Send still joins the end.
    h.dispatch.mockClear();
    h.composer.useWorkspaceStore.getState().pendingAutoSend = {};
    h.composer.parkedDrainingRef.current = true;
    h.type("And then this");
    await h.send();
    expect(h.dispatch.mock.calls.map(([action]) => action.type)).toEqual(["PARK_TURN"]);
    // Rows that already failed to send no longer hold the next message back.
    h.dispatch.mockClear();
    h.composer.parkedDrainingRef.current = false;
    h.type("Send this now");
    await h.send();
    expect(h.dispatch.mock.calls.map(([action]) => action.type)).not.toContain("PARK_TURN");
  });

  it.each([false, true])("sends a parked row from the row, not the composer, and keeps the next draft (cloud: %s)", async cloud => {
    const h = harness(cloud, "ready");
    const turn = { id: "a", text: "Fix the flaky upload test", attachments: [], json: { type: "doc" } };
    h.composer.useWorkspaceStore.getState().parkedTurns = { chat: [turn] };
    h.type("Also check the retry path");
    const snapshot = { isEmpty: false, displayText: "Fix the flaky upload test", attachments: [], json: { type: "doc" },
      segments: [{ type: "text", text: "Fix the flaky upload test" }] };
    h.composer.session.sendPrompt = vi.fn(async (...args: unknown[]) => { (args[5] as () => void)(); });
    expect(await h.composer.actions.handleSend(undefined, { parked: { turn, snapshot } }, false)).toBe(true);
    const sent = h.composer.session.sendPrompt.mock.calls[0];
    expect(sent[1]).toBe("Fix the flaky upload test");
    expect(h.clear).not.toHaveBeenCalled();
    const actions = h.dispatch.mock.calls.map(([action]) => action);
    expect(actions).toContainEqual({ type: "CLEAR_PARKED_TURN", chatId: "chat", id: "a" });
    expect(actions.some(action => action.type === "CLEAR_CHAT_DRAFT")).toBe(false);
  });

  it.each([false, true])("sends the waiting rows in order as separate messages, each once, once the chat can run them (cloud: %s)", async cloud => {
    const h = harness(cloud, "ready");
    const workspace = h.composer.useWorkspaceStore.getState();
    const row = (id: string, text: string) => ({ id, text, attachments: [], json: { text } });
    workspace.parkedTurns = { chat: [row("a", "Fix the flaky upload test"), row("b", "Also check the retry path"), row("c", "Then open a pull request")] };
    workspace.pendingAutoSend = { chat: 1 };
    h.dispatch.mockImplementation((action: { type: string; chatId: string; id: string }) => {
      if (action.type === "CONSUME_AUTO_SEND") delete workspace.pendingAutoSend[action.chatId];
      if (action.type === "CLEAR_PARKED_TURN") workspace.parkedTurns[action.chatId] = workspace.parkedTurns[action.chatId].filter((turn: { id: string }) => turn.id !== action.id);
    });
    const sends: Array<{ text: string; behavior: unknown }> = [];
    h.composer.session.sendPrompt = vi.fn(async (...args: unknown[]) => {
      sends.push({ text: args[1] as string, behavior: args[8] });
      (args[5] as (() => void) | undefined)?.();
      (args[9] as (() => void) | undefined)?.();
    });
    h.type("The next draft");
    await h.composer.actions.drainParkedTurns(false);
    // A Send at the same time is not a second drain.
    await h.composer.actions.drainParkedTurns(false);
    expect(sends.map(send => send.text)).toEqual(["Fix the flaky upload test", "Also check the retry path", "Then open a pull request"]);
    // The first starts the session; the rest queue behind it rather than steer.
    expect(sends.slice(1).every(send => send.behavior === "queue")).toBe(true);
    expect(workspace.parkedTurns.chat).toEqual([]);
    expect(workspace.pendingAutoSend).toEqual({});
    expect(h.clear).not.toHaveBeenCalled();
  });

  it("stops at a row that didn't send, keeping it and the rows after it for Retry", async () => {
    const h = harness(false, "ready");
    const workspace = h.composer.useWorkspaceStore.getState();
    const row = (id: string, text: string) => ({ id, text, attachments: [], json: { text } });
    workspace.parkedTurns = { chat: [row("a", "first"), row("b", "second"), row("c", "third")] };
    workspace.pendingAutoSend = { chat: 1 };
    h.dispatch.mockImplementation((action: { type: string; chatId: string; id: string }) => {
      if (action.type === "CONSUME_AUTO_SEND") delete workspace.pendingAutoSend[action.chatId];
      if (action.type === "CLEAR_PARKED_TURN") workspace.parkedTurns[action.chatId] = workspace.parkedTurns[action.chatId].filter((turn: { id: string }) => turn.id !== action.id);
    });
    const sent: string[] = [];
    h.composer.session.sendPrompt = vi.fn(async (...args: unknown[]) => {
      if (args[1] === "second") throw new Error("The agent refused the message");
      sent.push(args[1] as string);
      (args[5] as (() => void) | undefined)?.();
    });
    await h.composer.actions.drainParkedTurns(false);
    expect(sent).toEqual(["first"]);
    expect(workspace.parkedTurns.chat.map((turn: { text: string }) => turn.text)).toEqual(["second", "third"]);
    // Unarmed, so the rows show Not sent with Retry instead of waiting.
    expect(workspace.pendingAutoSend).toEqual({});
  });

  it("waits again, keeping the row, when its parked turn meets setup that has not finished", async () => {
    const h = harness(false, "ready");
    h.composer.workspaceProvisioning = true;
    const turn = { id: "a", text: "Fix the flaky upload test", attachments: [], json: { type: "doc" } };
    h.composer.useWorkspaceStore.getState().parkedTurns = { chat: [turn] };
    const snapshot = { isEmpty: false, displayText: turn.text, attachments: [], json: turn.json, segments: [] };
    await h.composer.actions.handleSend(undefined, { parked: { turn, snapshot } }, false);
    expect(h.dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "REQUEST_AUTO_SEND", chatId: "chat" }]);
    expect(h.clear).not.toHaveBeenCalled();
  });

  it.each(["stopped", "waking", "setting_up", "ready"])("keeps the first cloud prompt in the queue before %s preparation completes", async status => {
    const h = harness(true, status);
    await h.send();
    const bubbleId = h.queue.get("chat")![0].bubbleId;
    const projected = queuedTranscriptPresentation(h.store.sessions.chat.messages);
    expect(projected.visibleMessages).toEqual([]);
    expect(projected.queuedMessages).toEqual([expect.objectContaining({ id: bubbleId, text: h.draft.displayText })]);
    expect(h.delivered).not.toHaveBeenCalled();
    expect(h.store.sessions.chat.cloudSendWait?.state).toBe("waiting");
    h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toHaveBeenCalledExactlyOnceWith(bubbleId, expect.anything());
    expect(queuedTranscriptPresentation(h.store.sessions.chat.messages).visibleMessages).toHaveLength(1);
  });

  it.each(["ready", "busy"])("keeps a queued message while an admitted %s follow-up crosses preparation", async status => {
    const h = harness(true, status);
    Object.assign(h.store.sessions.chat, { status: "ready", sessionId: "admitted" });
    await h.send();
    expect(h.store.sessions.chat.cloudSendWait).toMatchObject({ state: "waiting", phase: "sending" });
    expect(queuedTranscriptPresentation(h.store.sessions.chat.messages).queuedMessages).toEqual([
      expect.objectContaining({ text: h.draft.displayText }),
    ]);
    h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toHaveBeenCalledOnce();
    expect(h.provider.ensureSessionRef.current).not.toHaveBeenCalled();
  });

  it("keeps an explicit queued follow-up behind the unaccepted opening prompt in the queue", async () => {
    const h = harness(); await h.send(); h.type("After this finishes"); await h.send();
    const projected = queuedTranscriptPresentation(h.store.sessions.chat.messages);
    expect(projected.visibleMessages).toHaveLength(0);
    expect(projected.queuedMessages).toEqual([expect.objectContaining({ text: h.draft.displayText }), expect.objectContaining({ text: "After this finishes" })]);
    expect(h.queue.get("chat")).toHaveLength(2);
  });

  it.each(["task", "report", "workflow"])("waits for native background %s work before preparing and delivering a cloud queue", async work => {
    const h = harness(true, "ready");
    Object.assign(h.store.sessions.chat, { status: "ready", sessionId: "admitted" });
    if (work === "task") h.store.sessions.chat.backgroundTasks = [{ taskId: "child", name: "Verify", taskType: "local_bash", startedAt: 1, updatedAt: 1 }];
    else if (work === "report") h.store.sessions.chat.backgroundActivity = { state: "running", startedAt: 1 };
    else h.store.sessions.chat.workflows = [{ taskId: "workflow", status: "running" }];
    h.ready();
    await h.send();
    expect(h.queue.get("chat")).toHaveLength(1);
    expect(h.prepare).not.toHaveBeenCalled();
    expect(h.delivered).not.toHaveBeenCalled();
    Object.assign(h.store.sessions.chat, { backgroundTasks: [], backgroundActivity: { state: "idle", startedAt: 1 }, workflows: [] });
    h.provider.actions.releaseQueue("chat");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toHaveBeenCalledOnce();
    expect(h.queue.get("chat")).toBeUndefined();
  });

  it.each(["cloud", "personal-local", "organization-local"])("forwards the intent through the actual %s preparation callback", async placement => {
    const h = harness(placement === "cloud", "ready");
    class BridgeFixture { openWorkspace = vi.fn(async () => {}); }
    const bridge = new BridgeFixture(), wakeIntent = { id: "prepared-action" };
    const context = { ...h.provider, bridge, cloudComputerV2: true, WorkspaceRuntimeClient: BridgeFixture,
      conversationResetFlightsRef: { current: new Map() },
      canReadCloudWorkspace: () => true, cloudSendPreparationRef: { current: new CloudSendPreparation() } };
    vm.runInNewContext(callbacks(providerAst, ["prepareForSend"]), context);
    for (let attempt = 0; attempt < 3; attempt++) await context.actions.prepareForSend("chat", wakeIntent);
    if (placement === "cloud") {
      expect(bridge.openWorkspace).toHaveBeenCalledTimes(3);
      for (const call of bridge.openWorkspace.mock.calls) expect(call).toEqual([
        parseCloudWorkspaceKey(h.store.sessions.chat.cwd), { signal: expect.anything(), wakeIntent },
      ]);
    } else expect(bridge.openWorkspace).not.toHaveBeenCalled();
  });

  it("retains an upstream preparation's wake intent when accepting the queued message", async () => {
    const h = harness(true, "ready"), wakeIntent = { id: "upstream-action" };
    await h.provider.actions.sendPrompt("chat", "Action", undefined, undefined, undefined, undefined, undefined, undefined, undefined, wakeIntent);
    expect(h.queue.get("chat")![0].wakeIntent).toBe(wakeIntent);
    expect(h.prepare).toHaveBeenCalledExactlyOnceWith("chat", wakeIntent);
  });

  it("keeps an unrecognized slash command's preliminary wake when it becomes a prompt", async () => {
    const h = harness(true, "ready"); h.type("/unknown");
    h.composer.agentSessions.prepareForSend = h.prepare;
    h.composer.openTerminalCommand = () => false;
    h.prepare.mockResolvedValue(undefined);
    await h.send();
    const intent = h.prepare.mock.calls[0][1];
    expect(intent?.id).toEqual(expect.any(String));
    h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toHaveBeenCalledOnce();
    for (const call of h.prepare.mock.calls) expect(call[1]).toBe(intent);
  });

  it("retains one wake intent across bounded settled readiness attempts and final preparation", async () => {
    const h = harness(true, "ready");
    h.prepare.mockResolvedValue(undefined);
    h.provider.ensureSessionRef.current.mockResolvedValue(undefined);
    await h.send(); await vi.advanceTimersByTimeAsync(6_000);
    expect(h.prepare).toHaveBeenCalledTimes(4);
    const intent = h.prepare.mock.calls[0][1];
    expect(intent?.id).toEqual(expect.any(String));
    for (const call of h.prepare.mock.calls) expect(call[1]).toBe(intent);
    Object.assign(h.store.sessions.chat, { status: "ready", sessionId: "admitted" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.delivered).toHaveBeenCalledOnce();
    expect(h.prepare).toHaveBeenCalledTimes(6);
    for (const call of h.prepare.mock.calls) expect(call[1]).toBe(intent);
  });

  it("allocates a wake intent only when a queued row reaches preparation and renews it on explicit retry", async () => {
    const h = harness(true, "ready");
    h.store.sessions.chat.status = "streaming";
    await h.send();
    expect(h.prepare).not.toHaveBeenCalled();
    expect(h.queue.get("chat")![0].wakeIntent).toBeUndefined();
    h.prepare.mockRejectedValueOnce(new CloudWorkspaceWakeEndedError("Cloud workspace was stopped"));
    h.finish(); await vi.advanceTimersByTimeAsync(0);
    const first = h.prepare.mock.calls[0]?.[1];
    expect(first?.id).toEqual(expect.any(String));
    const row = h.queue.get("chat")![0];
    expect(h.queue.isPaused("chat")).toBe(true);
    expect(h.store.sessions.chat).toMatchObject({ queuePaused: true, queuePauseReason: "send-failed", cloudSendWait: { state: "failed" } });
    h.prepare.mockResolvedValue(undefined);
    Object.assign(h.store.sessions.chat, { status: "ready", sessionId: "admitted" });
    h.provider.actions.retryCloudQueuedPrompt("chat", row, 1, h.store.sessions.chat.cwd);
    expect(h.store.sessions.chat.queuePauseReason).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    const retry = h.prepare.mock.calls[1]?.[1];
    expect(retry?.id).toEqual(expect.any(String));
    expect(retry).not.toBe(first);
    expect(h.delivered).toHaveBeenCalledOnce();
  });

  it("does not dispatch cached presentation after wake until authoritative history settles", async () => {
    const h = harness(true, "stopped", false), history = deferred();
    h.store.sessions.chat.messages = [{ id: "cached", kind: "text", role: "agent", text: "Visible cached history" }];
    h.store.sessions.chat.transcriptPresentation = { source: "cache" };
    h.provider.persistMessageWindow.mockImplementationOnce(async () => { await history.promise;
      return { source: "control-plane", messages: [{ id: "past", kind: "text", role: "agent", text: "Verified history" }] }; });
    await h.send(); h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.provider.persistMessageWindow).toHaveBeenCalledOnce();
    expect(h.store.sessions.chat.transcriptState).toBe("loading");
    expect(h.delivered).not.toHaveBeenCalled(); expect(encoding.run).not.toHaveBeenCalled();
    history.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toHaveBeenCalledOnce();
  });
  it.each(["signed-out", "no-entitlement"])("does not prepare or dispatch a cloud send for %s", async reason => {
    const h = harness();
    if (reason === "signed-out") h.account.me = null;
    else h.account.me!.organizations![0].workspaceCapabilities.cloud = false;
    await expect(h.provider.actions.sendPrompt("chat", "Blocked send")).rejects.toThrow("run access");
    expect(h.queue.get("chat")).toBeUndefined();
    expect(h.prepare).not.toHaveBeenCalled();
    expect(h.delivered).not.toHaveBeenCalled();
  });
  it("accepts a nonstaff member cloud send without a rollout preference while wake is pending", async () => {
    const h = harness(); await h.send();
    expect(h.queue.get("chat")).toHaveLength(1); expect(h.clear).toHaveBeenCalledOnce();
    expect(h.provider.actions.getQueuedDraft("chat", h.queue.get("chat")![0].bubbleId).json).toBe(h.draft.json);
    expect(h.store.sessions.chat.cloudSendWait.state).toBe("waiting"); expect(encoding.run).not.toHaveBeenCalled();
    expect(h.store.setPendingLocalTurn).not.toHaveBeenCalled();
    expect(h.delivered).not.toHaveBeenCalled(); expect(h.toasts.error).not.toHaveBeenCalled();
    expect(h.failureNotice).not.toHaveBeenCalled();
  });
  it("shares repeated Enter and preserves rich attachments across wake/engine replacement, submitting once", async () => {
    const h = harness(); await Promise.all([h.send(), h.send()]); const id = h.queue.get("chat")![0].bubbleId;
    h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toHaveBeenCalledExactlyOnceWith(id, expect.arrayContaining(["Inspect this attachment", [{ type: "text", text: "confirmed-file" }]]));
    expect(encoding.run).toHaveBeenCalledOnce(); expect(h.queue.get("chat")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(180_000); expect(h.delivered).toHaveBeenCalledOnce(); expect(h.toasts.error).not.toHaveBeenCalled();
  });
  it("keeps several messages FIFO and accepts editing/removal before readiness", async () => {
    const h = harness(); await h.send(); h.type("Second"); await h.send(); h.type("Remove me"); await h.send();
    const [first, second, third] = h.queue.get("chat")!;
    h.provider.actions.editQueued("chat", first.bubbleId, { text: "Edited", displayText: "Edited" });
    expect(h.queue.get("chat")![0].args[1]).toBe("Edited");
    h.provider.actions.removeQueued("chat", third.bubbleId); h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toHaveBeenCalledExactlyOnceWith(first.bubbleId, expect.arrayContaining(["Edited"]));
    h.finish(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered.mock.calls.map(([id]) => id)).toEqual([first.bubbleId, second.bubbleId]);
    expect(h.toasts.error).not.toHaveBeenCalled();
  });
  it("sends a reordered message first, with one readiness wait for the new head", async () => {
    const h = harness(); await h.send(); h.type("Second"); await h.send(); h.type("Third"); await h.send();
    const [first, second, third] = h.queue.get("chat")!;
    const startedAt = h.store.sessions.chat.cloudSendWait?.startedAt;
    expect(h.provider.actions.reorderQueued("chat", third.bubbleId, first.bubbleId)).toBe(true);
    expect(h.store.sessions.chat.cloudSendWait).toMatchObject({ state: "waiting", turnId: third.bubbleId, startedAt });
    h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toHaveBeenCalledExactlyOnceWith(third.bubbleId, expect.arrayContaining(["Third"]));
    h.finish(); await vi.advanceTimersByTimeAsync(0);
    h.finish(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered.mock.calls.map(([id]) => id)).toEqual([third.bubbleId, first.bubbleId, second.bubbleId]);
    expect(h.toasts.error).not.toHaveBeenCalled();
  });
  it("removing the last message cancels readiness and fences a late upgraded admission", async () => {
    const h = harness(); await h.send(); h.provider.actions.removeQueued("chat", h.queue.get("chat")![0].bubbleId);
    h.ready(); await vi.advanceTimersByTimeAsync(180_000); expect(h.delivered).not.toHaveBeenCalled();
    expect(h.store.sessions.chat.cloudSendWait).toBeUndefined(); expect(h.toasts.error).not.toHaveBeenCalled();
  });
  it("keeps edits and removal authoritative while attachment preparation is pending", async () => {
    const h = harness(); let encoded!: (value: unknown) => void;
    encoding.run.mockImplementationOnce(() => new Promise(resolve => { encoded = resolve; }));
    await h.send(); h.ready(); await vi.advanceTimersByTimeAsync(0);
    const id = h.queue.get("chat")![0].bubbleId;
    const edited = cloudQueuedPrompt({ cwd: h.store.sessions.chat.cwd, chatId: "chat", agentId: "codex",
      text: "Edited files", displayText: "Edited files", snapshot: { ...h.draft, json: { edited: true } } as any });
    h.provider.actions.editQueued("chat", id, edited);
    expect(h.provider.actions.getQueuedDraft("chat", id).json).toEqual({ edited: true });
    encoded({ blocks: [], bubbleAttachments: [], bubbleAttachmentById: new Map(), skipped: [] });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.delivered).toHaveBeenCalledExactlyOnceWith(id, expect.arrayContaining(["Edited files"]));
    expect(h.toasts.error).not.toHaveBeenCalled();
  });
  it("rechecks the queued head after the final readiness boundary", async () => {
    const h = harness(), finalReady = deferred();
    h.prepare.mockImplementationOnce(async () => {}).mockImplementationOnce(() => finalReady.promise).mockImplementation(async () => {});
    await h.send(); h.ready(); await vi.advanceTimersByTimeAsync(0);
    const id = h.queue.get("chat")![0].bubbleId;
    h.provider.actions.removeQueued("chat", id); finalReady.resolve();
    await vi.advanceTimersByTimeAsync(180_000); expect(h.delivered).not.toHaveBeenCalled();
  });
  it("uses the fresh admitted agent's attachment capabilities", async () => {
    const h = harness(); h.store.sessions.chat.initialize = { agentCapabilities: { promptCapabilities: { image: false } } };
    await h.send(); h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(encoding.run).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ supportsImage: false }));
  });
  it("keeps an undispatched row editable across N to N+1 and sends it once without a failure toast", async () => {
    const h = harness(); h.prepare.mockRejectedValueOnce(new Error("Connecting"));
    await h.send(); await vi.advanceTimersByTimeAsync(0);
    const row = h.queue.get("chat")![0], doc = h.provider.cloudWorkspaceDocument();
    doc.generation.number++; doc.status = "provisioning";
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.store.sessions.chat.cloudSendWait.state).toBe("waiting");
    h.provider.actions.editQueued("chat", row.bubbleId, { text: "Replacement", displayText: "Replacement" });
    doc.status = "setting_up"; h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toHaveBeenCalledExactlyOnceWith(row.bubbleId, expect.arrayContaining(["Replacement"]));
    expect(h.failureNotice).not.toHaveBeenCalled();
  });
  it("keeps the rich queued row across a candidate rollback and dispatches once without a toast", async () => {
    const h = harness(); await h.send(); const row = h.queue.get("chat")![0];
    const doc = h.provider.cloudWorkspaceDocument();
    doc.generation.number = 8; doc.status = "provisioning";
    await vi.advanceTimersByTimeAsync(1_000); doc.status = "setting_up";
    await vi.advanceTimersByTimeAsync(1_000);
    doc.generation.number = 7; doc.status = "waking";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.queue.get("chat")![0]).toBe(row);
    expect(h.store.sessions.chat.cloudSendWait.state).toBe("waiting");
    h.provider.actions.editQueued("chat", row.bubbleId, { text: "After rollback", displayText: "After rollback" });
    h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toHaveBeenCalledExactlyOnceWith(row.bubbleId, expect.arrayContaining(["After rollback"]));
    expect(h.failureNotice).not.toHaveBeenCalled(); expect(h.composer.toast.error).not.toHaveBeenCalled();
  });
  it.each(["archived", "deleted", "failed"])("keeps a message queued and reports %s once through the shared toast helper without waking", async status => {
    const h = harness(true, status); await h.send(); await vi.advanceTimersByTimeAsync(0);
    expect(h.store.sessions.chat.cloudSendWait.state).toBe("failed"); expect(h.queue.get("chat")).toHaveLength(1);
    expect(h.prepare).not.toHaveBeenCalled(); expect(h.toasts.error).not.toHaveBeenCalled();
    expect(h.failureNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: "chat", attemptId: h.queue.get("chat")![0].bubbleId,
      reason: status === "failed" ? "workspace_unavailable" : "workspace_archived" }));
  });
  it("keeps a timed-out message editable and uses one shared toast with an explicit retry action", async () => {
    const h = harness(true, "ready"); await h.send(); const id = h.queue.get("chat")![0].bubbleId;
    await vi.advanceTimersByTimeAsync(9_999); expect(h.store.sessions.chat.cloudSendWait.state).toBe("waiting");
    await vi.advanceTimersByTimeAsync(1); expect(h.store.sessions.chat.cloudSendWait).toMatchObject({ state: "failed", message: expect.stringContaining("didn't accept") });
    expect(h.store.pendingLocalTurns.chat).toBeUndefined();
    expect(h.store.sessions.chat.activeTurnStartedAt).toBeNull();
    expect(queuedTranscriptPresentation(h.store.sessions.chat.messages).queuedMessages).toEqual([expect.objectContaining({ id })]);
    expect(h.failureNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: "chat", attemptId: id, reason: "queued_timeout", onRetry: expect.any(Function) }));
    h.provider.actions.editQueued("chat", id, { text: "Retained" });
    expect(h.queue.get("chat")![0].args[1]).toBe("Retained"); h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).not.toHaveBeenCalled(); expect(h.toasts.error).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(180_000); expect(h.failureNotice).toHaveBeenCalledOnce();
  });
  it("keeps the rich draft editable across file preparation and the final wake", async () => {
    const h = harness(), finalReady = deferred();
    h.prepare.mockResolvedValueOnce(undefined).mockImplementationOnce(() => finalReady.promise);
    await h.send(); h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.provider.actions.getQueuedDraft("chat", h.queue.get("chat")![0].bubbleId).json).toBe(h.draft.json);
    finalReady.resolve(); await vi.advanceTimersByTimeAsync(0); expect(h.delivered).toHaveBeenCalledOnce();
  });
  it("keeps waiting through a transient preparation error, then dispatches once", async () => {
    const h = harness(); h.prepare.mockRejectedValueOnce(new Error("Connecting"));
    await h.send(); await vi.advanceTimersByTimeAsync(0);
    expect(h.store.sessions.chat.cloudSendWait.state).toBe("waiting"); h.ready();
    await vi.advanceTimersByTimeAsync(2_000); expect(h.delivered).toHaveBeenCalledOnce(); expect(h.toasts.error).not.toHaveBeenCalled();
  });
  it("retries a timed-out queued message only through an explicit toast action and keeps its identity", async () => {
    const h = harness(true, "ready"); await h.send(); const id = h.queue.get("chat")![0].bubbleId;
    await vi.advanceTimersByTimeAsync(180_000); h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).not.toHaveBeenCalled();
    h.failureNotice.mock.calls[0][0].onRetry(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toHaveBeenCalledExactlyOnceWith(id, expect.anything()); expect(h.failureNotice).toHaveBeenCalledOnce();
  });
  it.each(["removed", "account changed"])("ignores a stale toast retry after its queued owner is %s", async cause => {
    const h = harness(true, "ready"); await h.send(); const id = h.queue.get("chat")![0].bubbleId;
    await vi.advanceTimersByTimeAsync(180_000);
    const retry = h.failureNotice.mock.calls[0][0].onRetry;
    if (cause === "removed") h.provider.actions.removeQueued("chat", id);
    else h.provider.cloudCatalogGeneration = () => 2;
    const calls = h.prepare.mock.calls.length;
    retry(); h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.prepare).toHaveBeenCalledTimes(calls); expect(h.delivered).not.toHaveBeenCalled();
  });
  it.each([30_000, 42_000, 80_000, 150_000])("delivers once after a %i ms wake/replacement inside the bounded start window", async duration => {
    const h = harness(); await h.send(); const id = h.queue.get("chat")![0].bubbleId;
    const doc = h.provider.cloudWorkspaceDocument(); doc.status = "stopping";
    await vi.advanceTimersByTimeAsync(duration / 3);
    doc.generation.number++; doc.status = "provisioning";
    await vi.advanceTimersByTimeAsync(duration / 3); doc.status = "setting_up";
    await vi.advanceTimersByTimeAsync(duration / 3);
    expect(h.store.sessions.chat.cloudSendWait.state).toBe("waiting"); expect(h.failureNotice).not.toHaveBeenCalled();
    h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toHaveBeenCalledExactlyOnceWith(id, expect.anything()); expect(h.failureNotice).not.toHaveBeenCalled();
  });
  it("still allows only ten ready seconds after a 150-second wake", async () => {
    const h = harness(); let changed!: () => void;
    h.provider.subscribeCloudWorkspaces = (listener: () => void) => { changed = listener; return () => {}; };
    h.prepare.mockResolvedValue(undefined);
    await h.send();
    const startedAt = h.store.sessions.chat.cloudSendWait.startedAt;
    await vi.advanceTimersByTimeAsync(150_000);
    h.provider.cloudWorkspaceDocument().status = "ready"; changed();
    expect(h.store.sessions.chat.cloudSendWait).toMatchObject({ state: "waiting", phase: "sending", startedAt });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(h.store.sessions.chat.cloudSendWait.state).toBe("waiting");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.failureNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "queued_timeout" }));
    h.ready(); await vi.advanceTimersByTimeAsync(0); expect(h.delivered).not.toHaveBeenCalled();
  });
  it.each([
    { status: "failed", error: null },
    { status: "error", error: null },
    { status: "setting_up", error: { message: "Setup failed" } },
  ])("reports a terminal CP $status/error immediately while wake preparation is still hung", async update => {
    const h = harness(); let changed!: () => void;
    h.provider.subscribeCloudWorkspaces = (listener: () => void) => { changed = listener; return () => {}; };
    await h.send(); await vi.advanceTimersByTimeAsync(5_000);
    Object.assign(h.provider.cloudWorkspaceDocument(), update); changed();
    expect(h.store.sessions.chat.cloudSendWait.state).toBe("failed");
    expect(h.failureNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "workspace_unavailable",
      error: expect.objectContaining({ message: update.error?.message ?? expect.stringContaining(update.status) }) }));
    h.ready(); await vi.advanceTimersByTimeAsync(0); expect(h.delivered).not.toHaveBeenCalled();
  });
  it("ends an undispatched send immediately when explicit workspace Stop supersedes pending agent admission", async () => {
    const h = harness(true, "ready"); let changed!: () => void;
    h.provider.subscribeCloudWorkspaces = (listener: () => void) => { changed = listener; return () => {}; };
    h.prepare.mockResolvedValue(undefined); await h.send(); await vi.advanceTimersByTimeAsync(0);
    h.provider.cloudWorkspaceStopVersion = () => 1; changed();
    expect(h.failureNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "workspace_stopped" }));
    h.ready(); await vi.advanceTimersByTimeAsync(0); expect(h.delivered).not.toHaveBeenCalled();
  });
  it("keeps a message queued when a later Stop wins without retrying the wake", async () => {
    const h = harness();
    h.prepare.mockRejectedValue(new CloudWorkspaceWakeEndedError("Cloud workspace is stopping. Open it again to retry."));
    await h.send(); await vi.advanceTimersByTimeAsync(5_000);
    expect(h.prepare).toHaveBeenCalledOnce(); expect(h.queue.get("chat")).toHaveLength(1);
    expect(h.store.sessions.chat.cloudSendWait).toMatchObject({ state: "failed", message: expect.stringContaining("stopping") });
    expect(h.delivered).not.toHaveBeenCalled(); expect(h.toasts.error).not.toHaveBeenCalled();
    expect(h.failureNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "workspace_stopped" }));
  });
  it("retains queued content while hydrating cloud history before dispatch", async () => {
    const h = harness(true, "setting_up", false); await h.send(); h.ready(); await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toHaveBeenCalledOnce(); expect(h.store.sessions.chat.messages.map((m: any) => m.id)).toContain("past");
    expect(h.store.sessions.chat.messages.some((m: any) => m.text === h.draft.displayText)).toBe(true);
  });
  it.each(["Personal", "organization"])("keeps %s Local sends on the original pipeline with no cloud wait or deferred encoding", async owner => {
    const h = harness(false); h.composer.cloudComputerV2 = true; h.composer.chatThread.owner = owner; await h.send();
    expect(h.toasts.error).not.toHaveBeenCalled();
    expect(h.prepare).not.toHaveBeenCalled(); expect(h.queue.size).toBe(0); expect(h.store.sessions.chat.cloudSendWait).toBeUndefined();
    expect(h.composer.session.sendPrompt).toHaveBeenCalledOnce(); expect(encoding.run).toHaveBeenCalledOnce(); expect(h.cloudError).not.toHaveBeenCalled();
    expect(h.failureNotice).not.toHaveBeenCalled();
  });
  it("uses the shared failure toast before a cloud row is accepted and preserves the editor draft", async () => {
    mocks.failureToast.mockClear();
    const h = harness(); h.composer.session.sendPrompt = vi.fn(async () => { throw new Error("Admission unavailable"); });
    h.failureNotice.mockImplementation(notifyAgentSendFailure);
    await h.send();
    expect(h.clear).not.toHaveBeenCalled(); expect(h.queue.size).toBe(0);
    expect(h.failureNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: "chat", attemptId: expect.stringContaining("send-"),
      error: expect.objectContaining({ message: "Admission unavailable" }) }));
    expect(h.toasts.error).not.toHaveBeenCalled();
    expect(mocks.failureToast).toHaveBeenCalledExactlyOnceWith("Message wasn't sent", expect.objectContaining({
      description: "Review the conversation before retrying.",
    }));
  });
  it.each(["Personal", "organization"])("preserves the existing %s Local send-error toast and draft", async owner => {
    const h = harness(false); h.composer.cloudComputerV2 = true; h.composer.chatThread.owner = owner;
    h.composer.serializeComposerState = () => { throw new Error("Editor unavailable"); };
    await h.send();
    expect(h.clear).not.toHaveBeenCalled(); expect(h.failureNotice).not.toHaveBeenCalled();
    expect(h.toasts.error).toHaveBeenCalledExactlyOnceWith("Message wasn't sent", expect.anything());
  });
  it("offers Retry on a Local send error while the message is still in the composer", async () => {
    const h = harness(false);
    h.composer.sideChatHandoffFor = async () => { throw new Error("The agent is not installed."); };
    h.composer.submitRef = { current: vi.fn() };
    await h.send();
    expect(h.clear).not.toHaveBeenCalled();
    const [title, options] = h.toasts.error.mock.calls[0]!;
    expect(title).toBe("Message wasn't sent");
    expect(options).toMatchObject({ description: expect.stringContaining("The agent is not installed."), action: { label: "Retry" } });
    options.action.onClick();
    expect(h.composer.submitRef.current).toHaveBeenCalledOnce();
  });
  it("keeps readiness failures out of generic agent toasts for every placement", () => {
    const effects: string[] = [];
    function collect(node: ts.Node) {
      if (ts.isBlock(node)) {
        const index = node.statements.findIndex(statement => ts.isVariableStatement(statement) &&
          statement.declarationList.declarations.some(declaration => /^lastError.*Ref$/.test(declaration.name.getText(ast))));
        if (index >= 0) effects.push(node.statements.slice(index, index + 2).map(statement => statement.getText(ast)).join("\n"));
      }
      ts.forEachChild(node, collect);
    }
    collect(ast);
    expect(effects).toHaveLength(1);
    expect(effects[0]).toContain("useEffect");
    expect(effects[0]).toContain("invalidateCloudAgentRegistry");
    const code = ts.transpileModule(`(() => { ${effects[0]!} })();`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    for (const folder of ["cloud://fixture", "/local/personal", "/organization/local"]) {
      const refs: Array<{ current: unknown }> = [];
      let cursor = 0;
      const toast = { error: vi.fn() }, env = { interactive: true, cloudComputerV2: true, isCloudWorkspace,
        chatThread: { folder }, session: { status: "warming", agentId: "codex", cloudSendWait: { state: "waiting" } },
        isErrorState: false, cloudCatalogGeneration: () => 1,
        useRef: (initial: unknown) => refs[cursor++] ?? (refs[cursor - 1] = { current: initial }),
        useEffect: (run: () => void) => run(), isTransportShaped: () => false, agentSessions: {}, toast, chatId: "chat" };
      vm.runInNewContext(code, env);
      // Observe a new failure, not a historical failed snapshot on mount.
      env.session.status = "failed";
      env.isErrorState = true;
      cursor = 0;
      vm.runInNewContext(code, env);
      expect(toast.error).not.toHaveBeenCalled();
    }
  });
});

it("captures Cloud Design context before handoff and supplies it to the Cloud queue", async () => {
  const h = harness(true, "ready");
  const prepare = vi.fn(async () => []);
  const capture = vi.fn(() => prepare);
  h.composer.designFrameContext.captureCloud = capture;
  h.composer.cloudQueuedPrompt = vi.fn(cloudQueuedPrompt);
  let atHandoff = false;
  h.composer.sideChatHandoffFor = async () => { atHandoff = capture.mock.calls.length === 1; return ""; };
  await h.send();
  expect(atHandoff).toBe(true);
  expect(h.composer.cloudQueuedPrompt.mock.calls[0]?.[0].prepareAdditional).toBe(prepare);
});

it("sends the taken-back message by itself and restores the draft it set aside", async () => {
  const h = harness(true, "ready");
  const before = { text: "Keep this draft", attachments: [], json: { text: "Keep this draft" } };
  h.composer.composerLiveRef.current.beforeTakeBack = before;
  h.composer.setComposerContent = vi.fn();
  h.composer.session.sendPrompt = vi.fn(async (...args: Array<() => void>) => { args[5]!(); });
  h.ready();
  await h.send();
  expect(h.composer.session.sendPrompt.mock.calls[0][1]).toBe("Inspect this attachment");
  expect(h.composer.setComposerContent).toHaveBeenCalledWith({ json: before.json, attachments: [] });
  expect(h.composer.composerLiveRef.current).toEqual(before);
  expect(h.dispatch).toHaveBeenCalledWith({ type: "SET_CHAT_DRAFT", chatId: "chat", draft: before });
});

it("restores the previous draft when the edited message waits for setup", async () => {
  const h = harness(true, "ready");
  const before = { text: "Keep this draft", attachments: [], json: { text: "Keep this draft" } };
  h.composer.composerLiveRef.current.beforeTakeBack = before;
  h.composer.setComposerContent = vi.fn();
  h.composer.workspaceProvisioning = true;
  await h.send();
  expect(h.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "PARK_TURN" }));
  expect(h.composer.setComposerContent).toHaveBeenCalledWith({ json: before.json, attachments: [] });
  expect(h.composer.composerLiveRef.current).toEqual(before);
});

it.each(["words", "file", "empty"])("Escape with a draft set aside and %s in the box", kind => {
  const h = harness(true, "ready"), before = { text: "Older", attachments: [], json: { text: "Older" } };
  h.composer.composerLiveRef.current.beforeTakeBack = before;
  h.composer.queueKeysRef = { current: { escape: () => false } };
  h.composer.escapeCanvasComposer = () => false;
  h.composer.setComposerContent = vi.fn();
  h.composer.serializeComposerState = () => ({ isEmpty: kind === "empty", displayText: kind === "words" ? "Edit" : "",
    attachments: kind === "file" ? h.draft.attachments : [] });
  let escape = "";
  ast.forEachChild(function find(node) {
    if (ts.isPropertyAssignment(node) && node.name.getText(ast) === "onEscape" && node.initializer.getText(ast).includes("queueKeysRef"))
      escape = node.initializer.getText(ast);
    ts.forEachChild(node, find);
  });
  const handled = vm.runInNewContext(ts.transpileModule(`(${escape})()`, { compilerOptions: { target: ts.ScriptTarget.Latest } }).outputText, h.composer);
  expect(handled).toBe(kind === "empty");
  if (kind === "empty") expect(h.composer.setComposerContent).toHaveBeenCalledWith({ json: before.json, attachments: [] });
  else expect(h.composer.setComposerContent).not.toHaveBeenCalled();
});

it("waits to set aside a draft until the outgoing message has left the editor", async () => {
  const h = harness(true, "ready"), commit = deferred(), https = deferred();
  h.composer.setLiveChatDraft = drafts.setLiveChatDraft;
  drafts.setLiveChatDraft("chat", { text: h.draft.displayText, attachments: [] });
  h.composer.session.sendPrompt = async (...args: Array<() => void>) => {
    await commit.promise;
    args[5]!();
    await https.promise;
  };
  const sending = h.send();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(drafts.pendingCloudComposerSend("chat")).toBeDefined();
    expect(drafts.getLiveChatDraft("chat")?.text).toBe(h.draft.displayText);
    commit.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(drafts.pendingCloudComposerSend("chat")).toBeUndefined();
    expect(drafts.getLiveChatDraft("chat")?.text).toBe("");
  } finally {
    commit.resolve(); https.resolve(); await sending;
    drafts.setLiveChatDraft("chat", null);
  }
});
