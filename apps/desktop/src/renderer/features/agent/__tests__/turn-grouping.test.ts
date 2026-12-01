import { describe, expect, it } from "vitest";

import type { AgentMessage, AgentTextMessage } from "../use-agent-session";
import {
  activeProviderTurnId,
  groupMessagesIntoTurns,
  isProviderTurnTail,
  isTailProviderTurnSegment,
  turnKey,
} from "../turn-grouping";
import { stabilizeTurns } from "../stable-turns";
import { isVisibleTranscriptEvent, partitionTurnSequence } from "../turn-partition";

it("hides saved provider warnings before grouping", () => {
  const prompt = user("turn-1", "Check the project");
  const saved = { ...startupWarning("notice-turn-1-warning-0"), code: undefined };
  expect(groupMessagesIntoTurns([prompt, saved])[0]?.events).toEqual([]);
});

function user(
  id: string,
  text: string,
  steeredTurnId?: string,
): AgentTextMessage {
  return {
    id,
    kind: "text",
    role: "user",
    text,
    createdAt: Number(id.replace(/\D/g, "")) || 1,
    ...(steeredTurnId ? { steeredTurnId } : {}),
  } as AgentTextMessage;
}

function event(id: string): AgentMessage {
  return {
    id,
    kind: "tool",
    toolCallId: id,
    title: "Edit",
    toolKind: "edit",
    status: "completed",
    createdAt: 1,
    updatedAt: 1,
  } as AgentMessage;
}

function startupWarning(id: string): AgentMessage {
  return {
    id,
    kind: "error_notice",
    code: "mcp_startup_status",
    severity: "warning",
    message: "cloudflare-api MCP is failed.",
    recoverable: true,
    createdAt: 1,
  };
}

describe("groupMessagesIntoTurns — legacy environment connection metadata", () => {
  function connection(state: "connected" | "disconnected"): AgentMessage {
    return {
      ...event(`environment-${state}`), kind: "tool", toolKind: "other",
      title: `Environment ${state}`, status: "completed",
      rawOutput: { environment: "zeros-fixture", state },
    } as AgentMessage;
  }

  it.each(["connected", "disconnected"] as const)("omits %s bookkeeping from counts, standalone and nested turns", (state) => {
    const metadata = connection(state);
    expect(groupMessagesIntoTurns([metadata])).toEqual([]);
    expect(isVisibleTranscriptEvent(metadata)).toBe(false);
    expect(partitionTurnSequence([metadata])).toEqual([]);
    const answer: AgentMessage = { ...user("answer", "Done"), role: "agent" };
    const prompt = user("u1", "Hello");
    const previous = groupMessagesIntoTurns([prompt, answer]);
    const messages = [prompt, answer, metadata];
    const refreshed = groupMessagesIntoTurns(messages);
    expect(refreshed[0].events).toEqual([answer]);
    expect(stabilizeTurns(previous, refreshed)).toBe(previous);
    expect(messages.at(-1)).toBe(metadata);
  });

  it("preserves actual tools, failures and unknown records with a similar title", () => {
    const metadata = connection("disconnected");
    const visible = [
      { ...metadata, status: "failed" },
      { ...metadata, status: "in_progress" },
      { ...metadata, nativeToolCallId: "native-tool" },
      { ...metadata, rawInput: { command: "check-environment" } },
      { ...metadata, toolKind: "mcp" },
      { ...metadata, rawOutput: { environment: "zeros-fixture", state: "disconnected", error: "Connection failed" } },
      { ...metadata, rawOutput: { message: "Unknown provider output" } },
    ].map((message, index) => ({ ...message, id: `visible-${index}` })) as AgentMessage[];
    expect(groupMessagesIntoTurns(visible)[0].events).toEqual(visible);
    expect(visible.every(isVisibleTranscriptEvent)).toBe(true);
  });
});

