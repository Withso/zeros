// Run the production callbacks against the real stores. Every network and
// disk boundary is controlled independently; no timer can make a read pass.
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudScopedId, cloudWorkspaceKey, isCloudWorkspace, parseCloudScopedId } from "../../../platform/bridge/cloud-workspace-key";
import { BLANK, mergeWindowedTail, useSessionsStore } from "../sessions-store";
import { reconcileHistoryMessages } from "../history-message-identity";
import { messageSnapshotsEqual, retainMessageReferences } from "../message-persistence-tracker";
import { canApplyTranscriptRead, invalidateTranscriptRequest, isCurrentTranscriptRequest, releaseTranscriptRequest, hasTranscriptPresentation } from "../transcript-retention";
import type { AgentMessage, AgentTextMessage } from "../use-agent-session";
import * as caches from "../../../state/local-transcript-cache";
import * as presentation from "../local-transcript-presentation";
import { consumeFreshCloudChat, markFreshCloudChat } from "../fresh-cloud-chats";
import { SessionStore } from "../../../../../../cloud-worker/src/sessions/session-store";
import type { TurnInfo } from "@zeros/protocol/turns";
import { groupMessagesIntoTurns } from "../turn-grouping";
import { presentLeadingPrompt } from "../transcript-leading-prompt";
import { bumpCancelGeneration, clearPrebindGoalSnapshotsForChat } from "../session-reload-lifecycle";
import { chatChangeTargets } from "../../../state/chat-change-targets";
import { TranscriptRereads, transcriptNoticeReader } from "../transcript-rereads";
import { isCloudCatchUp } from "../cloud-catch-up";
import { WorkspaceOpError } from "../../../platform/bridge/workspace-bridge";
import { cloudRetryAfterMs, retryableCloudRequest } from "../../../platform/cloud-request-retry";
import { remoteGuardGlobals } from "./remote-guard-harness";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const folder = cloudWorkspaceKey(target), id = cloudScopedId(target, "chat");
const owner = JSON.stringify(["https://api.example.test", "account-a"]);
const user = (id: string): AgentTextMessage => ({ id, kind: "text", role: "user", text: id, createdAt: 1 });
const agent = (id: string, text = id): AgentMessage => ({ id, kind: "text", role: "agent", text, createdAt: 2 });
type Page = { messages: AgentMessage[]; source: "worker" | "control-plane"; complete?: boolean; leadingPrompt?: AgentTextMessage; historyState?: { revision: number; beforeEpoch?: string } };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const ast = ts.createSourceFile("sessions-provider.tsx", readFileSync(new URL("../sessions-provider.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks: Record<string, string> = {};
let subscription = "", changedSubscription = "";
(function collect(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && ["hydrateChat", "reconcileChatMessages", "resetConversationContext"].includes(node.name.getText(ast)) && node.initializer && ts.isCallExpression(node.initializer))
    callbacks[node.name.getText(ast)] = node.initializer.arguments[0]!.getText(ast);
  if (ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect" &&
      node.arguments[0]?.getText(ast).includes("rememberTranscript(")) subscription = node.arguments[0].getText(ast);
  if (ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect" &&
      node.arguments[0]?.getText(ast).includes('bridge.on("DB_CHANGED"')) changedSubscription = node.arguments[0].getText(ast);
  ts.forEachChild(node, collect);
})(ast);
const code = ts.transpileModule(Object.entries({ ...callbacks, subscribe: subscription, subscribeChanges: changedSubscription }).map(([name, source]) => `globalThis.${name} = ${source};`).join("\n"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
function harness(backgroundAllowed = true) {
  const page = deferred<Page>(), read = vi.fn(async () => page.promise);
  let changed: (message: unknown) => void = () => {};
  const flights = new Map<string, Promise<void>>();
  const resetMaps = ["cancelGenerationsRef", "promptAbortRef", "sendingChatsRef", "ensureInFlightRef", "loadFlightKeysRef",
    "loadFlightAdoptOnlyRef", "prebindDirtySessionsRef", "prebindGoalSnapshotsRef", "sendQueueRef", "queueHeldRef",
    "flushBubbleRef", "authPromptsRef", "turnProducedOutputRef", "announcedDirsRef", "promptActivityRef"];
  const context: Record<string, unknown> = {
    console: { warn: vi.fn() }, BLANK, parseCloudScopedId, cloudWorkspaceKey, isCloudWorkspace, cloudComputerV2: true, HYDRATE_WINDOW: 200,
    cloudRetryAfterMs, retryableCloudRequest,
    reconcileHistoryMessages, messageSnapshotsEqual, retainMessageReferences, isCurrentTranscriptRequest, releaseTranscriptRequest,
    canApplyTranscriptRead, invalidateTranscriptRequest, mergeWindowedTail, canBackgroundSyncCloudWorkspace: () => backgroundAllowed,
    transcriptNoticeReader, reconcileInFlightRef: { current: new Map() }, transcriptRereadsRef: { current: new TranscriptRereads() }, hydrateInFlightRef: { current: new Map() }, pendingHydratesRef: { current: Object.assign(new Set(), { nudge: vi.fn() }) },
    getStore: useSessionsStore.getState, useWorkspaceStore: { getState: () => ({ chats: [{ id, folder }], dispatch: vi.fn() }) },
    bridge: { status: "connecting", request: vi.fn(() => new Promise(() => {})), on: (_type: string, fn: (message: unknown) => void) => { changed = fn; return () => {}; } },
    persistMessageWindow: read, reconcileChatMessages: vi.fn(async () => {}), reconcileChatMessagesRef: { current: vi.fn() },
    retryHydrateRef: { current: (chatId: string) => (context.hydrateChat as (id: string) => Promise<void>)(chatId) },
    consumeFreshCloudChat, ...caches, ...presentation, useSessionsStore, window: { setTimeout, clearTimeout },
    forgetEmptyLocalChat: vi.fn(), rememberEmptyLocalChat: vi.fn(), forgetLocalChatPrompt: vi.fn(), noteLocalChatPrompt: vi.fn(),
    ...Object.fromEntries(resetMaps.map(name => [name, { current: new Map() }])),
    conversationResetFlightsRef: { current: flights }, bumpCancelGeneration, clearPrebindGoalSnapshotsForChat, chatChangeTargets, isCloudCatchUp, cloudCatchUpRef: { current: null },
    prebindBackgroundTasksRef: { current: { clearChat: vi.fn() } }, cloudPrompts: { refresh: vi.fn() }, discardLocalQueueRef: { current: vi.fn() }, restoreLocalQueueRef: { current: vi.fn() },
  };
  Object.assign(context, remoteGuardGlobals(context));
  vm.runInNewContext(code, context);
  return { read, resolve: page.resolve, hydrate: context.hydrateChat as (id: string, options?: { retry?: boolean }) => Promise<void>,
    reconcile: context.reconcileChatMessages as (id: string) => Promise<void>, subscribe: context.subscribe as () => () => void,
    reset: context.resetConversationContext as (id: string) => void, flights,
    subscribeChanges: context.subscribeChanges as () => () => void, changed: (value: unknown) => changed(value),
    rereads: (context.transcriptRereadsRef as { current: TranscriptRereads }).current,
    showsWaiting: (context.restoreLocalQueueRef as { current: ReturnType<typeof vi.fn> }).current,
    rerun: (context.reconcileChatMessagesRef as { current: ReturnType<typeof vi.fn> }).current };
}
const slot = () => useSessionsStore.getState().sessions[id];
beforeEach(() => {
  useSessionsStore.getState().clearAll();
  caches.cloudTranscriptCache.bindOwner(owner, true);
  caches.cloudTranscriptCache.resetForTesting();
});
afterEach(() => { caches.cloudTranscriptCache.resetForTesting(); vi.restoreAllMocks(); vi.useRealTimers(); });

it("asks for the messages that still wait once the history is there, and each time the chat opens", async () => {
  useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, transcriptState: "cold" });
  const h = harness(), opened = h.hydrate(id);
  expect(h.showsWaiting).not.toHaveBeenCalled();
  h.resolve({ messages: [user("before")], source: "worker", complete: true });
  await opened;
  expect([slot()?.transcriptState, h.showsWaiting.mock.calls]).toEqual(["resident", [[id]]]);
  await h.hydrate(id);
  expect(h.showsWaiting).toHaveBeenCalledTimes(2);
});

describe("cloud transcript replacement", () => {
  it.each([[], [user("restored"), agent("restored-answer")]].map(messages => ({ messages })))("replaces the exact chat after a context notification, even without overlap: $messages", async ({ messages }) => {
    const other = cloudScopedId({ ...target, workspaceId: "33333333-3333-4333-8333-333333333333" }, "chat");
    useSessionsStore.getState().setSession(other, { ...BLANK, cwd: "/other", messages: [user("untouched")] });
    const unrelated = useSessionsStore.getState().sessions[other];
    useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, messages: [user("deleted")], sessionId: "old-execution", transcriptSource: "worker" });
    const h = harness(), stop = h.subscribeChanges();
    h.changed({ type: "DB_CHANGED", kinds: ["messages", "conversationContext"], chatIds: [id], workspaceIds: [folder], cloudWorkspace: folder });
    expect(slot()?.sessionId).toBeNull();
    h.resolve({ messages, source: "worker", complete: false, historyState: { revision: 1, beforeEpoch: "2" } });
    await h.flights.get(id);
    expect(slot()?.messages).toEqual(messages);
    expect(slot()?.transcriptHistoryState).toEqual({ revision: 1, beforeEpoch: "2" });
    expect(useSessionsStore.getState().sessions[other]).toBe(unrelated);
    stop();
  });
  it("refuses a lagging mirror during a known reset and never wakes a sleeping worker", async () => {
    const before = [user("deleted")];
    useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, messages: before, transcriptSource: "worker" });
    const passive = harness(false), stop = passive.subscribeChanges();
    passive.changed({ type: "DB_CHANGED", kinds: ["messages", "conversationContext"], chatIds: [id], cloudWorkspace: folder });
    expect(passive.read).not.toHaveBeenCalled(); stop();
    const h = harness(); h.reset(id);
    h.resolve({ messages: before, source: "control-plane", complete: true, historyState: { revision: 0 } });
    await h.flights.get(id);
    expect(slot()?.transcriptState).toBe("loading");
    expect(slot()?.transcriptReplacementPending).toBe(true);
    h.read.mockResolvedValueOnce({ messages: [], source: "worker", complete: true, historyState: { revision: 1 } });
    await h.hydrate(id);
    expect(slot()?.messages).toEqual([]);
    expect(slot()?.transcriptReplacementPending).toBe(false);
  });
  it("retires a held pre-cut window without letting it overwrite the confirmed cut", async () => {
    useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, transcriptState: "cold" });
    const h = harness(), old = deferred<Page>(); h.read.mockImplementationOnce(() => old.promise);
    const stale = h.hydrate(id); h.reset(id);
    h.resolve({ messages: [], source: "worker", complete: true, historyState: { revision: 1 } });
    await h.flights.get(id);
    old.resolve({ messages: [user("deleted")], source: "control-plane", complete: true, historyState: { revision: 0 } });
    await stale;
    expect(slot()?.messages).toEqual([]);
    expect(slot()?.transcriptHistoryState?.revision).toBe(1);
  });
  it("accepts a newer mirror cut without overlap and refuses older revisions thereafter", async () => {
    useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, messages: [user("old")], transcriptSource: "worker", transcriptHistoryState: { revision: 1 } });
    const h = harness(), pending = h.reconcile(id);
    h.resolve({ messages: [user("after-undo")], source: "control-plane", complete: false, historyState: { revision: 3, beforeEpoch: "4" } });
    await pending;
    expect(slot()?.messages.map(message => message.id)).toEqual(["after-undo"]);
    h.read.mockResolvedValueOnce({ messages: [user("stale")], source: "control-plane", complete: true, historyState: { revision: 2 } });
    await h.reconcile(id);
    expect(slot()?.messages.map(message => message.id)).toEqual(["after-undo"]);
    expect(slot()?.transcriptHistoryState?.revision).toBe(3);
  });
});

