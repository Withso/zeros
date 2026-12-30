import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { isCloudWorkspace, parseCloudScopedId, parseCloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import type { ChatThread, ComposerDraft } from "../../../state/store";
import { useWorkspaceStore } from "../../../state/workspace-store";
import { backgroundBlocksPrompt, hasBackgroundAgentWork } from "../background-task-state";
import { CloudPromptHandoff } from "../cloud-prompt-handoff";
import { setLiveChatDraft } from "../composer-live-drafts";
import { providerFollowUpPolicy } from "../composer-submit-action";
import { withoutQueueSkillMetadata } from "../composer-editor/segments";
import { setLiveQueuedEdit } from "../live-queued-edits";
import { takeQueuedPromptDispatch, type QueuedPromptDispatch } from "../local-prompt-admission";
import { createMemoryLocalQueueJournal, localQueuedPrompt, restoredLocalQueue } from "../local-queue-journal";
import { publishLocalQueue, replayLocalQueues } from "../local-queue-presence";
import { acceptsProvisionalLocalSend } from "../local-transcript-presentation";
import { beginQueuedEdit, endQueuedEdit, queuedEdit, registerQueuedEditComposer, returnQueuedEdit } from "../queued-edits";
import { queuedMessagesInSendOrder, QueueHolds, SendQueue } from "../send-queue";
import { closeActivityForSession, closeRouteForSession } from "../session-close-lifecycle";
import * as lifecycle from "../session-reload-lifecycle";
import { sessionOptionsBlockSend } from "../session-config-options";
import { BLANK, useSessionsStore } from "../sessions-store";
import { invalidateTranscriptRequest } from "../transcript-retention";
import { activeProviderTurnId } from "../turn-grouping";
import type { AgentSessionState } from "../use-agent-session";
import { remoteGuardGlobals } from "./remote-guard-harness";

// The provider's real queue callbacks over the real stores: what waits for an
// edit that its chat keeps while nobody looks at it, and what goes on.
const source = readFileSync(new URL("../sessions-provider.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("provider.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks = ["pauseQueue", "resumeQueue", "markQueuedDelivery", "flushQueuedPrompt", "drainNextQueued", "settleSendQueue", "drainAfterTranscript",
  "holdQueue", "releaseQueue", "editQueued", "removeQueued", "syncQueuedOrder", "prioritizeQueued", "steerQueued", "sendPrompt", "migrateCloudSends", "handOverToCloud", "beginCloudSendWait", "onItsWay", "showWaiting",
  "isLocalQueueChat", "saveLocalQueue", "publishQueue", "restoreLocalQueue", "discardLocalQueue", "settleQueuedEdit", "queuedEditsChanged", "getCloseActivity", "closeSession"];
const pieces: string[] = [], found: string[] = [];
let followQueue = "", followCloud = "";
(function collect(node: ts.Node): void {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && callbacks.includes(node.name.text) && node.initializer && ts.isCallExpression(node.initializer)) {
    pieces.push(`const ${node.name.text} = ${node.initializer.arguments[0]!.getText(ast)};`);
    found.push(node.name.text);
  }
  if (ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect" && node.arguments[0]!.getText(ast).includes("queue.onChange ="))
    followQueue = node.arguments[0]!.getText(ast);
  if (ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect" && node.arguments[0]!.getText(ast).includes("sendQueueRef.current.keys()"))
    followCloud = node.arguments[0]!.getText(ast);
  ts.forEachChild(node, collect);
})(ast);
const code = ts.transpileModule(`${pieces.join("\n")}\nglobalThis.actions = { ${found.join(", ")} };\nglobalThis.followQueue = ${followQueue};\nglobalThis.followCloud = ${followCloud};`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const doc = (text: string) => ({ type: "doc", content: text.split("\n").map(line => line ? { type: "paragraph", content: [{ type: "text", text: line }] } : { type: "paragraph" }) });
const draft = (text: string, extra: Partial<ComposerDraft> = {}): ComposerDraft => ({ text, attachments: [], json: doc(text), ...extra });
const settled = () => new Promise(done => setTimeout(done));
type Entry = { bubbleId: string; args: unknown[]; cloud?: boolean; prepared?: boolean };

const disposers: Array<() => void> = [];
function harness({ folder = "/personal/repo", queued = ["one", "two", "three"], status = "ready", outbox = false, read = true }:
  { folder?: string; queued?: string[]; status?: AgentSessionState["status"]; outbox?: boolean; read?: boolean } = {}) {
  const cloud = isCloudWorkspace(folder);
  useWorkspaceStore.setState({ chats: [{ id: "chat", folder, agentId: "claude", agentName: "Claude", model: null, effort: "medium", permissionMode: "auto",
    title: "Chat", createdAt: 1, updatedAt: 1 } as ChatThread] });
  useSessionsStore.getState().setSession("chat", { ...BLANK, agentId: "claude", executionId: "run", sessionId: "run", cwd: folder, status, transcriptState: "resident",
    messages: queued.map((text): AgentMessage => ({ id: text, kind: "text", role: "user", text, createdAt: 1, queued: true, queuedEditable: true })) });
  const queue = new SendQueue<Entry>(), journal = createMemoryLocalQueueJournal(), handoff = new CloudPromptHandoff();
  if (queued.length) queue.set("chat", queued.map(text => ({ bubbleId: text, args: ["chat", text, text], ...(cloud ? { cloud: true, prepared: true } : {}) })));
  const sent: string[] = [], delivered: string[] = [], sending = new Map<string, symbol>(), flush = new Map<string, QueuedPromptDispatch>();
  const map = () => ({ current: new Map() });
  let sequence = 0, available = outbox, slow: Promise<void> | undefined, catalogChanged = () => {};
  const context: Record<string, unknown> = {
    ...lifecycle, isCloudWorkspace, parseCloudScopedId, parseCloudWorkspaceKey, backgroundBlocksPrompt, hasBackgroundAgentWork, useWorkspaceStore, providerFollowUpPolicy, sessionOptionsBlockSend,
    takeQueuedPromptDispatch, queuedMessagesInSendOrder, acceptsProvisionalLocalSend, queuedEdit, returnQueuedEdit,
    getStore: useSessionsStore.getState, bridge: { executionIdentity: { kind: "local" }, send: vi.fn(), on: () => () => {}, request: vi.fn(async () => ({})) },
    sendQueueRef: { current: queue }, queueHeldRef: { current: new QueueHolds((chatId: string) => useWorkspaceStore.getState().queuedEdits[chatId]?.messageId) },
    sendingChatsRef: { current: sending }, cancelGenerationsRef: map(), flushBubbleRef: { current: flush }, cloudFlushRef: map(),
    deferredLocalQueuesRef: { current: new Map() },
    localQueueReadRef: { current: new Set(read ? ["chat"] : []) }, localQueueSavesRef: { current: new Set() }, localQueueJournal: () => journal,
    localQueuedPrompt, restoredLocalQueue, publishLocalQueue, replayLocalQueues, authPromptsRef: { current: { remember: vi.fn(), delete: vi.fn() } }, persistAuthPrompt: vi.fn(),
    cloudComputerV2: cloud, hasCloudWorkspaceAccountAccess: () => true, cloudCatalogGeneration: () => 1, getAgentsSnapshot: () => [], askForNotifications: vi.fn(), prepareForSend: async () => {},
    cloudHandoffRef: { current: handoff }, cloudSendWaitRef: { current: { cancel: vi.fn(), start: (_chatId: string, wait: { current(): boolean; ready(): void }) => { if (wait.current()) wait.ready(); } } }, cloudSendPreparationRef: { current: { cancel: vi.fn(), has: () => false } },
    cloudPrompts: { available: () => available, refresh: vi.fn(async () => {}), send: vi.fn(async (_chatId: string, message: { text: string }) => { await slow; delivered.push(message.text); }) },
    subscribeCloudWorkspaces: (changed: () => void) => { catalogChanged = changed; return () => {}; },
    hasPromptAttachmentReferences: () => false, refreshQueuedAttachments: async () => true, evictUnretainedTranscripts: vi.fn(), capUserAppend: (list: unknown[], message: unknown) => [...list, message],
    crypto: { randomUUID: () => `id-${++sequence}` }, toast: { error: vi.fn(), warning: vi.fn() }, backgroundChatToast: (_chatId: string, options: object) => options, redactLogSecrets: (s: string) => s,
    WorkspaceRuntimeClient: class {}, performance, cloudWorkspaceStopVersion: () => 0, cloudWorkspaceDocument: () => null, pendingAuthenticationPrompts: () => [],
    ...Object.fromEntries(["cloudClosesRef", "prebindDirtySessionsRef", "prebindGoalSnapshotsRef", "hydrateInFlightRef", "reconcileInFlightRef", "ensureInFlightRef",
      "loadFlightKeysRef", "loadFlightAdoptOnlyRef", "turnProducedOutputRef", "announcedDirsRef", "promptActivityRef"].map(name => [name, map()])),
    pendingHydratesRef: { current: new Set() }, prebindBackgroundTasksRef: { current: { clearChat: vi.fn() } }, transcriptRereadsRef: { current: { forget: vi.fn() } },
    closeActivityForSession, closeRouteForSession, invalidateTranscriptRequest, activeProviderTurnId, withoutQueueSkillMetadata, awaitComposerMode: () => undefined,
    steerQueuedRef: { current: null }, releaseQueueRef: { current: vi.fn() }, queueMicrotask, setTimeout, console,
    sendPromptRef: { current: (_chatId: string, prompt: string) => {
      const dispatch = takeQueuedPromptDispatch(flush, "chat");
      sent.push(prompt);
      sending.set("chat", Symbol());
      const slot = useSessionsStore.getState().sessions.chat!;
      useSessionsStore.getState().patchSession("chat", { status: "streaming", messages: slot.messages.map(message => message.id === dispatch?.bubbleId ? { ...message, queued: false } as AgentMessage : message) });
    } },
  };
  // As the provider declares them: these reach later callbacks through refs.
  const actions = new Proxy({} as Record<string, (...args: any[]) => any>, { get: (_target, name: string) => (context.actions as Record<string, () => void>)[name] ?? (() => undefined) });
  context.beginCloudSendWaitRef = { get current() { return actions.beginCloudSendWait; } };
  context.discardLocalQueueRef = { get current() { return actions.discardLocalQueue; } };
  context.restoreLocalQueueRef = { get current() { return actions.restoreLocalQueue; } };
  context.settleQueuedEditRef = { get current() { return actions.settleQueuedEdit; } };
  Object.assign(context, remoteGuardGlobals(context));
  vm.runInNewContext(code, context);
  disposers.push((context.followQueue as () => () => void)(), (context.followCloud as () => () => void)(), useWorkspaceStore.subscribe((next, previous) => actions.queuedEditsChanged!(next, previous)));
  const slot = () => useSessionsStore.getState().sessions.chat!;
  return {
    queue, journal, sent, delivered, actions, slot, context,
    waiting: () => (queue.get("chat") ?? []).map(entry => entry.bubbleId),
    /** Somebody changes a waiting message; `onScreen` until they look at another chat. */
    edit: (id: string, text = id, onScreen = false, extra: Partial<ComposerDraft> = {}) => {
      if (onScreen) actions.holdQueue!("chat");
      beginQueuedEdit("chat", { messageId: id, said: id, from: doc(id), draft: draft(id) });
      if (text !== id || Object.keys(extra).length) setLiveQueuedEdit("chat", draft(text, extra));
    },
    /** The turn ends, and the queue is asked what is next. */
    ends: async (next: AgentSessionState["status"] = "ready") => {
      sending.delete("chat");
      useSessionsStore.getState().patchSession("chat", { status: next });
      actions.settleSendQueue!("chat");
      await settled();
    },
    /** The cloud can take the messages itself from now on, and the workspace list says so. */
    cloudTakes: () => { available = true; catalogChanged(); },
    /** Messages on their way to the cloud stay there until the returned function is called. */
    slowCloud: () => { let go!: () => void; slow = new Promise(done => { go = done; }); return go; },
    saved: () => useWorkspaceStore.getState().chatComposerDrafts.chat,
    editing: () => useWorkspaceStore.getState().queuedEdits.chat,
  };
}

const initial = useWorkspaceStore.getState();
beforeEach(() => { vi.stubGlobal("window", globalThis); useSessionsStore.getState().clearAll(); });
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  setLiveQueuedEdit("chat", null); setLiveChatDraft("chat", null);
  useWorkspaceStore.setState({ chats: initial.chats, chatComposerDrafts: {}, queuedEdits: {}, retiredDraftChatIds: undefined });
  useSessionsStore.getState().clearAll();
});

describe.each([["a personal workspace", "/personal/repo"], ["an organization's workspace", "/organization/repo"], ["a cloud workspace", CLOUD]])("a queued message being changed in %s", (_name, folder) => {
  it.each([true, false])("waits with those after it, while those before it go out (chat on screen: %s)", async onScreen => {
    const h = harness({ folder, status: "streaming" });
    h.edit("two", "two, but better", onScreen);
    await h.ends();
    expect(h.sent).toEqual(["one"]);
    await h.ends();
    expect([h.sent, h.waiting()]).toEqual([["one"], ["two", "three"]]);
    h.actions.editQueued!("chat", "two", { text: "two, but better" });
    endQueuedEdit("chat");
    await settled();
    await h.ends();
    expect(h.sent).toEqual(["one", "two, but better", "three"]);
  });

  it("sends another message now without waiting for it", async () => {
    const h = harness({ folder });
    h.edit("one", "one, longer", true);
    await h.actions.steerQueued!("chat", "three", true);
    await settled();
    expect([h.sent, h.waiting()]).toEqual([["three"], ["one", "two"]]);
  });

  it("keeps a message sent from elsewhere behind it", async () => {
    const h = harness({ folder, queued: ["one"] });
    h.edit("one", "one, longer");
    await h.actions.sendPrompt!("chat", "later", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "queue");
    await settled();
    expect([h.sent, h.queue.get("chat")!.map(entry => entry.args[1])]).toEqual([[], ["one", "later"]]);
  });
});

// A queue that waits for an edit nobody has open would wait for ever.
describe("the queue goes on when the edit is over", () => {
  const cases: Array<[string, (h: ReturnType<typeof harness>) => void, string[]]> = [
    ["it is cancelled", () => endQueuedEdit("chat"), ["one", "two"]],
    ["it is saved", h => { h.actions.editQueued!("chat", "one", { text: "one, longer" }); endQueuedEdit("chat"); }, ["one, longer", "two"]],
    ["its message is removed", h => h.actions.removeQueued!("chat", "one"), ["two"]],
    ["another message is changed instead", () => beginQueuedEdit("chat", { messageId: "two", said: "two", from: doc("two"), draft: draft("two") }), ["one"]],
  ];
  it.each(cases)("%s", async (_name, end, goes) => {
    for (const onScreen of [true, false]) {
      const h = harness({ queued: ["one", "two"] });
      h.edit("one", "one, longer", onScreen);
      await h.ends();
      expect(h.sent).toEqual([]);
      end(h);
      await settled();
      for (let turn = 1; turn < goes.length; turn++) await h.ends();
      await h.ends();
      expect(h.sent).toEqual(goes);
      for (const dispose of disposers.splice(0)) dispose();
      useWorkspaceStore.setState({ queuedEdits: {}, chatComposerDrafts: {} });
    }
  });

  it.each([
    ["the chat is deleted", () => useWorkspaceStore.getState().dispatch({ type: "DELETE_CHAT", id: "chat" })],
    ["the workspace is closed", (h: ReturnType<typeof harness>) => { h.queue.delete("chat"); h.actions.discardLocalQueue!("chat"); }],
  ])("%s, and nothing is held for it", async (_name, close) => {
    const h = harness();
    h.edit("one", "one, longer");
    close(h);
    await settled();
    expect([h.editing(), h.sent]).toEqual([undefined, []]);
    expect((h.context.queueHeldRef as { current: QueueHolds }).current.waits("chat", "one")).toBe(false);
  });
});

describe.each([["a local", "/personal/repo", false], ["a cloud", CLOUD, false], ["a cloud that delivers by itself", CLOUD, true]])("the tab of %s chat is closed in the middle of an edit", (_name, folder, outbox) => {
  const close = () => useWorkspaceStore.getState().dispatch({ type: "ARCHIVE_CHAT", id: "chat" });
  it("takes the message out of the queue, keeps what was typed for the chat, and sends the others", async () => {
    for (const onScreen of [true, false]) {
      const h = harness({ folder, outbox });
      h.edit("two", "two, longer", onScreen);
      close();
      await settled();
      for (let turn = 0; turn < 3; turn++) await h.ends();
      expect([[...h.sent, ...h.delivered], h.editing(), h.saved()?.text]).toEqual([["one", "three"], undefined, "two, longer"]);
      for (const dispose of disposers.splice(0)) dispose();
      useWorkspaceStore.setState({ queuedEdits: {}, chatComposerDrafts: {} });
    }
  });
  it.each([["was only opened", "two"], ["was emptied", ""]])("loses no word of a message that %s", async (_how, text) => {
    const h = harness({ folder, outbox });
    h.edit("two", text);
    close();
    await settled();
    for (let turn = 0; turn < 3; turn++) await h.ends();
    expect([[...h.sent, ...h.delivered], h.saved()?.text]).toEqual([["one", "three"], "two"]);
  });
});

describe.each([["a local", "/personal/repo", false], ["an organization's local", "/organization/repo", false], ["a cloud", CLOUD, false], ["a cloud that took over meanwhile", CLOUD, true]])("a stopped queue in %s chat", (_name, folder, takes) => {
  const stopped = async () => {
    const h = harness({ folder, queued: ["one", "two"] });
    h.actions.pauseQueue!("chat", "stop");
    h.edit("one", "one, longer", true);
    if (takes) h.cloudTakes();
    await settled();
    return h;
  };
  const ends: Array<[string, (h: ReturnType<typeof harness>) => void, string[]]> = [
    ["Save", h => { h.actions.editQueued!("chat", "one", { text: "one, longer" }); endQueuedEdit("chat"); }, ["one, longer", "two"]],
    ["Escape", () => endQueuedEdit("chat"), ["one", "two"]],
    ["Delete", h => { h.actions.removeQueued!("chat", "one"); endQueuedEdit("chat"); }, ["two"]],
  ];
  it.each(ends)("stays stopped after %s, until somebody sends one", async (_how, end, left) => {
    const h = await stopped();
    end(h);
    h.actions.releaseQueue!("chat");
    await settled();
    // The workspace list changes all the time, and is no reason to send either.
    if (takes) h.cloudTakes();
    await settled();
    expect([h.sent, h.delivered, h.queue.get("chat")!.map(entry => entry.args[1]), h.queue.pauseReason("chat"), h.slot().queuePaused]).toEqual([[], [], left, "stop", true]);
    expect(await h.actions.steerQueued!("chat", h.waiting()[0], true)).toBe(true);
    await settled();
    for (let turn = 1; turn < left.length; turn++) await h.ends();
    expect([takes ? h.delivered : h.sent, h.waiting()]).toEqual([left, []]);
  });
  it("sends the changed text with Send now", async () => {
    const h = await stopped();
    h.actions.editQueued!("chat", "one", { text: "one, longer" });
    // As the row does it: the message is picked before its edit lets go.
    const delivery = h.actions.steerQueued!("chat", "one", true);
    endQueuedEdit("chat"); h.actions.releaseQueue!("chat");
    expect(await delivery).toBe(true);
    await settled();
    await h.ends();
    expect([takes ? h.delivered : h.sent, h.waiting()]).toEqual([["one, longer", "two"], []]);
  });
});

describe.each([["a local", "/personal/repo"], ["an organization's local", "/organization/repo"], ["a cloud", CLOUD]])("Send now of a message being changed in %s chat", (_name, folder) => {
  it.each([["after a restart", "idle", "reload"], ["after a failed turn", "failed", undefined], ["between two turns", "ready", "stop"]] as const)("sends it with one click %s", async (_when, status, paused) => {
    for (const background of [false, true]) {
      const h = harness({ folder, status });
      if (paused) h.actions.pauseQueue!("chat", paused);
      h.edit("two", "two, longer", true);
      if (background) (h.context.queueHeldRef as { current: QueueHolds }).current.add("chat", "restart");
      h.actions.editQueued!("chat", "two", { text: "two, longer" });
      // As the row does it: the message is picked before its edit lets go.
      const delivery = h.actions.steerQueued!("chat", "two", true);
      endQueuedEdit("chat"); h.actions.releaseQueue!("chat");
      expect(await delivery).toBe(true);
      await settled();
      // A restart of the agent still comes first.
      expect([h.sent, h.waiting()]).toEqual(background ? [[], ["two", "one", "three"]] : [["two, longer"], ["one", "three"]]);
      for (const dispose of disposers.splice(0)) dispose();
      useWorkspaceStore.setState({ queuedEdits: {}, chatComposerDrafts: {} });
    }
  });
  it("sends nothing while somebody is still changing it", async () => {
    const h = harness({ folder, status: "idle" });
    h.edit("two", "two, longer", true);
    await h.actions.steerQueued!("chat", "two", true);
    await settled();
    expect([h.sent, h.waiting().length, h.editing()?.messageId]).toEqual([[], 3, "two"]);
  });
});

describe("a failed Local turn", () => {
  it.each([["one", false], ["two", false], ["two", true]] as const)("keeps the edit of %s (visible: %s) with the queue", async (id, visible) => {
    const h = harness({ status: "streaming" });
    h.edit(id, "longer", visible);
    await h.ends("failed");
    expect(h.waiting()).toEqual(["one", "two", "three"]);
    expect(h.editing()?.messageId).toBe(id);
    expect(h.saved()).toBeUndefined();
    expect(h.sent).toEqual([]);
    expect(h.slot().queuePauseReason).toBe("turn-failed");
  });

  it.each([false, true])("keeps the sign-in card and saves only the follow-ups with files (editing: %s)", async editing => {
    const h = harness({ status: "warming" });
    const file = { kind: "text", name: "notes.txt", text: "Notes" };
    h.queue.get("chat")![1]!.args[4] = [file];
    if (editing) h.edit("three", "three, longer", true);
    useSessionsStore.getState().patchSession("chat", {
      messages: h.slot().messages.map(m => m.id === "one" ? { ...m, queuedPresentation: "active-turn" as const } : m),
      failure: { kind: "auth-required", agentId: "claude", stage: "prompt", message: "Sign in" },
    });
    useSessionsStore.getState().setPendingLocalTurn("chat", "one");
    await h.ends("auth-required");
    expect(h.slot().messages[0]).toMatchObject({ queued: false, retryText: "one", authRecovery: { text: "one" } });
    expect(useSessionsStore.getState().pendingLocalTurns.chat).toBeUndefined();
    expect(h.waiting()).toEqual(["two", "three"]);
    if (editing) expect(h.editing()?.messageId).toBe("three");
    expect(await h.journal.read("chat")).toMatchObject({
      pauseReason: "turn-failed", entries: [{ text: "two", bubbleAttachments: [file] }, { text: "three" }],
    });
  });

  it("puts an admission with no failure card back in the visible queue", async () => {
    const h = harness({ status: "warming" });
    useSessionsStore.getState().patchSession("chat", {
      messages: h.slot().messages.map(m => m.id === "one" ? { ...m, queuedPresentation: "active-turn" as const } : m),
    });
    await h.ends("reconnecting");
    expect(h.slot().messages[0]).toMatchObject({ queued: true, queuedPresentation: undefined });
    expect(h.slot().queuePauseReason).toBe("turn-failed");
  });

  it("sends the selected row once and pauses the others again after another failure", async () => {
    const h = harness({ status: "streaming" });
    await h.ends("failed");
    await h.actions.steerQueued!("chat", "two", true);
    await h.ends("failed");
    await h.ends("ready");
    expect(h.sent).toEqual(["two"]);
    expect(h.waiting()).toEqual(["one", "three"]);
    expect(h.slot().queuePauseReason).toBe("turn-failed");
  });
});

describe("a message that is gone gives its edit back", () => {
  const file = (id: string) => ({ id, name: `${id}.txt`, mimeType: "text/plain", size: 1, kind: "text" as const, data: "", text: id, validation: { ok: true as const } });
  const chip = (id: string) => ({ type: "paragraph", content: [{ type: "composerAttachment", attrs: { id } }] });

  it("to the saved draft, above what stands there, with its chips and files", async () => {
    const h = harness();
    useWorkspaceStore.getState().dispatch({ type: "SET_CHAT_DRAFT", chatId: "chat", draft: draft("My draft", { attachments: [file("mine")], json: { type: "doc", content: [...doc("My draft").content, chip("mine")] } }) });
    h.edit("two", "two, longer", false, { attachments: [file("edit")], json: { type: "doc", content: [...doc("two, longer").content, chip("edit")] } });
    h.actions.removeQueued!("chat", "two");
    await settled();
    expect(h.saved()).toMatchObject({ text: "two, longer\n\nMy draft", attachments: [file("edit"), file("mine")],
      json: { type: "doc", content: [...doc("two, longer").content, chip("edit"), { type: "paragraph" }, ...doc("My draft").content, chip("mine")] } });
  });

  it("keeps the words of a draft that has no document", async () => {
    const h = harness();
    useWorkspaceStore.getState().dispatch({ type: "SET_CHAT_DRAFT", chatId: "chat", draft: { text: "My draft", attachments: [], json: null } });
    h.edit("two", "two, longer");
    h.actions.removeQueued!("chat", "two");
    await settled();
    expect(h.saved()!.json).toEqual(doc("two, longer\n\nMy draft"));
  });

  it("to the composer that is mounted for the chat", async () => {
    const h = harness(), back = vi.fn(() => true);
    disposers.push(registerQueuedEditComposer("chat", back));
    h.edit("two", "two, longer", true);
    h.actions.removeQueued!("chat", "two");
    await settled();
    expect(back).toHaveBeenCalledExactlyOnceWith(draft("two, longer"));
    expect([h.saved(), h.editing()]).toEqual([undefined, undefined]);
  });

  it("only when something was changed", async () => {
    const h = harness();
    h.edit("two");
    h.actions.removeQueued!("chat", "two");
    await settled();
    expect([h.saved(), h.editing()]).toEqual([undefined, undefined]);
  });

  it("also when another place changed the message", async () => {
    const h = harness();
    h.edit("two", "two, longer");
    h.actions.editQueued!("chat", "two", { text: "two from elsewhere" });
    await settled();
    expect([h.saved()?.text, h.editing(), h.queue.get("chat")!.find(entry => entry.bubbleId === "two")!.args[1]]).toEqual(["two, longer", undefined, "two from elsewhere"]);
  });

  it("and not while only the session is gone", async () => {
    const h = harness({ status: "streaming" });
    h.edit("two", "two, longer");
    useSessionsStore.getState().clearAll();
    h.queue.pause("chat", "reconnect");
    await settled();
    expect(h.editing()?.messageId).toBe("two");
  });
});

describe("after a restart", () => {
  const restart = async (saved: string[]) => {
    const h = harness({ queued: [], read: false });
    if (saved.length) await h.journal.write("chat", saved.map(text => ({ bubbleId: text, createdAt: 1, text, displayText: text })), undefined);
    useWorkspaceStore.setState({ queuedEdits: { chat: { messageId: "two", said: "two", from: doc("two"), draft: draft("two, longer") } } });
    return h;
  };
  it("keeps the edit until the queue is read, and then with its message", async () => {
    const h = await restart(["one", "two"]);
    h.queue.pause("chat", "reload");
    await settled();
    expect(h.editing()?.draft.text).toBe("two, longer");
    await h.actions.restoreLocalQueue!("chat");
    await settled();
    expect([h.editing()?.draft.text, h.waiting(), h.queue.pauseReason("chat")]).toEqual(["two, longer", ["one", "two"], "reload"]);
    // Saving puts the text on the message; the queue stays paused as it came back.
    h.actions.editQueued!("chat", "two", { text: "two, longer" });
    endQueuedEdit("chat");
    await settled();
    expect([h.sent, h.queue.isPaused("chat"), h.queue.get("chat")![1]!.args[1]]).toEqual([[], true, "two, longer"]);
  });
  it.each([true, false])("brings every waiting message back when the tab was closed before its chat was opened (one being changed: %s)", async changing => {
    const h = await restart(["one", "two", "three"]);
    if (!changing) useWorkspaceStore.setState({ queuedEdits: {} });
    useSessionsStore.getState().detachSession("chat");
    // As the tab strip does it: nothing seems to wait, so the session ends as well.
    expect(h.actions.getCloseActivity!("chat")).toMatchObject({ running: false, queuedCount: 0 });
    h.actions.closeSession!("chat");
    useWorkspaceStore.getState().dispatch({ type: "ARCHIVE_CHAT", id: "chat" });
    await settled();
    expect(h.saved()).toBeUndefined();
    useWorkspaceStore.getState().dispatch({ type: "UNARCHIVE_CHAT", id: "chat" });
    useSessionsStore.getState().setSession("chat", { ...BLANK, agentId: "claude", cwd: "/personal/repo", status: "idle", transcriptState: "resident", messages: [] });
    await h.actions.restoreLocalQueue!("chat");
    await settled();
    expect([h.waiting(), h.slot().messages.map(message => message.id), h.slot().queuePaused, h.sent]).toEqual([["one", "two", "three"], ["one", "two", "three"], true, []]);
    expect([h.editing()?.draft.text, h.saved()]).toEqual([changing ? "two, longer" : undefined, undefined]);
  });
  it("forgets the queue of a closed chat that was read back", async () => {
    const h = await restart(["one"]);
    await h.actions.restoreLocalQueue!("chat");
    h.actions.closeSession!("chat");
    await settled();
    expect([h.waiting(), await h.journal.read("chat")]).toEqual([[], { entries: [] }]);
  });
  it.each([[["one"]], [[]]])("gives it back when the message didn't come back (%j)", async saved => {
    const h = await restart(saved);
    await h.actions.restoreLocalQueue!("chat");
    await settled();
    expect([h.editing(), h.saved()?.text]).toEqual([undefined, "two, longer"]);
  });
});

describe.each([["a local", "/personal/repo"], ["a cloud", CLOUD]])("the workspace of %s chat is archived in the middle of an edit, and restored", (_name, folder) => {
  it("shows the waiting messages again, so the edit can be saved", async () => {
    const h = harness({ folder });
    h.actions.pauseQueue!("chat", "stop");
    h.edit("two", "two, longer");
    useSessionsStore.getState().detachSession("chat");
    await settled();
    expect(queuedEdit("chat")?.draft.text).toBe("two, longer");
    // Opened again, the chat reads its history, which knows nothing of what waits.
    const history: AgentMessage = { id: "before", kind: "text", role: "user", text: "before", createdAt: 1 };
    useSessionsStore.getState().setSession("chat", { ...BLANK, agentId: "claude", cwd: folder, status: "ready", transcriptState: "resident", messages: [history] });
    await h.actions.restoreLocalQueue!("chat");
    await h.actions.restoreLocalQueue!("chat");
    const rows = h.slot().messages.map(message => [message.id, message.kind === "text" && !!message.queued && message.queuedEditable !== false]);
    expect([rows, h.slot().queuePaused, h.slot().queuePauseReason]).toEqual([[["before", false], ["one", true], ["two", true], ["three", true]], true, "stop"]);
    expect([h.actions.editQueued!("chat", "two", { text: "two, longer" }), h.waiting()]).toEqual([true, ["one", "two", "three"]]);
  });
});

describe("Codex hasn't read a message yet while another one is being changed", () => {
  const codex = (extra: Parameters<typeof harness>[0] = {}) => {
    const h = harness(extra);
    useSessionsStore.getState().patchSession("chat", { agentId: "codex" });
    let reply!: (value: object) => void;
    const request = vi.fn((_message: object) => new Promise<object>(done => { reply = done; }));
    (h.context.bridge as { request: unknown }).request = request;
    return { ...h, request, reply: (value: object) => reply(value) };
  };

  it("puts it back in front of the edit when the turn ended first, and only the edited one and those after it wait", async () => {
    const h = codex({ status: "streaming" });
    h.edit("one", "one, longer");
    const sending = h.actions.steerQueued!("chat", "two", true);
    await settled();
    expect(h.request).toHaveBeenCalledOnce();
    h.reply({ type: "AGENT_STEERED", outcome: "queued" });
    expect(await sending).toBe(true);
    await settled();
    expect([h.waiting(), h.editing()?.messageId, h.sent]).toEqual([["two", "one", "three"], "one", []]);
    await h.ends();
    await h.ends();
    expect([h.sent, h.waiting()]).toEqual([["two"], ["one", "three"]]);
  });

  it("sends a changed one with one click, and keeps its new words when they come back unread", async () => {
    const h = codex({ status: "streaming" });
    h.edit("two", "two, longer", true);
    h.actions.editQueued!("chat", "two", { text: "two, longer" });
    const sending = h.actions.steerQueued!("chat", "two", true);
    endQueuedEdit("chat"); h.actions.releaseQueue!("chat");
    await settled();
    expect(h.request.mock.calls[0]![0]).toMatchObject({ type: "AGENT_STEER", userMessageId: "two", prompt: [{ text: "two, longer" }] });
    h.reply({ type: "AGENT_STEERED", outcome: "queued" });
    await sending;
    await settled();
    expect([h.queue.get("chat")!.map(entry => entry.args[1]), h.saved()]).toEqual([["two, longer", "one", "three"], undefined]);
  });

  it("asks what became of it after a restart, and leaves the edit and the stopped queue alone", async () => {
    const h = codex({ queued: [], read: false });
    (h.context.steerQueuedRef as { current: unknown }).current = h.actions.steerQueued;
    await h.journal.write("chat", [
      { bubbleId: "one", createdAt: 1, text: "one", steerRequest: { agentId: "codex", sessionId: "run", attemptId: "first" } }, { bubbleId: "two", createdAt: 1, text: "two" }], "stop");
    beginQueuedEdit("chat", { messageId: "two", said: "two", from: doc("two"), draft: draft("two, longer") });
    await h.actions.restoreLocalQueue!("chat");
    await settled();
    expect(h.request.mock.calls.map(call => call[0])).toMatchObject([{ type: "AGENT_STEER", userMessageId: "one", attemptId: "first", receiptOnly: true }]);
    h.reply({ type: "AGENT_STEERED", outcome: "delivered" });
    await settled();
    expect([h.waiting(), h.editing()?.draft.text, h.queue.pauseReason("chat"), h.sent]).toEqual([["two"], "two, longer", "stop", []]);
  });

  it("lists it again as unconfirmed after its workspace was archived and restored", async () => {
    const h = codex();
    h.actions.pauseQueue!("chat", "unconfirmed");
    Object.assign(h.queue.get("chat")![0]!, { steerRequest: { agentId: "codex", sessionId: "run", attemptId: "first", turnId: "turn" } });
    useSessionsStore.getState().detachSession("chat");
    useSessionsStore.getState().setSession("chat", { ...BLANK, agentId: "codex", cwd: "/personal/repo", status: "ready", transcriptState: "resident", messages: [] });
    await h.actions.restoreLocalQueue!("chat");
    expect(h.slot().messages.map(message => [message.id, message.kind === "text" && message.queuedDelivery])).toEqual([["one", "unconfirmed"], ["two", undefined], ["three", undefined]]);
  });
});

describe("the cloud takes over the messages while one is being changed", () => {
  it("takes those before it, and the rest in order once it is saved", async () => {
    const h = harness({ folder: CLOUD, status: "streaming" });
    h.edit("two", "two, longer");
    h.cloudTakes();
    await h.actions.migrateCloudSends!("chat");
    expect([h.delivered, h.waiting(), h.queue.isPaused("chat")]).toEqual([["one"], ["two", "three"], false]);
    await h.actions.sendPrompt!("chat", "four", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "queue");
    expect([h.delivered, h.waiting().length]).toEqual([["one"], 3]);
    h.actions.editQueued!("chat", "two", { text: "two, longer" });
    endQueuedEdit("chat");
    await settled();
    expect([h.delivered, h.waiting(), h.sent]).toEqual([["one", "two, longer", "three", "four"], [], []]);
  });

  it("keeps a new message behind one whose edit starts while the first is on its way", async () => {
    const h = harness({ folder: CLOUD, status: "streaming", outbox: true }), go = h.slowCloud();
    const accepted = vi.fn(), sending = h.actions.sendPrompt!("chat", "four", undefined, undefined, undefined, undefined, undefined, accepted, undefined, undefined, "queue");
    h.edit("two", "two, longer");
    go();
    await sending;
    expect([h.delivered, h.waiting().length, h.slot().messages.map(message => message.kind === "text" && message.text), accepted.mock.calls.length]).toEqual([["one"], 3, ["two", "three", "four"], 1]);
    h.actions.editQueued!("chat", "two", { text: "two, longer" });
    endQueuedEdit("chat");
    await settled();
    expect([h.delivered, h.waiting(), h.slot().messages]).toEqual([["one", "two, longer", "three", "four"], [], []]);
  });

  it("stops before a message whose edit starts meanwhile", async () => {
    const h = harness({ folder: CLOUD, status: "streaming", outbox: true });
    const taking = h.actions.migrateCloudSends!("chat");
    h.edit("two", "two, longer");
    await taking;
    expect([h.delivered, h.waiting(), h.editing()?.messageId]).toEqual([["one"], ["two", "three"], "two"]);
  });

  it.each([
    ["deleted", (h: ReturnType<typeof harness>) => h.actions.removeQueued!("chat", "two"), ["one", "three"]],
    ["saved", (h: ReturnType<typeof harness>) => h.actions.editQueued!("chat", "two", { text: "two, longer" }), ["one", "two, longer", "three"]],
  ])("takes a message as it is by then: %s while the one before it goes", async (_how, end, goes) => {
    for (const early of [true, false]) {
      const h = harness({ folder: CLOUD, status: "streaming", outbox: true }), go = h.slowCloud();
      if (early) h.edit("two", "two, longer");
      const taking = h.actions.migrateCloudSends!("chat");
      if (!early) h.edit("two", "two, longer");
      expect(end(h)).toBe(true);
      endQueuedEdit("chat");
      go();
      await taking;
      await settled();
      expect([h.delivered, h.waiting(), h.saved(), h.slot().messages]).toEqual([goes, [], undefined, []]);
    }
  });

  it("says so when a message can't be deleted any more", async () => {
    const h = harness({ folder: CLOUD, status: "streaming", outbox: true }), go = h.slowCloud();
    const taking = h.actions.migrateCloudSends!("chat");
    expect(h.actions.removeQueued!("chat", "one")).toBe(false);
    go();
    await taking;
    expect(h.delivered).toEqual(["one", "two", "three"]);
  });

  it("gives the edit back when it was already on its way", async () => {
    const h = harness({ folder: CLOUD, status: "streaming", outbox: true });
    const taking = h.actions.migrateCloudSends!("chat");
    h.edit("one", "one, longer");
    await taking;
    await settled();
    expect([h.delivered, h.saved()?.text, h.editing()]).toEqual([["one", "two", "three"], "one, longer", undefined]);
  });
});