describe("groupMessagesIntoTurns — background MCP status", () => {
  it("does not create a system turn for startup notices restored from older builds", () => {
    expect(
      groupMessagesIntoTurns([
        startupWarning("status-1"),
        startupWarning("status-2"),
      ]),
    ).toEqual([]);
  });

  it("hides only startup notices while retaining tool errors, sign-in failures and other warnings", () => {
    const failedTool: AgentMessage = {
      ...event("mcp-call"),
      kind: "tool",
      toolKind: "mcp",
      status: "failed",
      rawOutput: { message: "Authentication required" },
    } as AgentMessage;
    const signInFailure = {
      ...startupWarning("oauth"),
      code: "mcp_oauth_failed",
    };
    const unrelatedWarning = { ...startupWarning("warning"), code: undefined };
    const messages = [
      startupWarning("before-prompt"),
      user("u1", "List workers"),
      startupWarning("during-prompt"),
      failedTool,
      signInFailure,
      unrelatedWarning,
      startupWarning("after-prompt"),
    ];
    const original = [...messages];
    const turns = groupMessagesIntoTurns(messages);

    expect(turns).toHaveLength(1);
    expect(turns[0].userPrompt?.id).toBe("u1");
    expect(turns[0].events).toEqual([
      failedTool,
      signInFailure,
      unrelatedWarning,
    ]);
    expect(turns[0].providerEvents).toBe(turns[0].events);
    expect(turns[0].events[0]).toBe(failedTool);
    expect(messages).toEqual(original);
  });

  it("retains visible turn references when an older engine sends more startup notices", () => {
    const messages = [user("u1", "Hello"), event("result")];
    const previous = groupMessagesIntoTurns(messages);
    const refreshed = groupMessagesIntoTurns([
      ...messages,
      startupWarning("refresh"),
    ]);

    expect(stabilizeTurns(previous, refreshed)).toBe(previous);
  });
});

describe("groupMessagesIntoTurns — mid-turn steering", () => {
  it("coalesces duplicate durable ids before producing React turn keys", () => {
    const turns = groupMessagesIntoTurns([
      user("u1", "initial request"),
      event("answer"),
      // A renderer/engine reconcile may replay the same durable user row after
      // its answer. It is one logical message, not a second visual turn.
      user("u1", "initial request"),
    ]);

    expect(turns).toHaveLength(1);
    expect(turns[0].events.map((message) => message.id)).toEqual(["answer"]);
    expect(new Set(turns.map(turnKey)).size).toBe(turns.length);
  });

  it("keeps steer bubbles as UI segments owned by the opening provider turn", () => {
    const turns = groupMessagesIntoTurns([
      user("u1", "initial request"),
      event("edit-before-steer"),
      user("u2", "also cover the edge case", "u1"),
      event("edit-after-steer"),
    ]);

    expect(turns).toHaveLength(2);
    expect(turns.map((turn) => turn.recordedTurnId)).toEqual(["u1", "u1"]);
    expect(turns.map((turn) => turn.isSteer)).toEqual([false, true]);
    expect(turns[1].providerEvents.map((message) => message.id)).toEqual([
      "edit-before-steer",
      "edit-after-steer",
    ]);
    expect(
      turns.map((turn, index) => isProviderTurnTail(turns, index)),
    ).toEqual([false, true]);
    expect(
      turns.map((turn, index) => isTailProviderTurnSegment(turns, index)),
    ).toEqual([true, true]);
  });

  it("does not merge a later ordinary prompt into the steered provider turn", () => {
    const turns = groupMessagesIntoTurns([
      user("u1", "initial request"),
      user("u2", "mid-turn direction", "u1"),
      event("answer-1"),
      user("u3", "next turn"),
      event("answer-2"),
    ]);

    expect(turns.map((turn) => turn.recordedTurnId)).toEqual([
      "u1",
      "u1",
      "u3",
    ]);
    expect(
      turns.map((turn, index) => isProviderTurnTail(turns, index)),
    ).toEqual([false, true, true]);
    expect(
      turns.map((turn, index) => isTailProviderTurnSegment(turns, index)),
    ).toEqual([false, false, true]);
  });

  it("finds the opening owner for mixed-version and repeated steers", () => {
    const messages = [
      user("u1", "initial request"),
      event("edit-before-steer"),
      user("u2", "first steer", "u1"),
      event("edit-after-steer"),
      { ...user("u3", "queued steer"), queued: true },
    ];

    expect(activeProviderTurnId(messages, "u3")).toBe("u1");
  });

  it("keeps every repeated-steer segment in the same active provider run", () => {
    const turns = groupMessagesIntoTurns([
      user("u1", "initial request"),
      event("before-steers"),
      user("u2", "first steer", "u1"),
      event("between-steers"),
      user("u3", "second steer", "u1"),
    ]);

    expect(
      turns.map((turn, index) => isTailProviderTurnSegment(turns, index)),
    ).toEqual([true, true, true]);
    expect(turns[2].providerEvents.map((message) => message.id)).toEqual([
      "before-steers",
      "between-steers",
    ]);
  });

  it("keeps each segment's provider history through that segment and resets at the next prompt", () => {
    const turns = groupMessagesIntoTurns([
      user("u1", "initial request"), event("first"),
      user("u2", "first steer", "u1"), event("second"),
      user("u3", "second steer", "u1"), event("third"),
      user("u4", "next request"), event("next"),
    ]);
    expect(turns.map(turn => turn.providerEvents.map(message => message.id))).toEqual([
      ["first"], ["first", "second"], ["first", "second", "third"], ["next"],
    ]);
    expect(turns.map(turn => turn.events.map(message => message.id))).toEqual([
      ["first"], ["second"], ["third"], ["next"],
    ]);
  });
});