// The message outbox publishes only into a slot of the message's own workspace (cloud-prompt-runtime.test.ts).
describe("a cloud chat's first slot", () => {
  it("names the workspace of a chat that was just created here, before its machine is ready", async () => {
    markFreshCloudChat(id, folder);
    const h = harness();
    await h.hydrate(id);
    expect(h.read).not.toHaveBeenCalled();
    expect(slot()).toMatchObject({ cwd: folder, transcriptState: "resident", sessionId: null });
  });
  it.each([undefined, "cold" as const])("names it for a chat of an earlier run while its history is still read (slot: %s)", async state => {
    if (state) useSessionsStore.getState().setSession(id, { ...BLANK, transcriptState: state });
    void harness().hydrate(id);
    expect(slot()).toMatchObject({ cwd: folder, transcriptState: "loading" });
  });
  it("leaves the folder of a Local chat to its session", async () => {
    void harness().hydrate("local-chat");
    expect(useSessionsStore.getState().sessions["local-chat"]?.cwd).toBeNull();
  });
});

describe("cloud cached transcript hydration", () => {
  it("shows an unreadable history message for just the affected chat", async () => {
    const other = cloudScopedId(target, "healthy");
    useSessionsStore.getState().setSession(other, { ...BLANK, cwd: folder, messages: [agent("healthy")] });
    const healthy = useSessionsStore.getState().sessions[other];
    useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, transcriptState: "cold" });
    const h = harness();
    h.read.mockRejectedValueOnce(new WorkspaceOpError({
      type: "WORKSPACE_ERROR", op: "messages.window", code: "CLOUD_CHAT_UNREADABLE",
      message: "This is an unreadable persisted chat. Its data has been retained.",
    }));
    await h.hydrate(id);
    expect(slot()?.transcriptReadError).toBe("This chat’s saved history is unreadable. Its data has been retained.");
    expect(useSessionsStore.getState().sessions[other]).toBe(healthy);
  });

  it.each([
    { leading: false, runningSummary: false }, { leading: true, runningSummary: false },
    { leading: false, runningSummary: true }, { leading: true, runningSummary: true },
  ])("accepts the worker's final diff through the mirror after its live update was lost (leading: $leading, running summary: $runningSummary)", async ({ leading, runningSummary }) => {
    const directory = await mkdtemp(join(tmpdir(), "turn-summary-mirror-"));
    const worker = await SessionStore.open(directory, folder);
    try {
      await worker.upsert({ id: "chat", folder: "/workspace", agentId: "claude", createdAt: 1 });
      await worker.enqueue("chat", { requestId: "send", userMessageId: "opening", prompt: [{ type: "text", text: "Edit file" }], startedAt: 1 });
      await worker.claim("chat");
      const initialOpening = worker.snapshot("chat")!.messages[0];
      const turn: TurnInfo = { chatId: "chat", turnId: "opening", folder: "/workspace", workspaceId: target.workspaceId,
        agentId: "claude", ord: 1, summary: "Edit file", startedAt: 1, endedAt: null, status: "running",
        stopReason: null, preSnapshot: "before", postSnapshot: null, files: [] };
      await worker.saveTurn(turn);
      await worker.fold("chat", { sessionId: "native", update: { sessionUpdate: "agent_message_chunk",
        messageId: "answer", content: { type: "text", text: "File changed" } } });
      const before = worker.snapshot("chat")!.messages;
      // The live prompt is published before Git capture saves its running summary.
      if (!runningSummary) before[0] = initialOpening;
      storeSlot(before);
      function storeSlot(messages: AgentMessage[]) {
        useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, status: "ready", transcriptState: "resident",
          transcriptSource: "worker", messages: leading ? messages.slice(1) : messages,
          leadingPrompt: leading ? messages[0] as AgentTextMessage : null });
      }
      await worker.finish("chat", "send", { stopReason: "end_turn" });
      const finalized = await worker.saveTurn({ ...turn, endedAt: 2, status: "completed", stopReason: "end_turn", postSnapshot: "after",
        files: [{ path: "file.ts", status: "modified", additions: 3, deletions: 1 }] });
      // Use the producer's serialized snapshots. A hand-built timestamp would
      // conceal the missing freshness stamp on mutable opening summaries.
      const next = worker.snapshot("chat")!.messages;
      const h = harness(), pending = h.reconcile(id);
      h.resolve({ source: "control-plane", complete: !leading, messages: leading ? next.slice(1) : next,
        ...(leading ? { leadingPrompt: finalized } : {}) });
      await pending;
      const turns = groupMessagesIntoTurns(presentLeadingPrompt(slot().messages, slot().leadingPrompt));
      expect(turns).toHaveLength(1);
      expect(turns[0].recordedSummary?.files).toEqual([{ path: "file.ts", status: "modified", additions: 3, deletions: 1 }]);
    } finally { await worker.flush(); await rm(directory, { recursive: true, force: true }); }
  });

  it("captures once after settlement, never per stream chunk, and preserves a confirmed cache through cold/loading slots", () => {
    vi.useFakeTimers();
    const remember = vi.spyOn(caches.cloudTranscriptCache, "remember");
    const stop = harness().subscribe();
    try {
      useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, status: "streaming", transcriptState: "resident", transcriptSource: "worker", messages: [user("prompt")] });
      for (let chunk = 0; chunk < 5; chunk++) {
        useSessionsStore.getState().patchSession(id, { messages: [user("prompt"), agent("answer", "chunk ".repeat(chunk + 1))] });
        vi.advanceTimersByTime(1000);
      }
      expect(remember).not.toHaveBeenCalled();
      useSessionsStore.getState().patchSession(id, { status: "ready" });
      vi.advanceTimersByTime(750);
      expect(remember).toHaveBeenCalledTimes(1);
      const confirmed = caches.cloudTranscriptCache.peek(id);
      for (const transcriptState of ["cold", "loading"] as const)
        presentation.rememberTranscript(id, { ...slot(), transcriptState, messages: [] }, folder);
      expect(caches.cloudTranscriptCache.peek(id)).toBe(confirmed);
      useSessionsStore.getState().patchSession(id, { messages: [agent("optimistic")], cloudPromptPending: true });
      vi.advanceTimersByTime(750);
      expect(caches.cloudTranscriptCache.peek(id)).toBe(confirmed);
    } finally { stop(); }
  });

  it("allows a replacement account to hydrate before the retired account's network read returns", async () => {
    const h = harness(), stop = h.subscribe();
    try {
      const old = h.hydrate(id);
      caches.cloudTranscriptCache.bindOwner("account-b", true);
      useSessionsStore.getState().removeSession(id);
      caches.cloudTranscriptCache.bindOwner(owner, true);
      void h.hydrate(id);
      expect(h.read).toHaveBeenCalledTimes(2);
      h.resolve({ messages: [], source: "control-plane", complete: true });
      await old;
    } finally { stop(); }
  });
  it("keeps the opening prompt beside a cached tail that begins inside a long turn", () => {
    const leading = user("opening"), messages = [agent("tail")];
    caches.cloudTranscriptCache.remember(id, folder, { messages, leadingPrompt: leading, source: "control-plane" });
    void harness().hydrate(id);
    expect(slot()?.leadingPrompt).toBe(leading);
  });
  it("hydrates the cloud window's existing opening-prompt field and captures it beside a long tail", async () => {
    const h = harness(), pending = h.hydrate(id), leadingPrompt = user("opening");
    h.resolve({ messages: [agent("tail")], leadingPrompt, source: "worker", complete: false });
    await pending;
    expect(slot()?.leadingPrompt).toBe(leadingPrompt);
    presentation.rememberTranscript(id, slot(), folder);
    expect(caches.cloudTranscriptCache.peek(id)?.leadingPrompt).toBe(leadingPrompt);
  });
  it("applies an edited opening prompt when the cloud tail itself is unchanged", async () => {
    const messages = [agent("tail")], opening = user("opening");
    useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, messages, leadingPrompt: opening,
      transcriptState: "resident", transcriptSource: "control-plane" });
    const h = harness(), pending = h.reconcile(id), leadingPrompt = { ...opening, text: "edited opening" };
    h.resolve({ messages: structuredClone(messages), leadingPrompt, source: "control-plane", complete: false });
    await pending;
    expect(slot()?.messages).toBe(messages);
    expect(slot()?.leadingPrompt).toBe(leadingPrompt);
  });
  it("paints the cached window synchronously while every bridge/network promise is held", () => {
    const messages = [user("prompt"), agent("answer")];
    caches.cloudTranscriptCache.remember(id, folder, { messages, leadingPrompt: null, source: "control-plane" });
    const h = harness();
    void h.hydrate(id);
    expect(slot()?.messages).toBe(messages);
    expect(slot()).toMatchObject({ transcriptState: "loading", transcriptPresentation: { source: "cache" }, sessionId: null });
    expect(hasTranscriptPresentation(slot())).toBe(true);
    expect(canApplyTranscriptRead(slot(), slot())).toBe(false);
    expect(h.read).toHaveBeenCalledTimes(1);
  });

  it("paints a disk result before the authoritative read settles", async () => {
    const disk = deferred<caches.LocalTranscriptWindow | null>();
    vi.spyOn(caches.cloudTranscriptCache, "read").mockReturnValueOnce(disk.promise);
    const h = harness(), pending = h.hydrate(id);
    const messages = [user("prompt"), agent("answer")];
    disk.resolve({ messages, leadingPrompt: null, source: "control-plane" });
    await disk.promise; await Promise.resolve();
    expect(slot()?.messages).toBe(messages);
    expect(slot()?.transcriptState).toBe("loading");
    h.resolve({ messages: structuredClone(messages), source: "control-plane", complete: true });
    await pending;
    expect(slot()?.messages).toBe(messages);
  });

  it("keeps unchanged references, replaces edits and drops deleted rows on complete revalidation", async () => {
    const messages = [user("prompt"), agent("edited", "before"), agent("deleted")];
    caches.cloudTranscriptCache.remember(id, folder, { messages, leadingPrompt: null, source: "control-plane" });
    const h = harness(), pending = h.hydrate(id);
    h.resolve({ source: "control-plane", complete: true, messages: [structuredClone(messages[0]), agent("edited", "after")] });
    await pending;
    expect(slot()?.messages[0]).toBe(messages[0]);
    expect(slot()?.messages.map(message => message.id)).toEqual(["prompt", "edited"]);
    expect(slot()?.messages[1]).toMatchObject({ text: "after" });
    expect(slot()).toMatchObject({ transcriptState: "resident", transcriptPresentation: null });
  });

  it.each([{ messages: [] }, { messages: [agent("deleted")] }])("accepts a complete authoritative empty window over rows or a retained history hint: $messages", async ({ messages }) => {
    useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, messages, hasTranscript: true, transcriptState: "resident", transcriptSource: "control-plane" });
    const h = harness(), pending = h.reconcile(id);
    h.resolve({ messages: [], source: "control-plane", complete: true });
    await pending;
    expect(slot()?.messages).toEqual([]);
    expect(slot()?.hasTranscript).toBe(false);
  });

  it("does not replace a more recent worker window with a lagging mirror", async () => {
    const messages = [user("prompt"), agent("answer", "Latest worker output")];
    caches.cloudTranscriptCache.remember(id, folder, { messages, leadingPrompt: null, source: "worker" });
    const h = harness(), pending = h.hydrate(id);
    h.resolve({ source: "control-plane", complete: true, messages: [user("prompt")] });
    await pending;
    expect(slot()?.messages).toBe(messages);
    expect(slot()).toMatchObject({ transcriptState: "loading", transcriptPresentation: { source: "cache" } });
    expect(hasTranscriptPresentation(slot())).toBe(true);
  });

  it.each([undefined, 0, 1])("refuses a changed mirror row without a stamp newer than the live opening's creation (%s)", async updatedAt => {
    const messages = [user("prompt"), agent("answer")];
    useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, messages, transcriptState: "resident", transcriptSource: "worker" });
    const h = harness(), pending = h.reconcile(id);
    h.resolve({ source: "control-plane", complete: true, messages: [{ ...user("prompt"), text: "Different content", updatedAt }, messages[1]] });
    await pending;
    expect(slot().messages).toBe(messages);
  });

  it("confirms a worker cache when the mirror catches up without replacing unchanged rows", async () => {
    const messages = [user("prompt"), agent("answer")];
    caches.cloudTranscriptCache.remember(id, folder, { messages, leadingPrompt: null, source: "worker" });
    const h = harness(), pending = h.hydrate(id);
    h.resolve({ source: "control-plane", complete: true, messages: structuredClone(messages) });
    await pending;
    expect(slot()?.messages).toBe(messages);
    expect(slot()?.transcriptPresentation).toBeNull();
  });

  it("confirms a shortened disk window when the mirror contains the original worker content", async () => {
    const messages: AgentMessage[] = [user("prompt"), { id: "tool", kind: "tool", toolCallId: "tool", title: "Read",
      toolKind: "read", status: "completed", createdAt: 2, updatedAt: 3, rawOutput: "x".repeat(100_000) }];
    const encoded = caches.encodeCloudTranscriptWindow({ messages, leadingPrompt: null, source: "worker" })!;
    const disk = caches.decodeCloudTranscriptWindow(encoded.json)!;
    expect(encoded.bytes).toBeLessThan(100_000);
    caches.cloudTranscriptCache.remember(id, folder, disk);
    const h = harness(), pending = h.hydrate(id);
    h.resolve({ messages: structuredClone(messages), source: "control-plane", complete: true });
    await pending;
    expect(slot()?.transcriptPresentation).toBeNull();
    expect(slot()?.messages).toEqual(messages);
  });

  it("does not mistake a matching shortened prefix for the worker's original content", async () => {
    const message: AgentMessage = { id: "tool", kind: "tool", toolCallId: "tool", title: "Read", toolKind: "read",
      status: "completed", createdAt: 2, updatedAt: 3, rawOutput: "x".repeat(100_000) + "new ending" };
    const encoded = caches.encodeCloudTranscriptWindow({ messages: [message], leadingPrompt: null, source: "worker" })!;
    caches.cloudTranscriptCache.remember(id, folder, caches.decodeCloudTranscriptWindow(encoded.json)!);
    const h = harness(), pending = h.hydrate(id);
    h.resolve({ messages: [{ ...message, rawOutput: "x".repeat(100_000) + "old ending" }], source: "control-plane", complete: true });
    await pending;
    expect(slot()?.transcriptPresentation).toEqual({ source: "cache" });
    expect(slot()?.transcriptState).toBe("loading");
  });

  it("keeps a cached prefix when revalidation covers only a partial tail", async () => {
    const messages = [user("prompt"), agent("earlier"), agent("tail")];
    caches.cloudTranscriptCache.remember(id, folder, { messages, leadingPrompt: null, source: "control-plane" });
    const h = harness(), pending = h.hydrate(id);
    h.resolve({ source: "control-plane", complete: false, messages: [agent("tail", "edited")] });
    await pending;
    expect(slot()?.messages.map(message => message.id)).toEqual(["prompt", "earlier", "tail"]);
    expect(slot()?.messages[0]).toBe(messages[0]);
    expect(slot()?.messages[2]).toMatchObject({ text: "edited" });
  });

  it("does not confirm or erase a cached window from an incomplete empty response", async () => {
    const messages = [user("prompt"), agent("answer")];
    caches.cloudTranscriptCache.remember(id, folder, { messages, leadingPrompt: null, source: "control-plane" });
    const h = harness(), pending = h.hydrate(id);
    h.resolve({ source: "control-plane", complete: false, messages: [] });
    await pending;
    expect(slot()?.messages).toBe(messages);
    expect(slot()).toMatchObject({ transcriptState: "loading", transcriptPresentation: { source: "cache" } });
  });

  it("fences late disk and network results across account A → B → A even after the slot is recreated", async () => {
    const disk = deferred<caches.LocalTranscriptWindow | null>();
    vi.spyOn(caches.cloudTranscriptCache, "read").mockReturnValueOnce(disk.promise);
    const h = harness(), pending = h.hydrate(id);
    caches.cloudTranscriptCache.bindOwner("account-b", true);
    caches.cloudTranscriptCache.bindOwner(owner, true);
    useSessionsStore.getState().removeSession(id);
    useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, transcriptState: "loading" });
    disk.resolve({ ...{ messages: [agent("retired-cache")], leadingPrompt: null }, source: "worker" });
    await disk.promise; await Promise.resolve();
    h.resolve({ source: "worker", complete: true, messages: [agent("retired-network")] });
    await pending;
    expect(slot()?.messages).toEqual([]);
    expect(slot()?.transcriptPresentation).toBeNull();
  });
});

