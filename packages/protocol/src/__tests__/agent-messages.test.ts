import { describe, it, expect, vi } from "vitest";
import {
  applyUpdate,
  type AgentMessage,
  type AgentTextMessage,
  type AgentToolMessage,
  type AgentUnknownMessage,
} from "../agent-messages";
import type { SessionNotification } from "../agent-events";

it("appends late resource links without replacing captured output and clears them on retraction", () => {
  const initial = applyUpdate([], { sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "report", title: "Report", kind: "mcp", status: "completed", content: [{ type: "content", content: { type: "text", text: "Report ready" } }], rawOutput: { structuredContent: { count: 2 } } } });
  const update: SessionNotification = { sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "report", resourceLinks: [{ type: "resource_link", uri: ".context/local/artifacts/report.csv", name: "Report" }] } };
  const next = applyUpdate(applyUpdate(initial, update), update);
  expect(next[0]).toMatchObject({ content: (initial[0] as AgentToolMessage).content, rawOutput: { structuredContent: { count: 2 } }, resourceLinks: [{ type: "resource_link", uri: ".context/local/artifacts/report.csv", name: "Report" }] });
  const retracted = applyUpdate(next, { sessionId: "s", update: { sessionUpdate: "tool_result_retraction", toolCallIds: ["report"] } });
  expect((applyUpdate(retracted, update)[0] as AgentToolMessage).resourceLinks).toBeUndefined();
});


function agentChunk(
  text: string,
  messageId?: string,
  phase?: "commentary" | "final_answer",
): SessionNotification {
  return {
    sessionId: "s",
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
      messageId,
      phase,
    },
  } as unknown as SessionNotification;
}

function userChunk(text: string, messageId?: string): SessionNotification {
  return {
    sessionId: "s",
    update: {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text },
      messageId,
    },
  } as unknown as SessionNotification;
}

