// A cloud turn streams for many minutes. When the relay drops and reconnects mid-turn, the updates sent while away
// never arrive. Run the production DB_CHANGED subscription and transcript reread against the real stores: the
// reconnect's catch-up must repair the streaming transcript from the worker's window, without reading on every notice.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cloudScopedId, cloudWorkspaceKey, isCloudWorkspace, parseCloudScopedId } from "../../../platform/bridge/cloud-workspace-key";
import { BLANK, mergeWindowedTail, useSessionsStore } from "../sessions-store";
import { reconcileHistoryMessages } from "../history-message-identity";
import { messageSnapshotsEqual, retainMessageReferences } from "../message-persistence-tracker";
import { canApplyTranscriptRead, invalidateTranscriptRequest, isCurrentTranscriptRequest, releaseTranscriptRequest } from "../transcript-retention";
import type { AgentMessage, AgentTextMessage, AgentToolMessage } from "../use-agent-session";
import * as caches from "../../../state/local-transcript-cache";
import * as presentation from "../local-transcript-presentation";
import { chatChangeTargets } from "../../../state/chat-change-targets";
import { TranscriptRereads, transcriptNoticeReader } from "../transcript-rereads";
import { cloudRetryAfterMs, retryableCloudRequest } from "../../../platform/cloud-request-retry";
import { CloudCatchUp, isCloudCatchUp } from "../cloud-catch-up";
import { mergeStreamingWindow } from "../cloud-stream-gap";
import { projectCloudPromptSession } from "../cloud-prompt-presentation";
import { groupMessagesIntoTurns } from "../turn-grouping";
import { WorkspaceRuntimeClient, type CloudPeer } from "../../../platform/bridge/workspace-runtime-client";
import type { BridgeMessage } from "../../../platform/bridge/messages";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const folder = cloudWorkspaceKey(target);
const chat = cloudScopedId(target, "d4");
const owner = JSON.stringify(["https://api.example.test", "account-a"]);
const prompt: AgentTextMessage = { id: "user", kind: "text", role: "user", text: "Run three long commands", createdAt: 1_000 };
const tool = (id: string, status: AgentToolMessage["status"], createdAt: number, command = "timeout 590 sha256sum /dev/zero"): AgentToolMessage => ({
  id: `tool-${id}`, kind: "tool", toolCallId: id, title: "Bash", toolKind: "execute", status, rawInput: { command }, createdAt, updatedAt: createdAt,
  ...(status === "completed" ? { rawOutput: { exitCode: 124 }, settledAt: createdAt + 590_000 } : {}),
});
const ids = (messages: AgentMessage[]) => messages.map(message => message.kind === "tool" ? `${message.toolCallId}:${message.status}` : message.id);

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

function harness(window: () => AgentMessage[] | Promise<AgentMessage[]>, options: { onScreen?: boolean; bridge?: WorkspaceRuntimeClient } = {}) {
  let reads = 0;
  const persistMessageWindow = vi.fn(async () => { reads++; return { messages: await window(), source: "worker", complete: false }; });
  let changed: (message: unknown) => void = () => {};
  const rereads = new TranscriptRereads(), warn = vi.fn();
  const context: Record<string, unknown> = {
    console: { warn }, parseCloudScopedId, isCloudWorkspace, HYDRATE_WINDOW: 200, cloudRetryAfterMs, retryableCloudRequest,
    reconcileHistoryMessages, messageSnapshotsEqual, retainMessageReferences, isCurrentTranscriptRequest, releaseTranscriptRequest,
    canApplyTranscriptRead, invalidateTranscriptRequest, mergeWindowedTail, mergeStreamingWindow, canBackgroundSyncCloudWorkspace: () => true,
    transcriptNoticeReader, chatChangeTargets, isCloudCatchUp, transcriptRereadsRef: { current: rereads },
    reconcileInFlightRef: { current: new Map() }, pendingHydratesRef: { current: { nudge: vi.fn() } }, sendQueueRef: { current: new Map() },
    getStore: useSessionsStore.getState, persistMessageWindow, ...caches, ...presentation, resetConversationContext: vi.fn(),
    bridge: options.bridge ?? { on: (_type: string, fn: (message: unknown) => void) => { changed = fn; return () => {}; } },
  };
  vm.runInNewContext(code, context);
  const reconcile = context.reconcileChatMessages as (chatId: string) => Promise<void>;
  context.reconcileChatMessagesRef = { current: reconcile };
  const catchUp = new CloudCatchUp({
    noticed: chatId => rereads.noticed(chatId), owes: chatId => rereads.owesRead(chatId),
    resident: chatId => useSessionsStore.getState().sessions[chatId]?.transcriptState === "resident",
    visible: () => true, read: chatId => reconcile(chatId), readEnded: chatId => rereads.readEnded(chatId),
  });
  catchUp.shown(new Set(options.onScreen === false ? [] : [chat]));
  context.cloudCatchUpRef = { current: catchUp };
  const unsubscribe = (context.subscribeChanges as () => () => void)();
  const settle = async () => { for (let round = 0; round < 20; round++) await new Promise(resolve => setTimeout(resolve, 0)); };
  return { reads: () => reads, rereads, settle, show: () => catchUp.shown(new Set([chat])), changed: (message: unknown) => changed(message), stop: () => { unsubscribe(); expect(warn).not.toHaveBeenCalled(); } };
}