describe("cloud transcript retries", () => {
  it.each([Object.assign(new Error("Unavailable"), { status: 503 }), new TypeError("Failed to fetch")])(
    "surfaces a sustained Cloud history outage after three failed reads and recovers in the background: %s", async error => {
      vi.useFakeTimers();
      useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, transcriptState: "cold", hasTranscript: true });
      const h = harness();
      h.read.mockRejectedValueOnce(error).mockRejectedValueOnce(error).mockRejectedValueOnce(error);
      await h.hydrate(id);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(slot()?.transcriptReadError).toBeNull();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(slot()?.transcriptReadError).toBe("Chat history isn’t available yet.");
      expect(h.rereads.waiting(id)).toBe(true);
      await h.hydrate(id);
      expect(h.read).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(h.read).toHaveBeenCalledTimes(4);
      expect(slot()?.transcriptReadError).toBe("Chat history isn’t available yet.");
      h.resolve({ messages: [user("restored")], source: "control-plane", complete: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(slot()).toMatchObject({ transcriptState: "resident", transcriptReadError: null, messages: [user("restored")] });
    },
  );

  it.each([0, 3_500])("lets manual Retry take over client backoff after Retry-After (%i ms)", async retryAfterMs => {
    vi.useFakeTimers();
    useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, transcriptState: "cold" });
    const h = harness();
    const error = Object.assign(new Error("Unavailable"), { status: 503 });
    h.read.mockRejectedValueOnce(error).mockRejectedValueOnce(error)
      .mockRejectedValueOnce(Object.assign(new Error("Unavailable"), { status: 503, retryAfterMs }));
    await h.hydrate(id);
    await vi.advanceTimersByTimeAsync(3_000);
    if (retryAfterMs) {
      await h.hydrate(id, { retry: true });
      expect(slot()?.transcriptRetryAt).toBe(Date.now() + retryAfterMs);
      expect(h.read).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(retryAfterMs - 1);
      expect(h.read).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.read).toHaveBeenCalledTimes(4);
    }
    const manual = h.hydrate(id, { retry: true });
    expect(h.read).toHaveBeenCalledTimes(4);
    const duplicate = h.hydrate(id, { retry: true });
    expect(duplicate).toBe(manual);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(h.read).toHaveBeenCalledTimes(4);
    h.resolve({ messages: [user("restored")], source: "control-plane", complete: true });
    await manual;
    expect(slot()?.transcriptReadError).toBeNull();
  });

  it("keeps a reopened transcript loading quietly after an HTTP 429", async () => {
    vi.useFakeTimers();
    useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, transcriptState: "cold" });
    const h = harness();
    h.read.mockRejectedValueOnce(Object.assign(new Error("Rate limited"), { status: 429, retryAfterMs: 3_000 }));
    await h.hydrate(id);
    expect(slot()).toMatchObject({ transcriptState: "loading", transcriptReadError: null });
    await h.hydrate(id);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(h.read).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.read).toHaveBeenCalledTimes(2);
    h.resolve({ messages: [user("restored")], source: "control-plane", complete: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(slot()).toMatchObject({ transcriptState: "resident", messages: [user("restored")] });
  });

  it("retries a failed cloud window read, paced, and lets change notices wait for that retry", async () => {
    vi.useFakeTimers();
    try {
      useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, transcriptState: "resident", messages: [user("a")], transcriptSource: "worker" });
      const h = harness(), stop = h.subscribeChanges();
      h.read.mockRejectedValueOnce(new Error("Cloud worker is reconnecting"));
      await h.reconcile(id);
      expect(h.rereads.waiting(id)).toBe(true);
      // A change notice while the retry waits is counted, not read at once.
      const reads = h.read.mock.calls.length;
      h.changed({ type: "DB_CHANGED", kinds: ["messages"], chatIds: [id], cloudWorkspace: folder });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.read.mock.calls.length).toBe(reads);
      expect(h.rereads.take(id)).toBe(true);
      // The paced retry runs the real reconcile, which reads again and applies the newer window.
      h.rerun.mockImplementation((chatId: string) => h.reconcile(chatId));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.rerun).toHaveBeenCalledWith(id);
      expect(h.read.mock.calls.length).toBe(reads + 1);
      h.resolve({ messages: [user("a"), user("b")], source: "worker", complete: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(slot()?.messages.map(message => message.id)).toEqual(["a", "b"]);
      stop();
    } finally { vi.useRealTimers(); }
  });
});
