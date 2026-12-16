// A chat that leaves the twelve-view deck while its turn runs keeps its transcript in memory until that turn ends. A
// cloud turn ends by push, with no local send left to run the eviction pass, so its transcript must still be released
// when the turn ends. Runs the production eviction pass and store subscription against the real store.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, expect, it } from "vitest";
import { hasBackgroundAgentWork } from "../background-task-state";
import { BLANK, MAX_EXPANDED_MESSAGES_PER_CHAT, MAX_MESSAGES_PER_CHAT, useSessionsStore } from "../sessions-store";
import { hiddenTranscriptChanges, invalidateTranscriptRequest, shouldEvictTranscriptPayload } from "../transcript-retention";
import { TranscriptRereads } from "../transcript-rereads";
import type { AgentSessionState, AgentTextMessage } from "../use-agent-session";

const path = new URL("../sessions-provider.tsx", import.meta.url);
const source = ts.createSourceFile(path.pathname, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let evictSource = "", endedEffect = "";
(function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === "evictUnretainedTranscripts" &&
      node.initializer && ts.isCallExpression(node.initializer)) evictSource = node.initializer.arguments[0]!.getText(source);
  if (ts.isCallExpression(node) && node.expression.getText(source) === "useEffect" &&
      node.arguments[0]?.getText(source).includes("hiddenTranscriptChanges(")) endedEffect = node.arguments[0].getText(source);
  ts.forEachChild(node, visit);
})(source);
const code = ts.transpileModule(`globalThis.evict = ${evictSource}; globalThis.subscribe = ${endedEffect || "() => () => {}"};`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

const getStore = useSessionsStore.getState;
afterEach(() => useSessionsStore.setState(useSessionsStore.getInitialState()));

const text = (id: string): AgentTextMessage => ({ id, kind: "text", role: "agent", text: id, createdAt: 1 });
const shown = "cloud-shown", left = "cloud-left", opened = "cloud-opened";
const cloud = "cloud://org/workspace", local = "/Users/me/project";

function harness(retained: Set<string>, folder = cloud) {
  const workspace = { chats: [{ id: shown, folder }, { id: left, folder }, { id: opened, folder }], pendingAutoSend: {} };
  const mapRef = () => ({ current: new Map() });
  const context = vm.createContext({
    getStore, invalidateTranscriptRequest, shouldEvictTranscriptPayload, hasBackgroundAgentWork, hiddenTranscriptChanges,
    MAX_EXPANDED_MESSAGES_PER_CHAT,
    useWorkspaceStore: { getState: () => workspace }, useSessionsStore, releaseArchivedSessionRef: { current: () => {} },
    queueMicrotask, pendingHydratesRef: { current: new Set() }, hydrateInFlightRef: mapRef(), reconcileInFlightRef: mapRef(),
    transcriptRereadsRef: { current: new TranscriptRereads() }, sendQueueRef: { current: new Map() }, sendingChatsRef: { current: new Set() },
    cloudSendPreparationRef: { current: new Set() }, queueHeldRef: mapRef(), ensureInFlightRef: mapRef(), retainedChatIdsRef: { current: retained },
  });
  vm.runInContext(code, context);
  context.evictUnretainedTranscripts = context.evict;
  return { evict: context.evict as () => void, subscribe: context.subscribe as () => () => void };
}

it.each([["cloud", cloud], ["Local", local]])("releases a %s transcript that left the deck mid-turn once its turn ends", async (_placement, folder) => {
  for (const id of [shown, left]) getStore().setSession(id, { ...BLANK, cwd: folder, executionId: id, agentId: "claude",
    status: "streaming", activeTurnStartedAt: 1, transcriptState: "resident", messages: [text(`${id}-1`)] });
  const h = harness(new Set([shown]), folder);
  const unsubscribe = h.subscribe();
  try {
    // The deck moved on while both turns ran: neither payload may go yet.
    h.evict();
    expect(getStore().sessions[left]!.transcriptState).toBe("resident");
    // Live updates keep arriving for the hidden chat.
    getStore().patchSession(left, { messages: [...getStore().sessions[left]!.messages, text("left-2")] });
    await Promise.resolve();
    expect(getStore().sessions[left]!.transcriptState).toBe("resident");
    // Its turn ends by push. Before: the payload stayed until the deck changed again.
    getStore().patchSession(left, { status: "ready", activeTurnStartedAt: null });
    await Promise.resolve();
    expect(getStore().sessions[left]).toMatchObject({ transcriptState: "cold", messages: [], executionId: left });
    // The chat on screen keeps its transcript, and its own turn's end evicts nothing.
    getStore().patchSession(shown, { status: "ready", activeTurnStartedAt: null });
    await Promise.resolve();
    expect(getStore().sessions[shown]!.transcriptState).toBe("resident");
  } finally { unsubscribe(); }
});

it("reports only transcripts outside the deck: a turn that ended, or a scrolled-up copy past the ceiling", () => {
  const busy = { ...BLANK, status: "streaming", transcriptState: "resident" } as AgentSessionState;
  const idle = { ...busy, status: "ready" } as AgentSessionState;
  const retained = new Set(["in-deck"]);
  const background = () => false;
  const changes = (sessions: Record<string, AgentSessionState>, previous: Record<string, AgentSessionState>, work = background) =>
    hiddenTranscriptChanges(sessions, previous, retained, work, 3);
  expect(changes({ out: idle }, { out: busy })).toEqual({ ended: ["out"], overgrown: [] });
  expect(changes({ "in-deck": idle }, { "in-deck": busy })).toBeNull();
  expect(changes({ out: busy }, { out: busy })).toBeNull();
  expect(changes({ out: { ...idle, transcriptState: "cold" } }, { out: busy })).toBeNull();
  // Queued cloud sends, pending gates and background work still hold the payload.
  expect(changes({ out: { ...idle, cloudOutbox: { pendingCount: 1 } } as never }, { out: busy })).toBeNull();
  expect(changes({ out: { ...idle, pendingQuestions: [{}] } as never }, { out: busy })).toBeNull();
  expect(changes({ out: idle }, { out: busy }, () => true)).toBeNull();
  const long = { ...busy, historyExpanded: true, messages: [text("a"), text("b"), text("c"), text("d")] } as AgentSessionState;
  expect(changes({ out: long }, { out: busy })).toEqual({ ended: [], overgrown: ["out"] });
  expect(changes({ "in-deck": long }, { "in-deck": busy })).toBeNull();
});

function expanded(chatId: string) {
  const messages = Array.from({ length: MAX_EXPANDED_MESSAGES_PER_CHAT }, (_, index) => text(`${chatId}-m${index}`));
  getStore().setSession(chatId, { ...BLANK, cwd: cloud, executionId: chatId, sessionId: chatId, status: "streaming",
    transcriptState: "resident", historyExpanded: true, messages });
  return (id: string) => getStore().applyBridgeUpdate({ sessionId: chatId, chatId,
    update: { sessionUpdate: "agent_message_chunk", messageId: id, content: { type: "text", text: id } } } as never);
}

it("bounds a scrolled-up transcript that keeps streaming while hidden, and leaves one on screen whole", async () => {
  const appendHidden = expanded(left), appendShown = expanded(shown);
  const h = harness(new Set([shown]));
  const unsubscribe = h.subscribe();
  try {
    for (let index = 0; index < 10; index++) { appendHidden(`live-${index}`); appendShown(`live-${index}`); }
    await Promise.resolve();
    const hidden = getStore().sessions[left]!, onScreen = getStore().sessions[shown]!;
    // Before: an expanded slot grew without a ceiling for as long as the turn streamed.
    expect(hidden.messages).toHaveLength(MAX_EXPANDED_MESSAGES_PER_CHAT);
    // The oldest rows go; scrolling up pages them back in.
    expect(hidden.messages[0]!.id).toBe(`${left}-m10`);
    expect(hidden.historyExpanded).toBe(true);
    // A reader scrolled up in the chat on screen keeps every row while the agent streams.
    expect(onScreen.messages).toHaveLength(MAX_EXPANDED_MESSAGES_PER_CHAT + 10);
    expect(onScreen.messages[0]!.id).toBe(`${shown}-m0`);
    expect(MAX_EXPANDED_MESSAGES_PER_CHAT).toBeGreaterThan(MAX_MESSAGES_PER_CHAT);
  } finally { unsubscribe(); }
});

it("releases only the chat whose turn ended, not one opened before the deck publishes it", async () => {
  for (const id of [shown, left]) getStore().setSession(id, { ...BLANK, cwd: cloud, executionId: id, agentId: "claude",
    status: "streaming", activeTurnStartedAt: 1, transcriptState: "resident", messages: [text(`${id}-1`)] });
  // Opened this frame: displayed, idle, resident, but not yet in the deck's committed set.
  getStore().setSession(opened, { ...BLANK, cwd: cloud, executionId: opened, agentId: "claude", status: "ready",
    transcriptState: "resident", messages: [text(`${opened}-1`)] });
  // A session whose chat left the workspace list is not this trigger's to detach.
  getStore().setSession("gone", { ...BLANK, cwd: cloud, executionId: "gone", status: "ready", transcriptState: "resident", messages: [text("gone-1")] });
  const h = harness(new Set([shown]));
  const unsubscribe = h.subscribe();
  try {
    getStore().patchSession(left, { status: "ready", activeTurnStartedAt: null });
    await Promise.resolve();
    expect(getStore().sessions[left]!.transcriptState).toBe("cold");
    expect(getStore().sessions[opened]).toMatchObject({ transcriptState: "resident", messages: [text(`${opened}-1`)] });
    expect(getStore().sessions.gone?.transcriptState).toBe("resident");
  } finally { unsubscribe(); }
});