/** What the workspace client publishes when its relay reconnects: a change naming no chat. */
const reconnect = { type: "DB_CHANGED", kinds: ["chats", "messages", "workspaces", "git", "files"], workspaceId: folder, workspaceIds: [folder], cloudWorkspace: folder };
const live = (update: Record<string, unknown>) => useSessionsStore.getState().applyBridgeUpdate({ sessionId: "exec", chatId: chat, update } as never);
const messages = () => useSessionsStore.getState().sessions[chat]!.messages;

beforeEach(() => {
  useSessionsStore.getState().clearAll();
  caches.cloudTranscriptCache.bindOwner(owner, true);
  caches.cloudTranscriptCache.resetForTesting();
  // Run 13 D4: the first long command was shown running before the network dropped.
  useSessionsStore.getState().setSession(chat, { ...BLANK, cwd: folder, transcriptState: "resident", status: "streaming", executionId: "exec", sessionId: "exec",
    transcriptSource: "worker", messages: [prompt, tool("bash-1", "pending", 2_000)] });
});
afterEach(() => { caches.cloudTranscriptCache.resetForTesting(); vi.restoreAllMocks(); });

it("repairs a streaming cloud transcript from the worker after a reconnect, then keeps applying live updates", async () => {
  // While away, the first command finished and the second started, finished, and the third and a parallel `date -u`
  // began (both issued in one model message; `date -u` runs after the third command).
  const worker = [prompt, tool("bash-1", "completed", 2_000), tool("bash-2", "completed", 592_000),
    tool("bash-3", "pending", 1_182_000), tool("date", "pending", 1_182_400, "date -u")];
  const h = harness(() => worker);
  // Before the reconnect the live stream delivers only what it can: an update for a row it never saw is dropped.
  live({ sessionUpdate: "tool_call_update", toolCallId: "bash-2", status: "completed" });
  expect(ids(messages())).toEqual(["user", "bash-1:pending"]);

  h.changed(reconnect);
  await h.settle();
  // Before: the streaming chat skipped its catch-up read and stayed stale until the turn ended.
  expect(h.reads()).toBe(1);
  expect(ids(messages())).toEqual(["user", "bash-1:completed", "bash-2:completed", "bash-3:pending", "date:pending"]);
  const date = messages().find(message => message.id === "tool-date")!;
  // A row keeps the worker's creation time (when the call was issued), not the time this Mac repaired it.
  expect(date.createdAt).toBe(1_182_400);
  expect(useSessionsStore.getState().sessions[chat]!.status).toBe("streaming");
  expect(h.rereads.streamGapOwed(chat)).toBe(false);

  // Live updates resume on the repaired rows.
  live({ sessionUpdate: "tool_call_update", toolCallId: "bash-3", status: "completed", rawOutput: { exitCode: 124 } });
  expect(ids(messages())).toEqual(["user", "bash-1:completed", "bash-2:completed", "bash-3:completed", "date:pending"]);
  h.stop();
});

it("reads once more when the turn's run becomes known while that read is out, as with the first message after opening", async () => {
  // Opened and sent at once: the worker began the turn, and asked its question, before this app reached it.
  useSessionsStore.getState().setSession(chat, { ...BLANK, cwd: folder, transcriptState: "resident", status: "streaming", executionId: null, sessionId: null,
    transcriptSource: "control-plane", messages: [prompt] });
  let taken = false;
  const h = harness(() => {
    // "running" for this turn arrives between the question and the answer.
    if (!taken) { taken = true; useSessionsStore.getState().patchSession(chat, { executionId: "exec", sessionId: "exec" }); }
    return [prompt, tool("ask", "in_progress", 2_000, "echo run")];
  });
  h.changed(reconnect);
  await h.settle();
  expect(ids(messages())).toEqual(["user", "ask:in_progress"]);
  expect(h.reads()).toBe(2);
  expect(h.rereads.streamGapOwed(chat)).toBe(false);
  h.stop();
});

