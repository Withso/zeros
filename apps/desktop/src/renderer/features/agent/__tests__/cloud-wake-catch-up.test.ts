// After a wake the workspace client announces a change naming no chat (peer open, list re-read, reconnect catch-up).
// Run the production DB_CHANGED subscription and transcript reread against the real stores and count window reads.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cloudScopedId, cloudWorkspaceKey, isCloudWorkspace, parseCloudScopedId } from "../../../platform/bridge/cloud-workspace-key";
import { BLANK, mergeWindowedTail, useSessionsStore } from "../sessions-store";
import { reconcileHistoryMessages } from "../history-message-identity";
import { messageSnapshotsEqual, retainMessageReferences } from "../message-persistence-tracker";
import { canApplyTranscriptRead, invalidateTranscriptRequest, isCurrentTranscriptRequest, releaseTranscriptRequest } from "../transcript-retention";
import type { AgentTextMessage } from "../use-agent-session";
import * as caches from "../../../state/local-transcript-cache";
import * as presentation from "../local-transcript-presentation";
import { remoteFolderForChatId } from "../../../state/remote-destination";
import { chatChangeTargets } from "../../../state/chat-change-targets";
import { TranscriptRereads, transcriptNoticeReader } from "../transcript-rereads";
import { cloudRetryAfterMs, retryableCloudRequest } from "../../../platform/cloud-request-retry";
import { CloudCatchUp, isCloudCatchUp } from "../cloud-catch-up";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const folder = cloudWorkspaceKey(target);
const [shown, second, third, fourth, evicted] = ["a", "b", "c", "d", "e"].map(chat => cloudScopedId(target, chat));
const local = "local-chat", localFolder = "/Users/me/repo";
const owner = JSON.stringify(["https://api.example.test", "account-a"]);
const user = (id: string): AgentTextMessage => ({ id, kind: "text", role: "user", text: id, createdAt: 1 });

