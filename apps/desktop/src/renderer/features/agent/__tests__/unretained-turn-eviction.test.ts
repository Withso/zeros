// A chat that leaves the twelve-view deck while its turn runs keeps its transcript in memory until that turn ends. A
// cloud turn ends by push, with no local send left to run the eviction pass, so its transcript must still be released
// when the turn ends. Runs the production eviction pass and store subscription against the real store.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, expect, it } from "vitest";
import { hasBackgroundAgentWork } from "../background-task-state";
import { BLANK, MAX_EXPANDED_MESSAGES_PER_CHAT, MAX_MESSAGES_PER_CHAT, useSessionsStore } from "../sessions-store";
import { invalidateTranscriptRequest, shouldEvictTranscriptPayload, turnEndedOutsideDeck } from "../transcript-retention";
import { TranscriptRereads } from "../transcript-rereads";
import type { AgentSessionState, AgentTextMessage } from "../use-agent-session";

const path = new URL("../sessions-provider.tsx", import.meta.url);
const source = ts.createSourceFile(path.pathname, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let evictSource = "", endedEffect = "";
(function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === "evictUnretainedTranscripts" &&
      node.initializer && ts.isCallExpression(node.initializer)) evictSource = node.initializer.arguments[0]!.getText(source);
  if (ts.isCallExpression(node) && node.expression.getText(source) === "useEffect" &&
      node.arguments[0]?.getText(source).includes("turnEndedOutsideDeck(")) endedEffect = node.arguments[0].getText(source);
  ts.forEachChild(node, visit);
})(source);
const code = ts.transpileModule(`globalThis.evict = ${evictSource}; globalThis.subscribe = ${endedEffect || "() => () => {}"};`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

const getStore = useSessionsStore.getState;
afterEach(() => useSessionsStore.setState(useSessionsStore.getInitialState()));

const text = (id: string): AgentTextMessage => ({ id, kind: "text", role: "agent", text: id, createdAt: 1 });
const shown = "cloud-shown", left = "cloud-left";
const cloud = "cloud://org/workspace", local = "/Users/me/project";

function harness(retained: Set<string>, folder = cloud) {
  const workspace = { chats: [{ id: shown, folder }, { id: left, folder }], pendingAutoSend: {} };
  const mapRef = () => ({ current: new Map() });
  const context = vm.createContext({
    getStore, invalidateTranscriptRequest, shouldEvictTranscriptPayload, hasBackgroundAgentWork, turnEndedOutsideDeck,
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

it("reports only a turn that ended outside the deck", () => {
  const busy = { ...BLANK, status: "streaming", transcriptState: "resident" } as AgentSessionState;
  const idle = { ...busy, status: "ready" } as AgentSessionState;
  const retained = new Set(["in-deck"]);
  const background = () => false;
  expect(turnEndedOutsideDeck({ out: idle }, { out: busy }, retained, background)).toBe(true);
  expect(turnEndedOutsideDeck({ "in-deck": idle }, { "in-deck": busy }, retained, background)).toBe(false);
  expect(turnEndedOutsideDeck({ out: busy }, { out: busy }, retained, background)).toBe(false);
  expect(turnEndedOutsideDeck({ out: { ...idle, transcriptState: "cold" } }, { out: busy }, retained, background)).toBe(false);
  // Queued cloud sends, pending gates and background work still hold the payload.
  expect(turnEndedOutsideDeck({ out: { ...idle, cloudOutbox: { pendingCount: 1 } } as never }, { out: busy }, retained, background)).toBe(false);
  expect(turnEndedOutsideDeck({ out: { ...idle, pendingQuestions: [{}] } as never }, { out: busy }, retained, background)).toBe(false);
  expect(turnEndedOutsideDeck({ out: idle }, { out: busy }, retained, () => true)).toBe(false);
});

it("bounds a scrolled-up transcript that keeps streaming while hidden", () => {
  const chatId = "expanded";
  const messages = Array.from({ length: MAX_EXPANDED_MESSAGES_PER_CHAT }, (_, index) => text(`m${index}`));
  getStore().setSession(chatId, { ...BLANK, cwd: cloud, executionId: "exec", sessionId: "exec", status: "streaming",
    transcriptState: "resident", historyExpanded: true, messages });
  const append = (id: string) => getStore().applyBridgeUpdate({ sessionId: "exec", chatId,
    update: { sessionUpdate: "agent_message_chunk", messageId: id, content: { type: "text", text: id } } } as never);
  for (let index = 0; index < 10; index++) append(`live-${index}`);
  const slot = getStore().sessions[chatId]!;
  // Before: an expanded slot grew without a ceiling for as long as the turn streamed.
  expect(slot.messages).toHaveLength(MAX_EXPANDED_MESSAGES_PER_CHAT);
  // The oldest rows go; scrolling up pages them back in.
  expect(slot.messages[0]!.id).toBe("m10");
  expect(slot.historyExpanded).toBe(true);
  expect(MAX_EXPANDED_MESSAGES_PER_CHAT).toBeGreaterThan(MAX_MESSAGES_PER_CHAT);
});
