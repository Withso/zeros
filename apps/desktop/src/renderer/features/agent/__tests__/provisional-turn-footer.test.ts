import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/renderer/shared/ui/primitives/tooltip";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { turnRowCache, turnRowKey } from "../../../state/read-caches";
import { ActionsCtx } from "../sessions-context";
import { BLANK, useSessionsStore } from "../sessions-store";
import { TranscriptTurn, type TranscriptTurnShared } from "../transcript-turn";
import { groupMessagesIntoTurns } from "../turn-grouping";

vi.mock("dompurify", () => ({ default: { addHook: vi.fn(), sanitize: (value: string) => value } }));
const turnGet = vi.hoisted(() => vi.fn(async () => null));
vi.mock("../../../platform/turns", async (original) => ({
  ...await original<typeof import("../../../platform/turns")>(),
  turnGet,
}));

// A Local restart paints the cached transcript before the engine validates it.
// The settled turn's footer row (duration, copy, Files Changed) used to be left
// out of that paint and inserted when the engine copy landed, pushing the
// transcript 24 px (more with a Files Changed card). Paint it from cache, inert,
// and never read turn metadata until the transcript has validated.
const chatId = "chat-local-1", cwd = "/repo/ws";
const store = useSessionsStore.getState;
const shared = (provisionalTranscript: boolean): TranscriptTurnShared => ({
  chatId, folder: cwd, agentDisplayName: "Claude", signInAgentId: null, surfaceActive: true, deferContent: true, provisionalTranscript,
  scrollRoot: null, readOnly: false, transcriptReadOnly: provisionalTranscript, interactive: !provisionalTranscript, hasChatThread: true, designRole: false,
  setEditingMessageId: vi.fn(),
  ctx: { isStreaming: false, activeTurnStartedAt: null, lastMessageId: null, editBaselines: new Map(), pendingPermission: null,
    pendingQuestionToolCallIds: new Set(), respondToQuestion: vi.fn(), respondToPermission: vi.fn(),
    retrySafetyReview: async () => {}, recordPolicy: vi.fn(), chatId, setMode: null, subagentChildren: new Map(), editAndResubmit: vi.fn() },
  actions: { editAndResubmit: vi.fn(), retryTurn: async () => {}, warmRetryTranscript: vi.fn(), continueTurn: vi.fn(),
    forkToNewTab: vi.fn(), warmForkToNewTab: vi.fn(), openSideChat: vi.fn(), warmSideChat: vi.fn(), signIn: vi.fn() },
} as unknown as TranscriptTurnShared);
const messages: AgentMessage[] = [
  { id: "turn-1", kind: "text", role: "user", text: "Update the banner", createdAt: 10_000 },
  { id: "answer", kind: "text", role: "agent", text: "Done.", createdAt: 24_000 } as AgentMessage,
];
function render(provisional: boolean, isVisualTail = true) {
  const turns = groupMessagesIntoTurns(messages), turn = turns[0]!;
  return renderToStaticMarkup(createElement(TooltipProvider, null, createElement(ActionsCtx.Provider, { value: {} as never },
    createElement(TranscriptTurn, {
      turn, shared: shared(provisional), threadTailKey: "turn-1", isVisualTail, isActiveProviderSegment: false,
      isActivityTail: true, durablePrompt: false, receiptState: undefined, ownsProviderFooter: true, turnIsPendingLocal: false,
      turnInFlight: false, recovered: false, initialContent: true, editing: false,
      tail: { failure: null, failureKind: undefined, sessionStreaming: false, lastStopReason: "end_turn", activeTurnStartedAt: null,
        backgroundContinuationActive: false, backgroundStartedAt: null, backgroundTasks: [], workflow: null },
    } as never))));
}

beforeEach(() => {
  store().clearAll();
  store().setSession(chatId, { ...BLANK, cwd, agentId: "claude", status: "idle", messages });
  turnRowCache.setData(turnRowKey(chatId, "turn-1"), {
    chatId, turnId: "turn-1", workspaceId: cwd, folder: cwd, agentId: "claude", ord: 1, summary: null,
    startedAt: 10_000, endedAt: 24_000, stopReason: "end_turn", status: "completed", preSnapshot: null, postSnapshot: null,
    files: [{ path: "ui.css", status: "modified", additions: 9, deletions: 4 }],
  });
});
afterEach(() => {
  store().clearAll();
  turnRowCache.clear();
  turnGet.mockClear();
});

it("paints the cached footer row inert while the transcript is provisional", () => {
  const provisional = render(true), validated = render(false);
  for (const html of [provisional, validated]) {
    expect(html).toContain('aria-label="Copy output"');
    expect(html).toContain('data-turn-changes="true"');
    expect(html).toContain("ui.css");
  }
  expect(provisional).toMatch(/<div[^>]*inert=""[^>]*data-turn-footer-provisional="true"|data-turn-footer-provisional="true"[^>]*inert=""/);
  // Out of the accessibility tree too: a cached row exposes no usage control.
  expect(provisional).toMatch(/<div[^>]*aria-hidden="true"[^>]*data-turn-footer-provisional="true"/);
  expect(validated).not.toContain("data-turn-footer-provisional");
  // Fork/reset controls stay off until validation.
  expect(provisional).not.toContain('aria-label="Side chat from here"');
  expect(turnGet).not.toHaveBeenCalled();
});

it("reveals an older turn's quiet footer actions from anywhere in that turn", () => {
  const turnClass = (html: string) => html.match(/^<div class="([^"]*)"/)?.[1].split(" ") ?? [];
  const older = render(false, false);
  // The turn boundary owns hover and focus for the footer's reveal group.
  expect(turnClass(older)).toEqual(expect.arrayContaining(["group/turn", "zeros-agent-turn"]));
  expect(older).toContain("group-hover/turn:opacity-100");
  expect(turnClass(render(false, true))).toContain("group/turn");
});