describe("a mirrored cloud prompt row carrying turnSummary.usage (B3)", () => {
  it("parses through the history client and reaches the turn's recorded summary unchanged", async () => {
    const { fromPersistedMessage } = await import("../agent-history-client");
    const usage = { accountingVersion: 1, costKind: "estimated", inputTokens: 1200, outputTokens: 80, totalCostUsd: 0.0123,
      perModel: [{ model: "fixture-model", inputTokens: 1200, outputTokens: 80, costUsd: 0.0123 }] };
    const turnSummary = { ord: 1, agentId: "codex", summary: null, startedAt: 1, endedAt: 2, stopReason: "end_turn", status: "completed", files: [], usage };
    const prompt = fromPersistedMessage({ msgId: "opening", kind: "text", createdAt: 1,
      payload: JSON.stringify({ id: "opening", kind: "text", role: "user", text: "Change files", createdAt: 1, turnSummary }) });
    expect(prompt).not.toBeNull();
    const [turn] = groupMessagesIntoTurns([prompt!]);
    expect(turn?.recordedSummary).toEqual(turnSummary);
  });
});

describe("harness switch rows", () => {
  const switchRow = (id: string): AgentMessage => ({
    ...(event(id) as object),
    title: "Switched to Codex",
    toolKind: "harness_switch",
  }) as AgentMessage;

  it("moves a switch recorded before a prompt into that prompt's turn", () => {
    const turns = groupMessagesIntoTurns([
      user("u1", "first"), event("e1"), switchRow("s1"), user("u2", "second"), event("e2"),
    ]);
    expect(turns.map((t) => t.events.map((e) => e.id))).toEqual([["e1"], ["s1", "e2"]]);
    expect(turns[0].providerEvents.map((e) => e.id)).toEqual(["e1"]);
  });

  it("keeps a mid-turn switch where it happened", () => {
    const turns = groupMessagesIntoTurns([
      user("u1", "first"), event("e1"), switchRow("s1"), event("e2"), user("u2", "second"),
    ]);
    expect(turns[0].events.map((e) => e.id)).toEqual(["e1", "s1", "e2"]);
  });

  it("creates no empty turn for a switch before the first prompt", () => {
    const turns = groupMessagesIntoTurns([switchRow("s1"), user("u1", "first")]);
    expect(turns).toHaveLength(1);
    expect(turns[0].events.map((e) => e.id)).toEqual(["s1"]);
  });

  it("keeps a switch with its prompt when that turn stopped before any output", () => {
    const turns = groupMessagesIntoTurns([
      user("u1", "first"), event("e1"), switchRow("s1"), user("u2", "second"), user("u3", "third"),
    ]);
    expect(turns.map((t) => t.events.map((e) => e.id))).toEqual([["e1"], ["s1"], []]);
  });

  it("stays at the end when no prompt follows yet", () => {
    const turns = groupMessagesIntoTurns([user("u1", "first"), event("e1"), switchRow("s1")]);
    expect(turns[0].events.map((e) => e.id)).toEqual(["e1", "s1"]);
  });
});