const ast = ts.createSourceFile("sessions-provider.tsx", readFileSync(new URL("../sessions-provider.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let reconcileSource = "", changedSubscription = "";
(function collect(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(ast) === "reconcileChatMessages" && node.initializer && ts.isCallExpression(node.initializer))
    reconcileSource = node.initializer.arguments[0]!.getText(ast);
  if (ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect" &&
      node.arguments[0]?.getText(ast).includes('bridge.on("DB_CHANGED"')) changedSubscription = node.arguments[0].getText(ast);
  ts.forEachChild(node, collect);
})(ast);
const code = ts.transpileModule(`globalThis.reconcileChatMessages = ${reconcileSource};\nglobalThis.subscribeChanges = ${changedSubscription};`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function harness() {
  const reads: string[] = [];
  let open = 0, peak = 0;
  const pending: Array<() => void> = [];
  const persistMessageWindow = vi.fn((chatId: string) => {
    reads.push(chatId); open++; peak = Math.max(peak, open);
    return new Promise(resolve => pending.push(() => { open--; resolve({ messages: [user(`${chatId}-latest`)], source: "worker", complete: false }); }));
  });
  let changed: (message: unknown) => void = () => {};
  const rereads = new TranscriptRereads(), warn = vi.fn();
  let visible = true;
  const context: Record<string, unknown> = {
    console: { warn }, parseCloudScopedId, isCloudWorkspace, HYDRATE_WINDOW: 200, cloudRetryAfterMs, retryableCloudRequest,
    reconcileHistoryMessages, messageSnapshotsEqual, retainMessageReferences, isCurrentTranscriptRequest, releaseTranscriptRequest,
    canApplyTranscriptRead, invalidateTranscriptRequest, mergeWindowedTail, canBackgroundSyncCloudWorkspace: () => true,
    transcriptNoticeReader, chatChangeTargets, remoteFolderForChatId, isCloudCatchUp, transcriptRereadsRef: { current: rereads },
    reconcileInFlightRef: { current: new Map() }, pendingHydratesRef: { current: { nudge: vi.fn() } }, sendQueueRef: { current: new Map() },
    getStore: useSessionsStore.getState, persistMessageWindow, ...caches, ...presentation, resetConversationContext: vi.fn(),
    bridge: { on: (_type: string, fn: (message: unknown) => void) => { changed = fn; return () => {}; } },
  };
  vm.runInNewContext(code, context);
  const reconcile = context.reconcileChatMessages as (chatId: string) => Promise<void>;
  context.reconcileChatMessagesRef = { current: reconcile };
  const catchUp = new CloudCatchUp({
    noticed: chatId => rereads.noticed(chatId), owes: chatId => rereads.take(chatId),
    resident: chatId => useSessionsStore.getState().sessions[chatId]?.transcriptState === "resident",
    visible: () => visible, read: chatId => reconcile(chatId), readEnded: chatId => rereads.readEnded(chatId),
  });
  context.cloudCatchUpRef = { current: catchUp };
  const unsubscribe = (context.subscribeChanges as () => () => void)();
  // Every read applied: a failed one would warn and hand its retry to a timer.
  const stop = () => { unsubscribe(); expect(warn).not.toHaveBeenCalled(); };
  const ticks = async () => { for (let round = 0; round < 10; round++) await new Promise(resolve => setTimeout(resolve, 0)); };
  /** Answers only the oldest window read still out. */
  const answerOne = async () => { await ticks(); pending.shift()?.(); await ticks(); };
  const settle = async () => { for (let round = 0; round < 20; round++) { await new Promise(resolve => setTimeout(resolve, 0)); pending.splice(0).forEach(finish => finish()); } };
  return { reads, peak: () => peak, ticks, answerOne, catchUp, settle, stop, changed: (message: unknown) => changed(message), hide: (value: boolean) => { visible = !value; } };
}

beforeEach(() => {
  useSessionsStore.getState().clearAll();
  caches.cloudTranscriptCache.bindOwner(owner, true);
  caches.cloudTranscriptCache.resetForTesting();
  for (const id of [shown, second, third, fourth]) useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, transcriptState: "resident", messages: [user(`${id}-old`)] });
  useSessionsStore.getState().setSession(evicted, { ...BLANK, cwd: folder, transcriptState: "cold" });
  useSessionsStore.getState().setSession(local, { ...BLANK, cwd: localFolder, transcriptState: "resident", messages: [user("local-old")] });
});
afterEach(() => { caches.cloudTranscriptCache.resetForTesting(); vi.restoreAllMocks(); });

// What the workspace client publishes in one wake: its peer opens, the catalog turns ready and the list is re-read,
// and the relay reconnects once.
const wake = [
  { type: "DB_CHANGED", kinds: ["chats", "messages", "workspaces", "git", "files"], workspaceId: folder, workspaceIds: [folder], cloudWorkspace: folder },
  { type: "DB_CHANGED", kinds: ["chats", "messages"], workspaceId: folder, workspaceIds: [folder], cloudWorkspace: folder },
  { type: "DB_CHANGED", kinds: ["chats", "messages", "workspaces", "git", "files"], workspaceId: folder, workspaceIds: [folder], cloudWorkspace: folder },
];

it("after a wake reads only the chat on screen, one read at a time, and the others when they are opened", async () => {
  const h = harness();
  h.catchUp.shown(new Set([shown]));
  for (const message of wake) h.changed(message);
  await h.settle();
  // Before: every resident chat of the workspace read at once, twice each (8 reads, 4 at a time).
  expect(h.reads).toEqual([shown, shown]);
  expect(h.peak()).toBe(1);
  expect(useSessionsStore.getState().sessions[shown]!.messages.map(message => message.id)).toEqual([`${shown}-latest`]);
  // A chat that is not in memory is only marked: it reads in full when opened.
  expect(useSessionsStore.getState().sessions[evicted]).toMatchObject({ transcriptDirty: true, hasTranscript: true });
  expect(useSessionsStore.getState().sessions[second]!.messages.map(message => message.id)).toEqual([`${second}-old`]);
  // Opening a background chat reads it once; the rest stay unread until they are opened.
  h.catchUp.shown(new Set([shown, second]));
  await h.settle();
  expect(h.reads).toEqual([shown, shown, second]);
  h.catchUp.shown(new Set([second]));
  await h.settle();
  expect(h.reads).toEqual([shown, shown, second]);
  h.stop();
});

it("waits while the window is hidden and reads the chat on screen when it is shown", async () => {
  const h = harness();
  h.catchUp.shown(new Set([shown]));
  h.hide(true);
  h.changed(wake[0]);
  await h.settle();
  expect(h.reads).toEqual([]);
  h.hide(false);
  h.catchUp.shown();
  await h.settle();
  expect(h.reads).toEqual([shown]);
  h.stop();
});

it("keeps reading a named cloud change and every Local change as before", async () => {
  const h = harness();
  h.catchUp.shown(new Set([shown]));
  h.changed({ type: "DB_CHANGED", kinds: ["messages"], chatIds: [third], workspaceId: folder, cloudWorkspace: folder });
  h.changed({ type: "DB_CHANGED", kinds: ["messages"] });
  await h.settle();
  expect(h.reads.sort()).toEqual([local, third].sort());
  h.stop();
});

it("moves on to the next chat on screen after one read, while a busy chat's further reads continue", async () => {
  const h = harness();
  h.catchUp.shown(new Set([shown, second]));
  h.changed(wake[0]);
  await h.ticks();
  expect(h.reads).toEqual([shown]);
  // Its turn runs on another device: a named change arrives while its catch-up read is out, so it reads again.
  h.changed({ type: "DB_CHANGED", kinds: ["messages"], chatIds: [shown], workspaceId: folder, cloudWorkspace: folder });
  await h.answerOne();
  // Before: the other pane waited for the busy chat's chain of reads to end.
  expect(h.reads).toEqual([shown, shown, second]);
  await h.settle();
  expect(h.reads).toEqual([shown, shown, second]);
  h.stop();
});