describe("applyUpdate — shared agent-message coalescer", () => {
  describe("damaged saved rows", () => {
    const damaged: AgentUnknownMessage = Object.freeze({
      id: "damaged",
      kind: "unknown",
      createdAt: 1,
      parentToolId: "original-parent",
      rawPayload: Object.freeze({ text: 42 }),
    });
    const reply: AgentTextMessage = {
      id: "reply",
      messageId: "provider-reply",
      kind: "text",
      role: "agent",
      text: "Reply",
      createdAt: 2,
      parentToolId: "original-parent",
    };

    it("keeps the damaged row when a user message is recorded with the same ID", () => {
      const messages = [damaged, reply];
      const next = applyUpdate(messages, {
        sessionId: "s",
        update: {
          sessionUpdate: "user_message_recorded",
          message: { id: damaged.id, kind: "text", role: "user", text: "Replacement", createdAt: 3 },
        },
      });
      expect(next).toBe(messages);
      expect(next[0]).toBe(damaged);
    });

    it("keeps the damaged row under its original parent during parent updates", () => {
      const next = applyUpdate([damaged, reply], {
        sessionId: "s",
        update: {
          sessionUpdate: "message_parent_update",
          messageIds: [damaged.id, "provider-reply"],
          parentToolId: "new-parent",
        },
      });
      expect(next[0]).toBe(damaged);
      expect(next[1]).toMatchObject({ id: reply.id, parentToolId: "new-parent" });
    });

    it("keeps the damaged row when its parent is retracted", () => {
      const next = applyUpdate([damaged, reply], {
        sessionId: "s",
        update: { sessionUpdate: "message_retraction", messageIds: ["original-parent"] },
      });
      expect(next[0]).toBe(damaged);
      expect(next[1]).toMatchObject({ id: reply.id, retracted: true });
    });
  });

  it("records the last actual text update without moving the clock on completion replay", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      const first = applyUpdate([], agentChunk("Starting", "reply"));
      clock.mockReturnValue(900000);
      const last = applyUpdate(first, agentChunk(" and finishing", "reply"));
      expect(last[0]).toMatchObject({ createdAt: 1000, updatedAt: 900000 });
      clock.mockReturnValue(950000);
      const replay: SessionNotification = {
        sessionId: "s",
        update: {
          ...agentChunk("Starting and finishing", "reply").update,
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Starting and finishing" },
          messageId: "reply",
          textMode: "replace",
        },
      };
      expect(applyUpdate(last, replay)).toBe(last);
    } finally {
      clock.mockRestore();
    }
  });
  it("adopts a late native tool identity without replacing the durable row", () => {
    const initial = applyUpdate([], { sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "local", title: "Read", status: "completed", rawOutput: "file contents" } });
    const next = applyUpdate(initial, { sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "local", nativeToolCallId: "native" } });
    expect(next).toEqual([expect.objectContaining({ id: initial[0].id, nativeToolCallId: "native", status: "completed", rawOutput: "file contents" })]);
  });

  it("updates an exact message in place across concurrent tools and keeps replacements durable", () => {
    let messages = applyUpdate([], agentChunk("Draft", "reply"));
    messages = applyUpdate(messages, { sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "concurrent", title: "Read" } });
    const tool = messages[1];
    messages = applyUpdate(messages, agentChunk(" text", "reply"));
    expect(messages).toHaveLength(2);
    expect(messages[1]).toBe(tool);
    const corrected: SessionNotification = { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId: "reply", content: { type: "text", text: "Final" }, textMode: "replace", phase: "final_answer" } };
    messages = applyUpdate(messages, corrected);
    expect(messages[0]).toMatchObject({ text: "Final", phase: "final_answer" });
    expect(applyUpdate(messages, corrected)).toBe(messages);
    expect(messages[1]).toBe(tool);
  });

  it("preserves durable ids when replacing legacy interleaved fragments", () => {
    const first = applyUpdate([], agentChunk("old ", "reply"))[0];
    const second = { ...first, id: "fragment", text: "fragment" } as AgentTextMessage;
    const result = applyUpdate([first, second], { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId: "reply", content: { type: "text", text: "Corrected" }, textMode: "replace" } });
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ id: first.id, text: "Corrected" });
    expect(result[1]).toMatchObject({ id: "fragment", text: "" });
  });
  it("merges streaming chunks with the same messageId into one growing message", () => {
    let msgs: AgentMessage[] = [];
    msgs = applyUpdate(msgs, agentChunk("Hel", "m1"));
    msgs = applyUpdate(msgs, agentChunk("lo", "m1"));
    expect(msgs).toHaveLength(1);
    expect((msgs[0] as AgentTextMessage).text).toBe("Hello");
  });

  it("retains the Codex message phase while coalescing streamed chunks", () => {
    let msgs: AgentMessage[] = [];
    msgs = applyUpdate(msgs, agentChunk("Inspect", "m1", "commentary"));
    msgs = applyUpdate(msgs, agentChunk("ing", "m1", "commentary"));
    expect(msgs).toHaveLength(1);
    expect((msgs[0] as AgentTextMessage).text).toBe("Inspecting");
    expect((msgs[0] as AgentTextMessage).phase).toBe("commentary");
  });

  it("reclassifies a non-trailing Codex message without creating an empty duplicate", () => {
    let msgs: AgentMessage[] = [];
    msgs = applyUpdate(msgs, agentChunk("Checking the repository", "m1"));
    msgs = applyUpdate(msgs, {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        title: "Read",
        status: "in_progress",
      },
    } as unknown as SessionNotification);
    msgs = applyUpdate(msgs, agentChunk("", "m1", "commentary"));

    expect(msgs).toHaveLength(2);
    expect(msgs[0]).toMatchObject({
      kind: "text",
      role: "agent",
      text: "Checking the repository",
      messageId: "m1",
      phase: "commentary",
    });
    expect(msgs.filter((message) => message.kind === "text")).toHaveLength(1);
  });

  it("starts a new message when the messageId differs (next turn)", () => {
    let msgs: AgentMessage[] = [];
    msgs = applyUpdate(msgs, agentChunk("first", "m1"));
    msgs = applyUpdate(msgs, agentChunk("second", "m2"));
    expect(msgs).toHaveLength(2);
    expect((msgs[0] as AgentTextMessage).text).toBe("first");
    expect((msgs[1] as AgentTextMessage).text).toBe("second");
  });

  it("folds tool_call + tool_call_update onto a single tool message", () => {
    let msgs: AgentMessage[] = [];
    msgs = applyUpdate(msgs, {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        title: "Read",
        status: "pending",
      },
    } as unknown as SessionNotification);
    msgs = applyUpdate(msgs, {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
      },
    } as unknown as SessionNotification);
    const tool = msgs.find((m) => m.kind === "tool") as
      | AgentToolMessage
      | undefined;
    expect(tool).toBeTruthy();
    expect(tool!.status).toBe("completed");
    expect(tool!.title).toBe("Read");
  });

  it("keeps the first terminal timestamp stable across late tool metadata", () => {
    let msgs = applyUpdate([], {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        title: "AskUserQuestion",
        status: "in_progress",
        at: 10,
      },
    } as unknown as SessionNotification);
    msgs = applyUpdate(msgs, {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
        rawOutput: { vendor: "result" },
        at: 20,
      },
    } as unknown as SessionNotification);
    msgs = applyUpdate(msgs, {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        rawOutput: { zerosQuestion: { outcome: "answered" } },
        at: 30,
      },
    } as unknown as SessionNotification);

    const tool = msgs[0] as AgentToolMessage;
    expect(tool.updatedAt).toBe(30);
    expect(tool.settledAt).toBe(20);
  });

  it("does not mutate the input array (pure reducer)", () => {
    const before: AgentMessage[] = [];
    const after = applyUpdate(before, agentChunk("x", "m1"));
    expect(before).toHaveLength(0);
    expect(after).toHaveLength(1);
  });

  // The engine persists these prompt blocks without an ID because some providers never echo them.
  it("coalesces a multi-block user prompt into one bubble", () => {
    let msgs: AgentMessage[] = [];
    msgs = applyUpdate(msgs, userChunk("part one ", undefined));
    msgs = applyUpdate(msgs, userChunk("part two", undefined));
    expect(msgs).toHaveLength(1);
    expect((msgs[0] as AgentTextMessage).role).toBe("user");
    expect((msgs[0] as AgentTextMessage).text).toBe("part one part two");
  });

  it("an echoed user turn ADOPTS the speculative bubble (no duplicate)", () => {
    let msgs: AgentMessage[] = [];
    msgs = applyUpdate(msgs, userChunk("hello", undefined));
    expect(msgs).toHaveLength(1);
    expect((msgs[0] as AgentTextMessage).messageId).toBeUndefined();
    msgs = applyUpdate(msgs, userChunk("hello", "u1"));
    expect(msgs).toHaveLength(1);
    expect((msgs[0] as AgentTextMessage).messageId).toBe("u1");
    expect((msgs[0] as AgentTextMessage).text).toBe("hello");
  });

  it("does not fold ephemeral safety retry ids into durable messages", () => {
    const before: AgentMessage[] = [];
    const after = applyUpdate(before, {
      sessionId: "s",
      update: {
        sessionUpdate: "safety_review_retry_available",
        toolCallId: "review-1",
        retryId: "opaque-retry",
      },
    });
    expect(after).toBe(before);
  });

  it("coalesces a duration-only thinking completion onto the existing row", () => {
    let msgs: AgentMessage[] = [];
    msgs = applyUpdate(msgs, {
      sessionId: "s",
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "checking" },
        messageId: "thought-1",
      },
    });
    msgs = applyUpdate(msgs, {
      sessionId: "s",
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "" },
        messageId: "thought-1",
        durationMs: 2_400,
      },
    });

    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({
      kind: "text",
      role: "thought",
      text: "checking",
      durationMs: 2_400,
    });
  });
});

