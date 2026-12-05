import { describe, expect, it } from "vitest";
import { applyUpdate, type AgentMessage } from "@zeros/protocol/agent-messages";
import { reconcileHistoryMessages } from "../history-message-identity";
import { formatTranscript } from "../transcript-format";
import { synthesizeReplayPrompt } from "../replay";
import { partitionTurn } from "../turn-partition";

describe("fallback transcript persistence", () => {
  it("withdraws late-attributed child content without affecting siblings", () => {
    const send = (
      messages: AgentMessage[],
      update: import("@zeros/protocol/agent-events").SessionUpdate,
    ) => applyUpdate(messages, { sessionId: "s", update });
    let messages = send([], {
      sessionUpdate: "tool_call",
      toolCallId: "owner",
      title: "Agent",
      status: "in_progress",
    });
    messages = send(messages, {
      sessionUpdate: "message_retraction",
      messageIds: ["owner"],
    });
    messages = send(messages, {
      sessionUpdate: "agent_message_chunk",
      messageId: "child",
      content: { type: "text", text: "Withdrawn child" },
    });
    messages = send(messages, {
      sessionUpdate: "agent_message_chunk",
      messageId: "sibling",
      content: { type: "text", text: "Keep sibling" },
    });
    messages = send(messages, {
      sessionUpdate: "message_parent_update",
      parentToolId: "owner",
      messageIds: ["child"],
    });
    messages = send(messages, {
      sessionUpdate: "agent_message_chunk",
      parentToolId: "owner",
      messageId: "child-2",
      content: { type: "text", text: "Late withdrawn child" },
    });
    expect(formatTranscript(messages, "full").text).toContain("Keep sibling");
    expect(formatTranscript(messages, "full").text).not.toContain("Withdrawn");
    expect(formatTranscript(messages, "full").text).not.toContain(
      "Late withdrawn",
    );
  });
  it("uses the requested Codex safety fallback wording", () => {
    const messages = applyUpdate([], {
      sessionId: "s",
      update: {
        sessionUpdate: "model_fallback",
        noticeId: "codex",
        provider: "codex",
        scope: "session",
        reason: "cybersecurity",
        fromModel: "gpt-6-astra",
        toModel: "gpt-6.2-sol",
      },
    });
    expect(formatTranscript(messages, "full").text).toContain(
      "Model fallback to Sol 6.2 because of a cybersecurity-related safety check",
    );
  });
  it("says why a Cursor account fallback ran, with curated names", () => {
    const messages = applyUpdate([], {
      sessionId: "s",
      update: {
        sessionUpdate: "model_fallback",
        noticeId: "cursor",
        provider: "cursor",
        scope: "local",
        reason: "unavailable",
        fromModel: "grok-4.7",
        toModel: "composer-2.5",
      },
    });
    expect(formatTranscript(messages, "full").text).toContain(
      "Model fallback to Composer 2.5 because Grok 4.7 isn't available for this account",
    );
  });
  it("names the settings Cursor ran instead of the refused ones", () => {
    const fallback = (toSettings: { effort?: string | null; fast?: boolean | null }) =>
      formatTranscript(applyUpdate([], {
        sessionId: "s",
        update: {
          sessionUpdate: "model_fallback",
          noticeId: "settings",
          provider: "cursor",
          scope: "local",
          reason: "settings",
          fromModel: "grok-4.7",
          toModel: "grok-4.7",
          fromSettings: { effort: "xhigh", fast: false },
          toSettings,
        },
      }), "full").text;
    expect(fallback({ effort: "high", fast: true })).toContain(
      "Model fallback to Grok 4.7 High Fast because Cursor rejected Extra High",
    );
    expect(fallback({ effort: null, fast: null })).toContain(
      "Model fallback to Grok 4.7 default settings because Cursor rejected Extra High",
    );
  });
  it("keeps a withdrawn tool tombstone over stale history in either order", () => {
    const old = applyUpdate([], {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "t",
        title: "Withdrawn tool",
        status: "failed",
      },
    });
    const retired = applyUpdate(old, {
      sessionId: "s",
      update: { sessionUpdate: "message_retraction", messageIds: ["t"] },
    });
    for (const merged of [
      [...old, ...retired],
      [...retired, ...old],
    ]) {
      const history = reconcileHistoryMessages(
        JSON.parse(JSON.stringify(merged)) as AgentMessage[],
      );
      expect(history).toHaveLength(1);
      expect(partitionTurn(history)).toEqual({ working: [], finalOutput: [] });
      expect(formatTranscript(history, "full").text).not.toContain(
        "Withdrawn tool",
      );
    }
  });
  it("keeps a retracted result over stale completed history, including equal timestamps", () => {
    const old = applyUpdate([], {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "t",
        title: "Read",
        status: "failed",
        rawOutput: "Withdrawn failure",
      },
    });
    const retired = applyUpdate(old, {
      sessionId: "s",
      update: { sessionUpdate: "tool_result_retraction", toolCallIds: ["t"] },
    });
    const stale = {
      ...old[0],
      updatedAt: retired[0].kind === "tool" ? retired[0].updatedAt : 0,
    } as AgentMessage;
    const history = reconcileHistoryMessages([...retired, stale]);
    expect(history[0]).toMatchObject({
      status: "pending",
      resultRetracted: true,
    });
    expect(formatTranscript(history, "full").text).not.toContain(
      "Withdrawn failure",
    );
  });
  it.each([
    { scope: "local", reason: "refusal", visible: true },
    { scope: "session", reason: "refusal", visible: true },
    { scope: "local", reason: "overloaded", visible: false },
  ] as const)("keeps actionable Claude model changes visible ($scope, $reason)", ({ scope, reason, visible }) => {
    const messages = applyUpdate([], {
      sessionId: "s",
      update: {
        sessionUpdate: "model_fallback",
        noticeId: "n",
        provider: "claude",
        scope,
        reason,
        fromModel: "claude-sonnet-5",
        toModel: "claude-opus-5",
      },
    });
    const { finalOutput, working } = partitionTurn(messages);
    expect(finalOutput).toHaveLength(0);
    const output = formatTranscript(messages, "full").text;
    expect(output).toContain("Opus 5");
    if (visible) {
      expect(working).toHaveLength(1);
      expect(output).not.toContain("Provider notice");
    } else {
      expect(working).toHaveLength(0);
      expect(output).toContain("Provider notice");
      expect(formatTranscript(messages, "concise").text).not.toContain("Opus 5");
      expect(formatTranscript(messages, "handoff").text).not.toContain("Opus 5");
    }
  });
});

