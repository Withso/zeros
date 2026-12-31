// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { TooltipProvider } from "@/renderer/shared/ui/primitives/tooltip";
import { ActionsCtx } from "../sessions-context";
import { BLANK, useSessionsStore } from "../sessions-store";
import { TranscriptTurn } from "../transcript-turn";
import { groupMessagesIntoTurns } from "../turn-grouping";

vi.mock("dompurify", () => ({ default: { addHook: vi.fn(), sanitize: (value: string) => value } }));
vi.mock("../../../platform/turns", async (original) => ({ ...await original<object>(), turnGet: async () => null }));

const RESET = Date.now() + 3_600_000;
const note = (event: string) => ({ id: "note", kind: "text", role: "user", text: "Check failed: test on #42", createdAt: 1,
  localNote: { chatId: "chat", title: "Fix", agentId: "claude", link: "zeros://chat/chat", event, cardTitle: "test on #42" } }) as AgentMessage;
const failure = (kind: string, limitResetsAt?: number) => ({ id: "failure", kind: "error_notice", severity: "error", recoverable: false, message: "It stopped.",
  turnFailure: { turnId: "note", kind }, failureKind: kind, createdAt: 2, ...(limitResetsAt ? { limitResetsAt } : {}) }) as AgentMessage;

let root: Root | undefined;
/** The buttons under the last turn of a chat. */
function buttons(messages: AgentMessage[], folder = "/repo") {
  useSessionsStore.getState().setSession("chat", { ...BLANK, cwd: folder, agentId: "claude", status: "ready", transcriptState: "resident", messages });
  const host = document.createElement("div");
  root = createRoot(host);
  act(() => root!.render(createElement(TooltipProvider, null, createElement(ActionsCtx.Provider, { value: {} as never },
    createElement(TranscriptTurn, {
      turn: groupMessagesIntoTurns(messages).at(-1)!, threadTailKey: "note", isVisualTail: true, isActiveProviderSegment: false, durablePrompt: false,
      ownsProviderFooter: true, turnIsPendingLocal: false, turnInFlight: false, recovered: false, initialContent: true, editing: false,
      shared: {
        chatId: "chat", folder, agentDisplayName: "Claude", signInAgentId: "claude", surfaceActive: true, deferContent: true, provisionalTranscript: false, scrollRoot: null,
        readOnly: false, transcriptReadOnly: false, interactive: true, hasChatThread: true, designRole: false, compactionAvailable: false, setEditingMessageId: vi.fn(),
        ctx: { isStreaming: false, activeTurnStartedAt: null, lastMessageId: null, editBaselines: new Map(), pendingPermission: null, pendingQuestionToolCallIds: new Set(),
          chatId: "chat", setMode: null, subagentChildren: new Map() }, actions: {},
      },
      tail: { failure: null, failureKind: undefined, sessionStreaming: false, lastStopReason: null, activeTurnStartedAt: null, backgroundContinuationActive: false,
        backgroundStartedAt: null, backgroundTasks: [], workflow: null },
    } as never)))));
  return [...host.querySelectorAll("[data-turn-failure-card] button")].map((button) => button.textContent!.trim());
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
});
afterEach(() => { act(() => root?.unmount()); root = undefined; useSessionsStore.getState().clearAll(); vi.unstubAllGlobals(); });

describe("the turn of a note about a failed check, after it stopped", () => {
  it("offers Retry in this chat only: Auto-fix works here", () => {
    expect(buttons([note("check"), failure("provider-error")])).toEqual(["Retry"]);
  });

  it("offers nothing for a note of another computer's chat, and nothing new for Zeros' other notes", () => {
    const remote = "remote://3f1c2a7e-0000-4000-8000-000000000001/3f1c2a7e-0000-4000-8000-000000000002";
    expect(buttons([note("check"), failure("provider-error")], remote)).toEqual([]);
    expect(buttons([note("done"), failure("provider-error")])).toEqual([]);
  });

  it("offers the same when another chat's note joined it", () => {
    const joined = { ...note("done"), id: "joined", steeredTurnId: "note" } as AgentMessage;
    expect(buttons([note("check"), joined, failure("provider-error")])).toEqual(["Retry"]);
    expect(buttons([note("check"), joined, failure("rate-limited", RESET)])).toEqual([expect.stringMatching(/^Resume at /)]);
  });

  it("offers to resume it when its usage limit resets", () => {
    expect(buttons([note("check"), failure("rate-limited", RESET)])).toEqual([expect.stringMatching(/^Resume at /)]);
  });
});