// Question requests use the provider's tool ID, which may differ from the timeline row's ID.
describe("applyUpdate — question tool-call identity + stamp durability", () => {
  it("copies nativeToolCallId from tool_call onto the message", () => {
    const msgs = applyUpdate([], {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "uuid-1",
        nativeToolCallId: "toolu_9",
        title: "AskUserQuestion",
        kind: "question",
        status: "in_progress",
      },
    } as unknown as SessionNotification);
    const tool = msgs[0] as AgentToolMessage;
    expect(tool.toolCallId).toBe("uuid-1");
    expect(tool.nativeToolCallId).toBe("toolu_9");
  });

  it("preserves the zerosQuestion stamp when a tool_result replaces rawOutput", () => {
    let msgs = applyUpdate([], {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        title: "AskUserQuestion",
        kind: "question",
        status: "in_progress",
      },
    } as unknown as SessionNotification);
    // The renderer writes the resolution directly to the row, outside the provider update stream.
    msgs = msgs.map((m) =>
      m.kind === "tool"
        ? {
            ...m,
            rawOutput: {
              zerosQuestion: { outcome: "answered", summary: "Redux" },
            },
          }
        : m,
    );
    msgs = applyUpdate(msgs, {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
        rawOutput: { vendor: "result body" },
      },
    } as unknown as SessionNotification);
    const out = (msgs[0] as AgentToolMessage).rawOutput as Record<
      string,
      unknown
    >;
    expect(out.vendor).toBe("result body");
    expect((out.zerosQuestion as { outcome?: string }).outcome).toBe(
      "answered",
    );
  });

  it("keeps a NON-object vendor rawOutput alongside the stamp", () => {
    let msgs = applyUpdate([], {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        title: "AskUserQuestion",
        kind: "question",
        status: "in_progress",
      },
    } as unknown as SessionNotification);
    msgs = msgs.map((m) =>
      m.kind === "tool"
        ? { ...m, rawOutput: { zerosQuestion: { outcome: "skipped" } } }
        : m,
    );
    msgs = applyUpdate(msgs, {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
        rawOutput: "plain text result",
      },
    } as unknown as SessionNotification);
    const out = (msgs[0] as AgentToolMessage).rawOutput as Record<
      string,
      unknown
    >;
    expect(out.output).toBe("plain text result");
    expect((out.zerosQuestion as { outcome?: string }).outcome).toBe("skipped");
  });

  it("a stamp-ONLY update overlays the existing vendor output (adapter settle after tool_result)", () => {
    let msgs = applyUpdate([], {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        title: "AskUserQuestion",
        kind: "question",
        status: "in_progress",
      },
    } as unknown as SessionNotification);
    msgs = applyUpdate(msgs, {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
        rawOutput: { vendor: "result body" },
      },
    } as unknown as SessionNotification);
    msgs = applyUpdate(msgs, {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        rawOutput: { zerosQuestion: { outcome: "answered", summary: "B" } },
      },
    } as unknown as SessionNotification);
    const out = (msgs[0] as AgentToolMessage).rawOutput as Record<
      string,
      unknown
    >;
    expect(out.vendor).toBe("result body");
    expect((out.zerosQuestion as { outcome?: string }).outcome).toBe(
      "answered",
    );
  });

  it("replaces rawOutput normally when no stamp exists (unchanged contract)", () => {
    let msgs = applyUpdate([], {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        title: "Read",
        status: "in_progress",
        rawOutput: { old: true },
      },
    } as unknown as SessionNotification);
    msgs = applyUpdate(msgs, {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
        rawOutput: { fresh: true },
      },
    } as unknown as SessionNotification);
    const out = (msgs[0] as AgentToolMessage).rawOutput as Record<
      string,
      unknown
    >;
    expect(out.fresh).toBe(true);
    expect(out.old).toBeUndefined();
  });
});