it("keeps a moderated replacement across overlapping history, export, and stale deltas", () => {
  const raw = applyUpdate([], { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId: "a", content: { type: "text", text: "private draft" } } });
  const safe = applyUpdate(raw, { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId: "a", textMode: "replace",
    moderation: { mode: "block", reason: "cyber", trustedAccess: false }, content: { type: "text", text: "private answer" } } });
  const newer = { ...raw[0], updatedAt: Date.now() + 1000 };
  for (const rows of [[...safe, newer], [newer, ...safe]]) {
    const merged = reconcileHistoryMessages(rows);
    const replay = applyUpdate(merged, { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId: "a", content: { type: "text", text: "late private delta" } } });
    expect(JSON.stringify(replay)).not.toContain("private");
    expect(formatTranscript(replay, "full").text).toContain("Response blocked");
  }
});

it.each([
  [{ mode: "hide" } as const, "This response isn't shown"],
  [{ mode: "block", reason: "cyber", trustedAccess: false } as const, "Response blocked"],
])("leaves nothing of a streamed answer that completion moderates (%o)", (moderation, notice) => {
  const send = (messages: AgentMessage[], update: import("@zeros/protocol/agent-events").SessionUpdate) =>
    applyUpdate(messages, { sessionId: "s", update });
  let messages = send([], { sessionUpdate: "user_message_chunk", content: { type: "text", text: "question" } });
  messages = send(messages, { sessionUpdate: "agent_message_chunk", messageId: "a", phase: "final_answer", content: { type: "text", text: "private one " } });
  messages = send(messages, { sessionUpdate: "tool_call", toolCallId: "t", title: "Read", status: "completed" });
  messages = send(messages, { sessionUpdate: "agent_message_chunk", messageId: "a", content: { type: "text", text: "private two" } });
  const streamed = messages.find((message) => message.kind === "text" && message.messageId === "a")!;
  messages = send(messages, { sessionUpdate: "agent_message_chunk", messageId: "a", textMode: "replace", phase: "final_answer",
    moderation, content: { type: "text", text: "notice" } });
  messages = send(messages, { sessionUpdate: "agent_message_chunk", messageId: "a", content: { type: "text", text: "private late" } });
  expect(JSON.stringify(messages)).not.toContain("private");
  const copied = partitionTurn(messages).finalOutput.map((message) => (message.kind === "text" ? message.text : "")).join("\n\n");
  expect(copied).toContain(notice);
  for (const style of ["full", "concise", "handoff"] as const) expect(formatTranscript(messages, style).text).not.toContain("private");
  expect(synthesizeReplayPrompt(messages).text).not.toContain("private");
  const stale = { ...streamed, updatedAt: Date.now() + 1000 };
  for (const rows of [[...messages, stale], [stale, ...messages]]) expect(JSON.stringify(reconcileHistoryMessages(rows))).not.toContain("private");
});