/** A machine that answers for this workspace once the client reached it, and can say things before that. */
function machine(window: () => AgentMessage[] | Promise<AgentMessage[]>) {
  const handlers = new Map<string, Set<(message: BridgeMessage) => void>>();
  let reached!: () => void;
  const opening = new Promise<void>(resolve => { reached = resolve; });
  const peer = { scope: { ...target, root: "/workspace/repo", engineWorkspaceId: "local-main" }, release: () => {}, client: {
    status: "connected", send: () => {}, onStatusChange: () => () => {},
    on: (type: string, fn: (message: BridgeMessage) => void) => {
      const set = handlers.get(type) ?? new Set(); set.add(fn); handlers.set(type, set);
      return () => set.delete(fn);
    },
    request: async (message: { op: string }) => ({ type: "WORKSPACE_RESPONSE", op: message.op, result: message.op === "chats.list" ? { chats: [], chatDeletions: [] } : { messages: [] } }),
  } } as unknown as CloudPeer;
  const client = new WorkspaceRuntimeClient({ workspaces: () => [], historyRoot: () => "/workspace/repo", readHistory: async () => ({ chats: [], chatDeletions: [], revision: 1 }),
    open: async () => { await opening; return peer; } });
  const said: string[] = [];
  // As the provider does: "running" for the message binds its session, and every update goes to the transcript.
  client.on("AGENT_SESSION_UPDATE", raw => {
    const { chatId, executionId, notification } = raw as unknown as { chatId: string; executionId: string; notification: { update: { sessionUpdate: string; state?: string } } };
    said.push(notification.update.state ?? notification.update.sessionUpdate);
    if (notification.update.state === "running") useSessionsStore.getState().patchSession(chatId, { executionId, sessionId: executionId });
    useSessionsStore.getState().applyBridgeUpdate({ ...notification, chatId } as never);
  });
  const h = harness(window, { bridge: client });
  return { h, said, open: () => { const warmed = client.warmWorkspace(target); return { reach: async () => { reached(); await warmed; } }; },
    say: (update: Record<string, unknown>) => { for (const fn of handlers.get("AGENT_SESSION_UPDATE") ?? [])
      fn({ type: "AGENT_SESSION_UPDATE", chatId: "d4", executionId: "exec", notification: { sessionId: "exec", executionId: "exec", turnId: "user", update } } as never); },
    stop: () => { h.stop(); client.dispose(); } };
}