describe("applyUpdate — error_notice rows", () => {
  it("keeps a closed failure reason and drops one that could carry provider text", () => {
    const notice = (noticeId: string, failureReason: string) => ({ sessionId: "s", update: { sessionUpdate: "error_notice", noticeId,
      severity: "error", recoverable: false, message: "The agent could not complete this request.", failureReason } }) as SessionNotification;
    const [closed] = applyUpdate([], notice("closed", "reason=host_exited signal=SIGKILL exit=0 method=prompt"));
    expect(closed).toMatchObject({ failureReason: "reason=host_exited signal=SIGKILL exit=0 method=prompt" });
    const [native] = applyUpdate([], notice("native", "reason=run_error_event name=ConnectError native_code=resource_exhausted status=429"));
    expect(native).toMatchObject({ failureReason: "reason=run_error_event name=ConnectError native_code=resource_exhausted status=429" });
    for (const [id, value] of [["text", "reason=run_error_event detail=secret words"], ["free", "Connection reset by peer"], ["upper", "reason=Host"],
      ["worker code", "reason=run_error_event code=resource_exhausted"]])
      expect(applyUpdate([], notice(id, value))[0]).not.toHaveProperty("failureReason");
  });
  it("retains autonomous failure classification across persistence and replay", () => {
    const notification = {
      sessionId: "s",
      update: {
        sessionUpdate: "error_notice", noticeId: "background-verification",
        severity: "error", recoverable: false, code: "claude-background-failed",
        message: "Verify at https://example.com/verify", failureKind: "verification-required",
      },
    } as SessionNotification;
    const saved = JSON.parse(JSON.stringify(applyUpdate([], notification)));
    expect(saved[0]).toMatchObject({ failureKind: "verification-required", message: "Verify at https://example.com/verify" });
    expect(applyUpdate(saved, notification)).toBe(saved);
  });
  it("retains the exact failed turn across persistence and replay", () => {
    const notification = {
      sessionId: "s",
      update: {
        sessionUpdate: "error_notice",
        noticeId: "turn-failure-u1",
        severity: "error",
        message: "Selected model is at capacity.",
        turnFailure: { turnId: "u1", kind: "protocol-error" },
      },
    } as SessionNotification;
    const saved = JSON.parse(JSON.stringify(applyUpdate([], notification)));
    expect(saved[0].turnFailure).toEqual({
      turnId: "u1",
      kind: "protocol-error",
    });
    expect(applyUpdate(saved, notification)).toBe(saved);
  });

  it("appends one AgentErrorNoticeMessage per notice, deduped on noticeId", () => {
    let msgs = applyUpdate([], {
      sessionId: "s",
      update: {
        sessionUpdate: "error_notice",
        noticeId: "t1-error-0",
        severity: "error",
        message: "Codex: Reconnecting… 2/5",
        recoverable: true,
      },
    } as unknown as SessionNotification);
    msgs = applyUpdate(msgs, {
      sessionId: "s",
      update: {
        sessionUpdate: "error_notice",
        noticeId: "t1-error-1",
        severity: "error",
        message: "Codex: Reconnecting… 3/5",
      },
    } as unknown as SessionNotification);
    msgs = applyUpdate(msgs, {
      sessionId: "s",
      update: {
        sessionUpdate: "error_notice",
        noticeId: "t1-error-0",
        severity: "error",
        message: "Codex: Reconnecting… 2/5",
      },
    } as unknown as SessionNotification);
    expect(msgs).toHaveLength(2);
    expect(msgs.every((m) => m.kind === "error_notice")).toBe(true);
    expect((msgs[0] as { message: string }).message).toContain("2/5");
    expect((msgs[0] as { recoverable: boolean }).recoverable).toBe(true);
    expect((msgs[1] as { message: string }).message).toContain("3/5");
  });

  it("ignores a notice with no id or message (defensive)", () => {
    const out = applyUpdate([], {
      sessionId: "s",
      update: {
        sessionUpdate: "error_notice",
        noticeId: "",
        severity: "warning",
        message: "",
      },
    } as unknown as SessionNotification);
    expect(out).toHaveLength(0);
  });
});

