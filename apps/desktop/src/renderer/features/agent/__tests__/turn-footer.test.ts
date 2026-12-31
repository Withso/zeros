import { BLANK, useSessionsStore } from "../sessions-store";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decodeStoredAgentMessage, type AgentMessage } from "@zeros/protocol/agent-messages";
import { groupMessagesIntoTurns } from "../turn-grouping";
import { partitionTurn } from "../turn-partition";

const useWorkspaceFileDiffSnapshot = vi.hoisted(() =>
  vi.fn(() => ({
    data: undefined,
    error: null,
    loading: false,
    stale: true,
  })),
);

// Server rendering reads Zustand's initial snapshot. These markup checks
// exercise the current session snapshot, as the mounted chat does.
vi.mock("../sessions-store", async (importOriginal) => {
  const original = await importOriginal<typeof import("../sessions-store")>();
  return {
    ...original,
    useSessionsStore: Object.assign(
      (selector: (state: ReturnType<typeof original.useSessionsStore.getState>) => unknown) =>
        selector(original.useSessionsStore.getState()),
      original.useSessionsStore,
    ),
  };
});

vi.mock(
  "@/renderer/shell/workspace-file-data-cache",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/renderer/shell/workspace-file-data-cache")
    >()),
    useWorkspaceFileDiffSnapshot,
  }),
);

import {
  canForkTurn,
  canPreviewTurnFileDiff,
  isInterruptedTurn,
  settledTurnFailurePresentation,
  TurnFileRow,
  TurnFooter,
  turnFooterFailureLabel,
  turnFooterFiles,
  turnFooterStatusLabel,
  turnFooterDuration,
} from "../turn-footer";
import { TooltipProvider } from "@/renderer/shared/ui/primitives/tooltip";
import { pickStartedAt } from "../activity-hud";
import { ActionsCtx } from "../sessions-context";
import { turnRowCache, turnRowKey } from "@/renderer/state/read-caches";
import type { TurnInfo } from "@/renderer/platform/turns";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { turnCheckpointsAvailable } from "../chat-feature-availability";