// Both orders recorded with a real computer: the chat opens while it sleeps, the message goes out by itself, and the turn
// already waits with its call when this app reaches the computer.
it.each([
  ["its own row, \"running\" and the call go out before the app has reached the computer", "early"],
  ["\"running\" comes while the history is on its way", "during"],
  ["\"running\" comes after the history", "after"],
] as const)("shows the first message's running call after opening a chat: %s", async (_, order) => {
  const before: AgentMessage[] = [{ ...prompt, id: "first", createdAt: 100 }, tool("old", "completed", 200), { id: "answer", kind: "text", role: "agent", text: "Ready.", createdAt: 300 }];
  useSessionsStore.getState().setSession(chat, { ...BLANK, cwd: folder, transcriptState: "resident", status: "streaming", executionId: "before-sleep", sessionId: "before-sleep",
    transcriptSource: "control-plane", messages: before,
    // The message just sent is only in the send queue. The chat adds it when it draws.
    cloudOutbox: { rows: [prompt], states: { user: "accepted" }, epochs: {}, pending: { user: true }, pendingId: "user", activeId: "user", pendingCount: 1, stopping: false, waiting: false } as never });
  const drawn = () => groupMessagesIntoTurns(projectCloudPromptSession(useSessionsStore.getState().sessions[chat]!).messages).map(turn => [turn.userPrompt?.id, ...ids(turn.providerEvents)]);
  expect(drawn()).toEqual([["first", "old:completed", "answer"], ["user"]]);
  const running = { sessionUpdate: "turn_state", turnId: "user", state: "running", startedAt: 1_500 };
  let reads = 0;
  const m = machine(() => {
    if (!reads++ && order === "during") m.say(running);
    return [...before, prompt, tool("ask", "in_progress", 2_000, "echo run")];
  });
  const opened = m.open();
  // The recorded order: message, "running" and call all go out before the client listens.
  if (order === "early") { m.say({ sessionUpdate: "user_message_recorded", message: prompt }); m.say(running); m.say({ sessionUpdate: "tool_call", toolCallId: "ask", title: "Bash", kind: "execute", status: "in_progress" }); }
  await opened.reach();
  await m.h.settle();
  if (order !== "during") m.say(running);
  // What the computer said before the app listened is gone: only the history has the call.
  expect(m.said).toEqual(["running"]);
  expect(drawn()).toEqual([["first", "old:completed", "answer"], ["user", "ask:in_progress"]]);
  m.say({ sessionUpdate: "tool_call_update", toolCallId: "ask", status: "completed" });
  m.say({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Done." } });
  expect(drawn()).toEqual([["first", "old:completed", "answer"], ["user", "ask:completed", expect.any(String)]]);
  m.stop();
});

it("reads nothing for named notices while the turn streams with no gap", async () => {
  const h = harness(() => [prompt, tool("bash-1", "pending", 2_000)]);
  for (let index = 0; index < 5; index++) h.changed({ type: "DB_CHANGED", kinds: ["messages"], chatIds: [chat], workspaceId: folder, cloudWorkspace: folder });
  await h.settle();
  expect(h.reads()).toBe(0);
  // One reconnect reads once; later named notices during the same turn still read nothing.
  h.changed(reconnect);
  await h.settle();
  h.changed({ type: "DB_CHANGED", kinds: ["messages"], chatIds: [chat], workspaceId: folder, cloudWorkspace: folder });
  await h.settle();
  expect(h.reads()).toBe(1);
  h.stop();
});

it("keeps rows that streamed in after the worker answered, after the repaired ones", async () => {
  let worker: AgentMessage[] = [];
  const h = harness(() => worker);
  // The worker's answer predates a row the live stream already delivered.
  worker = [prompt, tool("bash-1", "completed", 2_000), tool("bash-2", "pending", 592_000)];
  live({ sessionUpdate: "tool_call", toolCallId: "bash-3", title: "Bash", kind: "execute", status: "pending" });
  h.changed(reconnect);
  await h.settle();
  expect(ids(messages())).toEqual(["user", "bash-1:completed", "bash-2:pending", "bash-3:pending"]);
  h.stop();
});

it("merges only what the worker proves newer", () => {
  const text = (id: string, value: string, extra: Partial<AgentTextMessage> = {}): AgentTextMessage => ({ id, kind: "text", role: "agent", text: value, createdAt: 1, ...extra });
  const running = tool("a", "pending", 1), done = tool("a", "completed", 1);
  // A settled tool replaces a pending one; never the reverse.
  expect(mergeStreamingWindow([prompt, running], [prompt, done])[1]).toBe(done);
  expect(mergeStreamingWindow([prompt, done], [prompt, running])[1]).toBe(done);
  // A Background Task can reopen after it settles: the live copy stays.
  const task = { ...tool("t", "in_progress", 1), toolKind: "background_task" }, settledTask = { ...tool("t", "completed", 1), toolKind: "background_task" };
  expect(mergeStreamingWindow([task], [settledTask])[0]).toBe(task);
  // Text and prompts stay as they streamed: live deltas carry no offset, so the worker's copy is never taken mid-turn.
  const partial = text("m", "Hello"), longer = text("m", "Hello there");
  expect(mergeStreamingWindow([partial, running], [longer, done])).toEqual([partial, done]);
  expect(mergeStreamingWindow([running], [prompt, longer, done])).toEqual([done]);
  // Nothing in common: the live copy stays until the turn's end replaces it.
  const live = [prompt, running];
  expect(mergeStreamingWindow(live, [tool("z", "completed", 9)])).toBe(live);
  // Equal content keeps the same array, so nothing re-renders.
  expect(mergeStreamingWindow(live, [prompt, tool("a", "pending", 1)])).toBe(live);
  // Older history above the window stays.
  const older = text("old", "earlier turn");
  expect(ids(mergeStreamingWindow([older, prompt, running], [prompt, done, tool("b", "pending", 2)]))).toEqual(["old", "user", "a:completed", "b:pending"]);
});

it("puts a turn's first tool under its own prompt, also after earlier turns with tools and before a waiting message", () => {
  const said = (id: string, role: "user" | "agent"): AgentTextMessage => ({ id, kind: "text", role, text: id, createdAt: 1 });
  const ask = tool("ask", "in_progress", 9);
  expect(ids(mergeStreamingWindow([prompt], [prompt, ask]))).toEqual(["user", "ask:in_progress"]);
  const earlier = [said("first", "user"), tool("a", "completed", 1), said("answer", "agent"), said("second", "user")];
  expect(ids(mergeStreamingWindow(earlier, [...earlier.slice(0, 2), said("answer-worker", "agent"), earlier[3]!, ask])))
    .toEqual(["first", "a:completed", "answer", "second", "ask:in_progress"]);
  // A message that still waits comes after the running turn. The worker doesn't have it yet.
  expect(ids(mergeStreamingWindow([...earlier, said("waiting", "user")], [...earlier, ask])))
    .toEqual(["first", "a:completed", "answer", "second", "ask:in_progress", "waiting"]);
  // Calls of earlier turns that are not here stay away.
  expect(ids(mergeStreamingWindow([prompt], [said("old", "user"), tool("a", "completed", 1), prompt, ask]))).toEqual(["user", "ask:in_progress"]);
  // A message the send queue holds comes with its call, after earlier turns and before what this turn already streamed.
  const sent = said("sent", "user"), chunk = { ...said("chunk", "agent"), createdAt: 20 }, later = { ...sent, createdAt: 10 };
  expect(ids(mergeStreamingWindow([...earlier, chunk], [...earlier, later, ask], new Set(["sent"]))))
    .toEqual(["first", "a:completed", "answer", "second", "sent", "ask:in_progress", "chunk"]);
  // A prompt this app doesn't show is never added, nor is a tool without any place of its own.
  expect(ids(mergeStreamingWindow([said("second", "user")], [said("other", "user"), tool("b", "pending", 1)]))).toEqual(["second"]);
});

it("leaves a hidden streaming chat unread after a reconnect, and repairs it once it comes on screen", async () => {
  const worker = [prompt, tool("bash-1", "completed", 2_000), tool("bash-2", "pending", 592_000)];
  const h = harness(() => worker, { onScreen: false });
  h.changed(reconnect);
  await h.settle();
  // A named notice for the hidden chat while its turn streams still reads nothing.
  h.changed({ type: "DB_CHANGED", kinds: ["messages"], chatIds: [chat], workspaceId: folder, cloudWorkspace: folder });
  await h.settle();
  expect(h.reads()).toBe(0);
  expect(ids(messages())).toEqual(["user", "bash-1:pending"]);

  h.show();
  await h.settle();
  expect(h.reads()).toBe(1);
  expect(ids(messages())).toEqual(["user", "bash-1:completed", "bash-2:pending"]);
  h.stop();
});

it("adds nothing twice when live events the worker's answer already holds arrive after it", async () => {
  // The worker's answer already includes the whole sentence and the second command, whose events are still in flight.
  const said = (value: string): AgentTextMessage => ({ id: "agent-worker-row", messageId: "m1", kind: "text", role: "agent", text: value, createdAt: 3_000 });
  const h = harness(() => [prompt, tool("bash-1", "completed", 2_000), said("Running the next one."), tool("bash-2", "pending", 592_000)]);
  live({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Running " } });
  h.changed(reconnect);
  await h.settle();
  expect(h.reads()).toBe(1);
  live({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "the next one." } });
  live({ sessionUpdate: "tool_call", toolCallId: "bash-2", title: "Bash", kind: "execute", status: "pending" });
  live({ sessionUpdate: "tool_call_update", toolCallId: "bash-1", status: "completed" });
  // A late start for a tool the answer already shows settled updates it in place and keeps the result.
  live({ sessionUpdate: "tool_call", toolCallId: "bash-1", title: "Bash", kind: "execute", status: "pending" });
  const text = messages().filter(message => message.kind === "text" && message.role === "agent").map(message => (message as AgentTextMessage).text);
  expect(text).toEqual(["Running the next one."]);
  expect(messages().filter(message => message.id === "tool-bash-2")).toHaveLength(1);
  expect(ids(messages())).toEqual(["user", "bash-1:completed", "bash-2:pending", expect.any(String)]);
  h.stop();
});