describe("applyUpdate — engine-recorded user rows (Zeros Local CLI)", () => {
  const recorded = (message: AgentTextMessage): SessionNotification => ({
    sessionId: "s",
    update: { sessionUpdate: "user_message_recorded", message },
  });
  const from = { chatId: "chat-b", title: "Audit", agentId: "codex", link: "zeros-dev://chat/chat-b" };

  it("appends a whole row mid-turn without coalescing into the prompt before it", () => {
    const prompt = applyUpdate([], { sessionId: "s", update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Go" } } });
    const row: AgentTextMessage = { id: "u2", kind: "text", role: "user", text: "Progress", createdAt: 2, steeredTurnId: prompt[0]!.id, localFrom: from };
    const next = applyUpdate(prompt, recorded(row));
    expect(next).toHaveLength(2);
    expect(next[1]).toEqual(row);
    expect(applyUpdate(next, recorded({ ...row, text: "Progress!" }))).toHaveLength(2);
  });

  it("keeps a provider-adopted native id and lets a later echo adopt the row", () => {
    const row: AgentTextMessage = { id: "u1", kind: "text", role: "user", text: "Note", createdAt: 1, localNote: { ...from, event: "done", status: "completed" } };
    const echoed = applyUpdate(applyUpdate([], recorded(row)), {
      sessionId: "s",
      update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "[Zeros] Chat" }, messageId: "native-1" },
    });
    expect(echoed).toHaveLength(1);
    expect(echoed[0]).toMatchObject({ id: "u1", messageId: "native-1", localNote: { event: "done" } });
    expect(applyUpdate(echoed, recorded(row))[0]).toMatchObject({ messageId: "native-1" });
  });

  it("ignores malformed rows", () => {
    expect(applyUpdate([], recorded({ id: "", kind: "text", role: "user", text: "x", createdAt: 1 }))).toEqual([]);
    expect(applyUpdate([], recorded({ id: "a", kind: "text", role: "agent", text: "x", createdAt: 1 }))).toEqual([]);
  });
});

it("keeps a terminal notice's provider reset time and drops an invalid one", () => {
  const notice = (retryAt: unknown) => applyUpdate([], { sessionId: "s", update: {
    sessionUpdate: "error_notice", noticeId: "limit", severity: "error", recoverable: false, message: "Cursor rate limit",
    turnFailure: { turnId: "t", kind: "rate-limited" }, retryAt,
  } as SessionNotification["update"] })[0] as Extract<AgentMessage, { kind: "error_notice" }>;
  expect(notice(1_900_000_000_000).retryAt).toBe(1_900_000_000_000);
  for (const bad of [-1, 1.5, "1900000000000", Number.MAX_VALUE]) expect(notice(bad)).not.toHaveProperty("retryAt");
});