const [HOST, PLACE, CHAT] = [1, 2, 3].map(n => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`) as [string, string, string];

it("extends the footer through parent background replies, without child bookkeeping inflating it", () => {
  const record = { startedAt: 1000, endedAt: 124000 };
  const events = [
    {
      kind: "text" as const,
      id: "answer",
      role: "agent" as const,
      text: "Complete",
      createdAt: 2000,
      updatedAt: 901000,
    },
    {
      kind: "text" as const,
      id: "child",
      parentToolId: "agent",
      role: "agent" as const,
      text: "Child",
      createdAt: 950000,
    },
  ];
  expect(turnFooterDuration(record, events, 1000)).toBe(900000);
});

it("keeps the settled footer clock unchanged when only a wake-up notice has arrived", () => {
  const record = { startedAt: 1000, endedAt: 124000 };
  expect(turnFooterDuration(record, [{
    id: "wake", kind: "text", role: "agent", phase: "commentary", text: "Woke up on schedule", createdAt: 950000,
    wakeupNotice: { source: "loop_wakeup" },
  }], 1000)).toBe(123000);
});

describe("TurnFileRow cache ownership", () => {
  beforeEach(() => useWorkspaceFileDiffSnapshot.mockClear());

  const renderPill = (additions: number, deletions: number) =>
    renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(TurnFileRow, {
          file: {
            path: "src/history.ts",
            status: "modified",
            additions,
            deletions,
          },
          chatId: "chat-1",
          turnId: "turn-1",
          workspaceId: "workspace-1",
          onOpen: vi.fn(),
        }),
      ),
    );

  it("does not subscribe closed previewable pills to the shared diff cache", () => {
    renderPill(1, 1);
    expect(useWorkspaceFileDiffSnapshot).not.toHaveBeenCalled();
  });

  it("never subscribes metadata-only pills to the shared diff cache", () => {
    renderPill(0, 0);
    expect(useWorkspaceFileDiffSnapshot).not.toHaveBeenCalled();
  });
});

describe("turnFooterFiles", () => {
  it("does not invent a pill when the persisted turn says no file changed", () => {
    expect(turnFooterFiles({ files: [] })).toEqual([]);
    expect(turnFooterFiles(null)).toEqual([]);
  });

  it("uses the persisted snapshot diff when a file really changed", () => {
    const files = [
      {
        path: "deleted.txt",
        status: "deleted" as const,
        additions: 0,
        deletions: 4,
      },
    ];
    expect(turnFooterFiles({ files })).toBe(files);
  });
});

describe("turnFooterFailureLabel", () => {
  it.each([
    ["verification-required", "VERIFICATION REQUIRED"],
    ["cloud-credentials-unavailable", "CLOUD CREDENTIALS UNAVAILABLE"],
  ] as const)("labels %s without requesting a Claude sign-in", (kind, label) => {
    expect(turnFooterFailureLabel({ kind, stage: "prompt", message: "Native explanation" })).toBe(label);
  });
  it("uses the single compact Design-protection failure label", () => {
    expect(
      turnFooterFailureLabel({
        kind: "design-protection-failed",
        stage: "prompt",
        message: "internal attestation detail",
      }),
    ).toBe("AGENT STOPPED - DESIGN PROTECTION FAILED");
  });
});

describe("settledTurnFailurePresentation", () => {
  const failure = { kind: "transport-closed", message: "Cursor network failure: socket hang up", newChatAllowed: true };
  it("shows the failure card, with its recovery actions, on the latest turn", () => {
    expect(settledTurnFailurePresentation(failure, true)).toEqual({ card: failure, label: null });
  });
  it("retires the card to the compact status once the agent works on a newer turn", () => {
    expect(settledTurnFailurePresentation(failure, false)).toEqual({ card: null, label: "CONNECTION LOST" });
    expect(settledTurnFailurePresentation({ ...failure, kind: "provider-refusal" }, false))
      .toEqual({ card: null, label: "AGENT STOPPED" });
    expect(settledTurnFailurePresentation({ ...failure, kind: "protocol-error", contextFull: true }, false))
      .toEqual({ card: null, label: "PROMPT TOO LONG" });
  });
  it("names an older turn's outage, never a rate limit", () => {
    expect(settledTurnFailurePresentation({ ...failure, kind: "rate-limited", outage: {} }, false))
      .toEqual({ card: null, label: "PROVIDER UNAVAILABLE" });
    expect(settledTurnFailurePresentation({ ...failure, kind: "rate-limited" }, false)).toEqual({ card: null, label: "RATE LIMITED" });
  });
  it("shows nothing for a turn without a failure", () => {
    expect(settledTurnFailurePresentation(null, false)).toEqual({ card: null, label: null });
  });
});

describe("pickStartedAt", () => {
  it("retains the original request clock when a later SDK background clock takes over", () => {
    expect(pickStartedAt([], 5_000, 1_000)).toBe(1_000);
    expect(pickStartedAt([], 0, null, 1_000)).toBe(1_000);
  });
  it("keeps the original turn clock while a re-adopted turn has no new events", () => {
    expect(pickStartedAt([], 1234)).toBe(1234);
  });

  it("never restarts the clock when a slow first frame lands late", () => {
    // Cursor's cold session takes 10s+ to its first frame, and provider events
    // are stamped on ARRIVAL. Anchoring to events[0] made the live timer count
    // to 12s, snap to 0s, then settle at ~1s for a 13s turn.
    const turnStartedAt = 1_000_000;
    const firstFrame = {
      kind: "text",
      role: "assistant",
      createdAt: turnStartedAt + 11_500,
    } as unknown as Parameters<typeof pickStartedAt>[0][number];
    expect(pickStartedAt([firstFrame], turnStartedAt)).toBe(turnStartedAt);
  });

  it("falls back to the first event when the turn start is unknown", () => {
    const firstFrame = {
      kind: "text",
      role: "assistant",
      createdAt: 5_000,
    } as unknown as Parameters<typeof pickStartedAt>[0][number];
    // 0 is the "no user message yet" sentinel — clamping to it would date the
    // timer to the epoch.
    expect(pickStartedAt([firstFrame], 0)).toBe(5_000);
    expect(pickStartedAt([firstFrame])).toBe(5_000);
  });

  it("does not re-anchor to a running tool — the turn clock only goes up", () => {
    // Re-anchoring made the timer read 0s at the start of every tool and jump
    // back to the real elapsed when it finished, several times per turn, on
    // every provider. Per-tool elapsed lives on the tool row's own chip.
    const events = [
      { kind: "text", role: "assistant", createdAt: 1_000 },
      { kind: "tool", status: "in_progress", createdAt: 4_000 },
    ] as unknown as Parameters<typeof pickStartedAt>[0];
    expect(pickStartedAt(events, 500)).toBe(500);
    expect(pickStartedAt(events)).toBe(1_000);
  });

  it("is monotonic as tools start and finish across a turn", () => {
    const turnStartedAt = 1_000;
    const events: Parameters<typeof pickStartedAt>[0] = [];
    const push = (e: Record<string, unknown>) =>
      events.push(e as unknown as Parameters<typeof pickStartedAt>[0][number]);
    const seen: number[] = [];
    push({ kind: "text", role: "thought", createdAt: 2_000 });
    seen.push(pickStartedAt(events, turnStartedAt));
    push({ kind: "tool", status: "in_progress", createdAt: 3_000 });
    seen.push(pickStartedAt(events, turnStartedAt));
    events[1] = {
      kind: "tool",
      status: "completed",
      createdAt: 3_000,
    } as unknown as Parameters<typeof pickStartedAt>[0][number];
    seen.push(pickStartedAt(events, turnStartedAt));
    push({ kind: "tool", status: "in_progress", createdAt: 7_000 });
    seen.push(pickStartedAt(events, turnStartedAt));
    expect(seen).toEqual([
      turnStartedAt,
      turnStartedAt,
      turnStartedAt,
      turnStartedAt,
    ]);
  });
});

describe("canPreviewTurnFileDiff", () => {
  it("previews persisted textual change pills, including one-sided writes and deletes", () => {
    expect(canPreviewTurnFileDiff({ additions: 1, deletions: 1 })).toBe(true);
    expect(canPreviewTurnFileDiff({ additions: 3, deletions: 0 })).toBe(true);
    expect(canPreviewTurnFileDiff({ additions: 0, deletions: 4 })).toBe(true);
  });

  it("keeps metadata-only 0/0 pills on the lightweight path", () => {
    expect(canPreviewTurnFileDiff({ additions: 0, deletions: 0 })).toBe(false);
  });
});

describe("canForkTurn", () => {
  it("requires a settled turn with actual agent output", () => {
    expect(canForkTurn(false, "final answer")).toBe(true);
    expect(canForkTurn(true, "partial streamed answer")).toBe(false);
    expect(canForkTurn(false, "")).toBe(false);
  });
});

describe("isInterruptedTurn", () => {
  it("treats the live manual-stop reason as authoritative", () => {
    expect(
      isInterruptedTurn(
        { status: "completed", stopReason: "end_turn" } as never,
        "cancelled",
      ),
    ).toBe(true);
  });

  it("uses persisted cancelled turn metadata", () => {
    expect(
      isInterruptedTurn(
        { status: "cancelled", stopReason: "end_turn" } as never,
        null,
      ),
    ).toBe(true);
    expect(
      isInterruptedTurn(
        { status: "completed", stopReason: "cancelled" } as never,
        null,
      ),
    ).toBe(true);
  });
});

describe("turnFooterStatusLabel", () => {
  it("does not turn a recovered retry into a stale stopped-agent label", () => {
    expect(turnFooterStatusLabel({ status: "failed", stopReason: null }, null, "AGENT STOPPED", false, true)).toBeNull();
    expect(turnFooterStatusLabel({ status: "cancelled", stopReason: "cancelled" }, null, null, false, true)).toBe("STOPPED BY USER");
  });

  it("prioritizes stopped-by-user over failure labels", () => {
    expect(
      turnFooterStatusLabel(
        { status: "completed", stopReason: "cancelled" } as never,
        null,
        "AGENT RESPONSE FAILURE",
      ),
    ).toBe("STOPPED BY USER");
  });

  it("renders an active-turn failure label when the turn was not cancelled", () => {
    expect(
      turnFooterStatusLabel(
        { status: "completed", stopReason: "end_turn" } as never,
        null,
        "AGENT RESPONSE FAILURE",
      ),
    ).toBe("AGENT RESPONSE FAILURE");
  });

  it("labels a persisted failed turn AGENT STOPPED when no live failure is shown", () => {
    // The mid-answer crash the duplicate-turn guard swallows: the row settled
    // "failed" but the session flipped back to ready with failure cleared.
    expect(
      turnFooterStatusLabel(
        { status: "failed", stopReason: null } as never,
        null,
        null,
      ),
    ).toBe("AGENT STOPPED");
  });

  it("prefers the specific live failure label over the generic AGENT STOPPED", () => {
    expect(
      turnFooterStatusLabel(
        { status: "failed", stopReason: null } as never,
        null,
        "AGENT EXITED",
      ),
    ).toBe("AGENT EXITED");
  });

  it("suppresses AGENT STOPPED while an auto-rebuild is retrying the turn", () => {
    expect(
      turnFooterStatusLabel(
        { status: "failed", stopReason: null } as never,
        null,
        null,
        true,
      ),
    ).toBe(null);
  });

  it("shows nothing for a completed turn", () => {
    expect(
      turnFooterStatusLabel(
        { status: "completed", stopReason: "end_turn" } as never,
        null,
        null,
      ),
    ).toBe(null);
  });
});

// Named endings and the Continue gate.
import { continuableStopReason } from "../turn-footer";

describe("turnFooterStatusLabel named stop reasons", () => {
  it("names a token-cap truncation instead of rendering nothing", () => {
    expect(
      turnFooterStatusLabel(
        { status: "completed", stopReason: "max_tokens" } as never,
        null,
        null,
      ),
    ).toBe("TOKEN LIMIT — ANSWER TRUNCATED");
  });

  it("names blocking-limit and prompt-too-long stops", () => {
    expect(
      turnFooterStatusLabel(
        { status: "completed", stopReason: "blocking_limit" } as never,
        null,
        null,
      ),
    ).toBe("BLOCKED BY USAGE LIMIT");
    expect(
      turnFooterStatusLabel(
        { status: "completed", stopReason: "prompt_too_long" } as never,
        null,
        null,
      ),
    ).toBe("PROMPT TOO LONG");
  });

  it("reads the live fallback stop reason before the turn row is fetched", () => {
    expect(turnFooterStatusLabel(null, "max_tokens", null)).toBe(
      "TOKEN LIMIT — ANSWER TRUNCATED",
    );
  });

  it("a named stop reason beats a generic failure label (the turn settled, it didn't fail)", () => {
    expect(
      turnFooterStatusLabel(
        { status: "completed", stopReason: "max_tokens" } as never,
        null,
        "AGENT RESPONSE FAILURE",
      ),
    ).toBe("TOKEN LIMIT — ANSWER TRUNCATED");
  });

  it("budget stops get NO footer pill — the Turn-stopped card already names the ending", () => {
    expect(
      turnFooterStatusLabel(
        { status: "completed", stopReason: "budget_exhausted" } as never,
        null,
        null,
      ),
    ).toBeNull();
  });
});

describe("continuableStopReason — the Continue action gate", () => {
  it("offers Continue for the two recoverable stops only", () => {
    expect(
      continuableStopReason({ stopReason: "max_tokens" } as never, null),
    ).toBe("max_tokens");
    expect(
      continuableStopReason({ stopReason: "budget_exhausted" } as never, null),
    ).toBe("budget_exhausted");
    expect(
      continuableStopReason({ stopReason: "end_turn" } as never, null),
    ).toBeNull();
    expect(
      continuableStopReason({ stopReason: "cancelled" } as never, null),
    ).toBeNull();
    expect(
      continuableStopReason({ stopReason: "blocking_limit" } as never, null),
    ).toBeNull();
  });

  it("falls back to the live stop reason before the turn row lands", () => {
    expect(continuableStopReason(null, "max_tokens")).toBe("max_tokens");
  });
});

// A reopened chat rebuilds its whole transcript, so this footer is REMOUNTED on
// every chat-tab switch, workspace switch, and app reload. It used to start each
// of those from `useState(null)` and fetch, so a stopped turn rendered as an
// ordinary settled turn — no pill — until the bridge answered. The row is keyed
// server state now: the retained snapshot paints the truth on the first frame.
describe("turn footer first paint after a reopen", () => {
  const row = (over: Partial<TurnInfo> = {}): TurnInfo => ({
    chatId: "chat-1",
    turnId: "user-1",
    workspaceId: null,
    folder: null,
    agentId: "cursor",
    ord: 1,
    summary: "hi",
    startedAt: 1_000,
    endedAt: 2_000,
    stopReason: "cancelled",
    status: "cancelled",
    preSnapshot: null,
    postSnapshot: null,
    files: [],
    ...over,
  });

  const renderFooter = (over: Partial<Parameters<typeof TurnFooter>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(
          ActionsCtx.Provider,
          { value: {} as never },
          createElement(TurnFooter, {
            chatId: "chat-1",
            turnId: "user-1",
            threadTailKey: "turn-user-1",
            events: [],
            startedAt: 1_000,
            live: false,
            isLastTurn: true,
            ...over,
          }),
        ),
      ),
    );

  beforeEach(() => { turnRowCache.clear(); useSessionsStore.setState({ sessions: {} }); useWorkspaceFileDiffSnapshot.mockClear(); });

  it("renders a persisted OpenCode command completion only on its owning turn", () => {
    const message = "OpenCode ran /fixture. This version does not stream its output.";
    const status = { stopReason: "end_turn", status: "completed", agentId: "opencode" } as const;
    turnRowCache.setData(turnRowKey("chat-1", "user-1"), row(status));
    const receipt = {
      kind: "error_notice", id: "notice-opencode-command-completed-user-1", turnId: "user-1",
      code: "opencode-command-completed", message, severity: "warning",
      display: "quiet", recoverable: true, createdAt: 2_000,
    } as const;
    const saved = decodeStoredAgentMessage({ msgId: receipt.id, kind: receipt.kind, payload: JSON.stringify(receipt), createdAt: receipt.createdAt }, "local")!;
    const prompts: AgentMessage[] = [
      { kind: "text", role: "user", id: "user-1", text: "/fixture", createdAt: 1_000 },
      { kind: "text", role: "user", id: "user-2", text: "Next", createdAt: 3_000 },
    ];
    const [completed, next] = groupMessagesIntoTurns([...prompts, saved]);
    expect(partitionTurn(completed.events)).toEqual({ working: [], finalOutput: [] });
    expect(renderFooter({ provider: "codex", events: completed.providerEvents })).toContain(message);
    expect(renderFooter({ turnId: "user-2", events: next.providerEvents })).not.toContain(message);
    expect(renderFooter({ events: completed.providerEvents, live: true })).not.toContain(message);
    expect(renderFooter({ events: completed.providerEvents, fallbackStopReason: "cancelled" })).not.toContain(message);

    const late: AgentMessage = { kind: "text", role: "agent", id: "late", turnId: "user-1", text: "Late output", createdAt: 4_000 };
    const [streamed] = groupMessagesIntoTurns([...prompts, saved, late]);
    expect(renderFooter({ events: streamed.providerEvents })).not.toContain(message);

    turnRowCache.setData(turnRowKey("chat-1", "user-1"), row({ status: "failed", stopReason: null }));
    expect(renderFooter({ events: completed.providerEvents })).not.toContain(message);
  });

  it.each([
    ["claude", "Claude Code"],
    ["codex", "Codex"],
    ["cursor", "Cursor"],
  ])("uses canonical %s auth copy and prioritizes Sign in over Retry", (provider, providerName) => {
    turnRowCache.setData(turnRowKey("chat-1", "user-1"), row({ status: "failed", stopReason: null }));
    const html = renderFooter({
      provider,
      providerName: provider,
      failure: { kind: "auth-required", message: "Not logged in · Please run /login", agentId: provider } as never,
      onReconnect: vi.fn(),
      onRetry: vi.fn(),
    });
    const buttons = [...html.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)];
    const signIn = buttons.find(([, , contents]) => contents.includes("Sign in"));
    const retry = buttons.find(([, , contents]) => contents.includes("Retry"));
    expect(html).toContain(`Sign in to ${providerName} to continue`);
    expect(html).not.toContain("Not logged in · Please run /login");
    expect(signIn?.[1]).toContain("bg-primary-button-bg");
    expect(retry?.[1]).not.toContain("bg-primary-button-bg");
  });

  describe("a full context", () => {
    const codexNotice: AgentMessage = {
      kind: "error_notice", id: "notice-full", severity: "error", code: "contextWindowExceeded", failureKind: "protocol-error",
      message: "Codex: Codex ran out of room in the model's context window.", createdAt: 2_000,
    } as AgentMessage;
    const card = (html: string) => html.match(/<section[^>]*data-context-full-card[^>]*>.*?<\/section>/s)?.[0];

    it.each([
      ["claude", row({ agentId: "claude", status: "completed", stopReason: "prompt_too_long" }), []],
      ["codex", row({ agentId: "codex", status: "failed", stopReason: "max_turn_requests" }), [codexNotice]],
    ] as const)("ends the last %s turn with one Compact & retry card", (provider, turn, events) => {
      turnRowCache.setData(turnRowKey("chat-1", "user-1"), turn);
      const html = renderFooter({ provider, events: [...events], onRetry: vi.fn(), onCompactAndRetry: vi.fn() });
      expect(card(html)).toContain("This chat is too long for the model&#x27;s context.");
      expect(card(html)).toContain("Compact &amp; retry");
      expect(html).not.toContain("PROMPT TOO LONG");
      expect(html).not.toContain("data-turn-failure-card");
      expect(html.indexOf("data-context-full-card")).toBeGreaterThan(html.indexOf("data-turn-footer-actions"));
    });

    it("offers Retry alone without compaction, and keeps the pill on history or read-only turns", () => {
      turnRowCache.setData(turnRowKey("chat-1", "user-1"), row({ agentId: "claude", status: "completed", stopReason: "prompt_too_long" }));
      const retryOnly = card(renderFooter({ provider: "cursor", onRetry: vi.fn() }));
      expect(retryOnly).toContain(">Retry</button>");
      expect(retryOnly).not.toContain("Compact");
      for (const html of [
        renderFooter({ isLastTurn: false, onRetry: vi.fn(), onCompactAndRetry: vi.fn() }),
        renderFooter({ readOnly: true, onRetry: vi.fn(), onCompactAndRetry: vi.fn() }),
      ]) {
        expect(card(html)).toBeUndefined();
        expect(html).toContain("PROMPT TOO LONG");
      }
    });
  });

  it("keeps cloud auth failure copy and action styling unchanged", () => {
    turnRowCache.setData(turnRowKey("chat-1", "user-1"), row({ status: "failed", stopReason: null }));
    const html = renderFooter({
      provider: "claude",
      providerName: "Claude Code",
      failure: {
        kind: "auth-required",
        message: "Cloud-originated authentication failure.",
        agentId: "claude",
        cloud: { source: "provider", provider: "claude", reason: "auth-required" },
      } as never,
      onReconnect: vi.fn(),
      onRetry: vi.fn(),
    });
    const buttons = [...html.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)];
    const signIn = buttons.find(([, , contents]) => contents.includes("Sign in"));
    expect(html).toContain("The provider rejected its credentials. Reconnect the provider account, then try again.");
    expect(signIn?.[1]).not.toContain("bg-primary-button-bg");
  });

  it.each(["/personal/local", "/organization/local"])("shows four recorded files and a turn review action in %s", (folder) => {
    const files = Array.from({ length: 6 }, (_, index) => ({
      path: `src/file-${index}.ts`, status: "modified" as const, additions: index + 1, deletions: index,
    }));
    turnRowCache.setData(turnRowKey("chat-1", "user-1"), row({ folder, files }));
    const html = renderFooter();
    expect(html).toContain("6 Files Changed");
    expect(html).toContain("Review");
    expect(html).toContain("Show 2 more");
    expect(html).toContain("file-3.ts");
    expect(html).not.toContain("file-4.ts");
    expect(html).toContain("Copy output");
    expect(html).toContain("Turn actions");
  });

  it("omits the changes card for an empty, live, or read-only turn", () => {
    turnRowCache.setData(turnRowKey("chat-1", "user-1"), row());
    expect(renderFooter()).not.toContain("data-turn-changes");
    turnRowCache.setData(turnRowKey("chat-1", "user-1"), row({ files: [{
      path: "src/one.ts", status: "added", additions: 1, deletions: 0,
    }] }));
    expect(renderFooter({ live: true })).toBe("");
    expect(renderFooter({ readOnly: true })).not.toContain("data-turn-changes");
    expect(renderFooter()).toContain("1 File Changed");
  });

  it.each(["/personal/local", "/organization/local", "cloud"])("collapses historical %s changes into totals for every file", (placement) => {
    const files = Array.from({ length: 6 }, (_, index) => ({
      path: `src/file-${index}.ts`, status: "modified" as const, additions: index + 1, deletions: index,
    }));
    const summary = row({ files });
    turnRowCache.setData(turnRowKey("chat-1", "user-1"), summary);
    const html = renderFooter({ isLastTurn: false, ...(placement === "cloud" ? {
      chatId: "cloud:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:chat",
      recordedSummary: summary,
    } : { folder: placement }) });
    expect(html).not.toContain("data-turn-changes=");
    expect(html).toContain("data-turn-changes-toggle");
    expect(html).toContain("aria-expanded=\"false\"");
    expect(html).toContain("+21");
    expect(html).toContain("−15");
    expect(html).toContain("text-green-text");
    expect(html).toContain("text-red-text");
    expect(html).not.toContain("file-0.ts");
    expect(useWorkspaceFileDiffSnapshot).not.toHaveBeenCalled();
  });

  it("keeps metadata-only historical changes discoverable and empty turns quiet", () => {
    turnRowCache.setData(turnRowKey("chat-1", "user-1"), row({ files: [{
      path: "renamed.ts", oldPath: "before.ts", status: "renamed", additions: 0, deletions: 0,
    }] }));
    const html = renderFooter({ isLastTurn: false });
    expect(html).toContain("data-turn-changes-toggle");
    expect(html).toContain("+0");
    expect(html).toContain('class="text-red-text">−0</span>');
    expect(html).not.toContain("data-turn-changes=");
    turnRowCache.setData(turnRowKey("chat-1", "user-1"), row());
    expect(renderFooter({ isLastTurn: false })).not.toContain("data-turn-changes");
  });

  it.each(["claude", "codex", "cursor"])("offers explicit reset for mirrored %s cloud changes without passive native reads", (agentId) => {
    const summary = row({ agentId, status: "completed", stopReason: "end_turn", files: [{
      path: "src/cloud.ts", status: "modified", additions: 4, deletions: 2,
    }] });
    const html = renderFooter({
      chatId: "cloud:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:chat",
      recordedSummary: summary,
    });
    expect(html).toContain("1 File Changed");
    expect(html).toContain("cloud.ts");
    expect(html).toContain("Review");
    expect(html).toContain("Turn actions");
    expect(useWorkspaceFileDiffSnapshot).not.toHaveBeenCalled();
  });

  it.each(["/personal/local", "/organization/local"])("leaves stopped-turn behavior unchanged in %s", cwd => {
    useSessionsStore.setState({ sessions: { "chat-1": { ...BLANK, cwd, agentId: "codex" } } });
    turnRowCache.setData(turnRowKey("chat-1", "user-1"), row({ status: "failed", stopReason: null }));
    expect(renderFooter()).toContain("AGENT STOPPED");
  });
  it.each(["interrupted", "failed"] as const)("shows one actionable cloud %s receipt even when later saved prompts exist", receiptState => {
    const cwd = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    useSessionsStore.setState({ sessions: { "chat-1": { ...BLANK, cwd, agentId: "codex", status: "ready" } } });
    const message = receiptState === "interrupted" ? "The worker restarted before this turn finished" : "This message wasn't accepted. Retry to send it again.";
    const html = renderFooter({ durablePrompt: true, receiptState, recoveryFailure: { kind: "transport-closed", message },
      isLastTurn: false, onRetry: async () => {} });
    expect(html).toContain(message.replaceAll("'", "&#x27;")); expect(html).toContain("Retry");
    expect(html.match(/data-turn-failure-card/g)).toHaveLength(1);
    expect(html).not.toContain("Retry in new chat"); expect(html).not.toContain("Working");
  });
  const interruption = {
    kind: "error_notice", id: "notice-local-interruption-user-1", severity: "error", recoverable: false,
    message: "Zeros closed before this turn finished.", createdAt: 2000,
    turnFailure: { kind: "transport-closed", turnId: "user-1" },
  } as const;

  it("retires a Local interruption to AGENT STOPPED when a newer turn follows", () => {
    turnRowCache.setData(turnRowKey("chat-1", "user-1"), row({ status: "failed", stopReason: null }));
    const html = renderFooter({ events: [interruption], isLastTurn: false });
    expect(html).toContain("AGENT STOPPED");
    expect(html).not.toContain("CONNECTION LOST");
    expect(html).not.toContain("data-turn-failure-card");
  });

  it("keeps the open window's error across engine recovery and uses the interruption on reopen", () => {
    turnRowCache.setData(turnRowKey("chat-1", "user-1"), row({ status: "failed", stopReason: null }));
    const failure = { kind: "transport-closed", stage: "prompt", agentId: "codex", message: "The engine connection could not be restored." } as const;
    const html = renderFooter({ events: [interruption], failure });
    expect(html).toContain(failure.message);
    expect(html).not.toContain(interruption.message);
    expect(renderFooter({ events: [interruption] })).toContain(interruption.message);
  });

  it("paints a reopened failure outside activity and replaces the generic stopped pill", () => {
    turnRowCache.setData(turnRowKey("chat-1", "user-1"), row({ status: "failed", stopReason: null }));
    const html = renderFooter({
      recoveryFailure: { kind: "protocol-error", message: "Selected model is at capacity." },
      isLastTurn: true,
      onRetry: async () => {},
    });
    expect(html).toContain("data-turn-failure-card");
    expect(html).toContain("Selected model is at capacity.");
    expect(html).toContain("Retry");
    expect(html).not.toContain("AGENT STOPPED");
  });

  it("keeps a historical reason as one compact status, without a banner or stale retry actions", () => {
    turnRowCache.setData(turnRowKey("chat-1", "user-1"), row({ status: "failed", stopReason: null }));
    const html = renderFooter({
      recoveryFailure: { kind: "session-expired", message: "Session expired." },
      isLastTurn: false,
      onRetry: async () => {},
      onRetryNewChat: async () => {},
    });
    expect(html).toContain("SESSION EXPIRED");
    expect(html).not.toContain("data-turn-failure-card");
    expect(html).not.toContain("Retry");
  });

  it("shows the failure card with its actions while the failed turn is the latest", () => {
    turnRowCache.setData(turnRowKey("chat-1", "user-1"), row({ status: "failed", stopReason: null }));
    const html = renderFooter({
      recoveryFailure: { kind: "session-expired", message: "Session expired." },
      isLastTurn: true,
      onRetry: async () => {},
      onRetryNewChat: async () => {},
    });
    expect(html).toContain("data-turn-failure-card");
    expect(html).toContain("Session expired.");
    expect(html).toContain("Retry");
  });

  it("paints STOPPED BY USER from the retained row, with no fetch first", () => {
    turnRowCache.setData(turnRowKey("chat-1", "user-1"), row());
    expect(renderFooter()).toContain("STOPPED BY USER");
  });

  it.each(["legacy", "durable"] as const)("keeps a parked %s Cloud plan clear of a user stop on first paint", mode => {
    const folder = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const summary = row({ agentId: "claude", folder });
    const props: Partial<Parameters<typeof TurnFooter>[0]> = {
      folder, recordedSummary: summary, fallbackStopReason: "cancelled",
      events: [{ id: "plan", kind: "tool", toolCallId: "plan", title: "ExitPlanMode", toolKind: undefined, status: "pending", createdAt: 1500, updatedAt: 1500,
        rawInput: { plan: "Write a test" }, rawOutput: { zerosPlanReview: "review-1" } }],
      ...(mode === "durable" ? { durablePrompt: true, receiptState: "cancelled",
        presentation: { source: "native", status: "cancelled", stopReason: "cancelled", startedAt: 1_000, endedAt: 2_000 } } : {}),
    };
    expect(renderFooter(props)).not.toContain("STOPPED BY USER");
    expect(renderFooter({ ...props, events: [] })).toContain("STOPPED BY USER");
    if (props.presentation) expect(renderFooter({ ...props, presentation: { ...props.presentation, source: "stop" } })).toContain("STOPPED BY USER");
    expect(renderFooter({
      ...props, presentation: undefined, receiptState: undefined, fallbackStopReason: null,
      recordedSummary: { ...summary, status: "completed", stopReason: null }, fallbackStatusLabel: "STOPPED BY USER",
    })).toContain("STOPPED BY USER");
  });

  it("dates a stopped turn from the row, not from its (absent) events", () => {
    // The exact reported turn: stopped a second after sending, so it has no
    // events to date it and nothing but the row to explain it. The recorded
    // 1s must survive — the elapsed timer counting from the prompt is the
    // reload glitch, not the truth.
    turnRowCache.setData(
      turnRowKey("chat-1", "user-1"),
      row({ startedAt: 1_000, endedAt: 2_000 }),
    );
    const html = renderFooter();
    expect(html).toContain("STOPPED BY USER");
    expect(html).toContain("1s");
  });

  it("says how a turn on another computer ended from what stands in its chat, and never asks this Mac about it", () => {
    const chatId = remoteScopedId({ hostId: HOST, workspaceId: PLACE }, CHAT);
    const ended = (over: Partial<TurnInfo>) => renderFooter({ chatId, folder: remoteWorkspaceKey({ hostId: HOST, workspaceId: PLACE }), recordedSummary: row({ agentId: null, summary: null, startedAt: 1_000, endedAt: 66_000, ...over }) });
    expect(ended({})).toContain("STOPPED BY USER");
    expect(ended({})).toContain("1m 5s");
    expect(ended({ status: "failed", stopReason: null })).toContain("AGENT STOPPED");
    expect(ended({ status: "completed", stopReason: "end_turn" })).not.toMatch(/STOPPED/);
    expect(turnCheckpointsAvailable(chatId)).toBe(false);
  });

  it.each(["cancelled", "failed"] as const)("replaces only the remote %s label with one notice", status => {
    const recordedSummary = { ...row({ status }), remoteInterruption: "unknown" as const };
    const html = renderFooter({ chatId: remoteScopedId({ hostId: HOST, workspaceId: PLACE }, CHAT), recordedSummary, readOnly: true });
    expect(html).toContain("This reply stopped before it finished.");
    expect(html).not.toMatch(/STOPPED BY USER|AGENT STOPPED/);
    expect(renderFooter({ recordedSummary })).not.toContain("This reply stopped");
  });

  it("without a cached row there is nothing to paint — hence the cache", () => {
    expect(renderFooter()).not.toContain("STOPPED BY USER");
  });

  it.each(["/personal/local", "/organization/local", "cloud"])("quiets older %s turn actions until the turn is hovered or focused", (placement) => {
    const summary = row({ status: "failed", stopReason: null, files: [{ path: "src/a.ts", status: "modified", additions: 2, deletions: 1 }] });
    turnRowCache.setData(turnRowKey("chat-1", "user-1"), summary);
    const props: Partial<Parameters<typeof TurnFooter>[0]> = {
      events: [{ kind: "text", role: "agent", id: "answer", text: "Done.", createdAt: 1_500 }],
      onFork: vi.fn(), onSideChat: vi.fn(),
      ...(placement === "cloud" ? {
        chatId: "cloud:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:chat",
        recordedSummary: summary,
      } : { folder: placement }),
    };
    const actions = (html: string) => {
      const start = html.indexOf("data-turn-footer-actions");
      expect(start).toBeGreaterThan(-1);
      const open = html.lastIndexOf("<div", start);
      return { tag: html.slice(open, html.indexOf(">", start) + 1), after: html.slice(start) };
    };

    const older = renderFooter({ ...props, isLastTurn: false });
    const quiet = actions(older);
    expect(quiet.tag).toContain("opacity-0");
    expect(quiet.tag).toContain("group-hover/turn:opacity-100");
    expect(quiet.tag).toContain("group-focus-within/turn:opacity-100");
    // An open usage card or actions menu keeps its trigger in view.
    expect(quiet.tag).toContain("has-[[data-state=open]]:opacity-100");
    for (const label of ["Turn usage", "Copy output", "Side chat from here", "Turn actions"]) {
      expect(quiet.after).toContain(label);
    }
    // Status and the changes toggle stay outside the quiet group.
    expect(older.indexOf("AGENT STOPPED")).toBeLessThan(older.indexOf("data-turn-footer-actions"));
    expect(quiet.after.indexOf("data-turn-changes-toggle")).toBeGreaterThan(quiet.after.indexOf("Turn actions"));
    expect(older.match(/data-turn-changes-toggle[^>]*/)?.[0]).not.toContain("opacity-0");

    const latest = actions(renderFooter({ ...props, isLastTurn: true }));
    expect(latest.tag).not.toContain("opacity-0");
    expect(latest.after).toContain("Copy output");
  });
});
