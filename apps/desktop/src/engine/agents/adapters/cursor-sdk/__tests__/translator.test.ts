// Tests for the @cursor/sdk SDKMessage → SessionNotification translator
// Pure translation logic — no SDK or credential required.

import { describe, it, expect } from "vitest";
import { CursorSdkTranslator } from "../translator";
import type { SessionNotification } from "../../../types";
import type { ParsedSubagentTranscript } from "../subagent-transcript";

function capture() {
  const out: SessionNotification[] = [];
  const t = new CursorSdkTranslator({
    sessionId: "s1",
    emit: (n) => out.push(n),
  });
  return { t, out };
}
const updates = (out: SessionNotification[]) => out.map((n) => n.update);

describe("CursorSdkTranslator", () => {
  it("maps assistant text blocks to agent_message_chunk (coalesced id)", () => {
    const { t, out } = capture();
    t.feed({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Hello " },
          { type: "text", text: "world" },
        ],
      },
    });
    const u = updates(out);
    expect(u).toHaveLength(2);
    expect(u[0]).toMatchObject({ sessionUpdate: "agent_message_chunk" });
    // Both chunks share one synthesized messageId so the UI coalesces them.
    expect((u[0] as { messageId: string }).messageId).toBe(
      (u[1] as { messageId: string }).messageId,
    );
  });

  it("maps thinking to agent_thought_chunk", () => {
    const { t, out } = capture();
    t.feed({
      type: "thinking",
      text: "pondering",
      thinking_duration_ms: 1_250,
    });
    expect(updates(out)[0]).toMatchObject({
      sessionUpdate: "agent_thought_chunk",
      durationMs: 1_250,
    });
  });

  it("uses onDelta/onStep as an ordered source without duplicating the SDK stream", () => {
    const { t, out } = capture();
    t.feedDelta({ type: "text-delta", text: "Hello" });
    t.feedStep({
      type: "assistantMessage",
      message: { text: "Hello" },
    });
    // The ordinary SDK stream still carries a completed assistant message.
    // Once native callbacks have supplied this category, it is a replay and
    // must not append the answer a second time.
    t.feed({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Hello" }],
      },
    });

    expect(
      updates(out).filter((u) => u.sessionUpdate === "agent_message_chunk"),
    ).toHaveLength(1);
  });

  it("retains every completed callback step when a runtime omits deltas", () => {
    const { t, out } = capture();
    t.feedStep({
      type: "assistantMessage",
      message: { text: "first answer" },
    });
    t.feedStep({
      type: "assistantMessage",
      message: { text: "second answer" },
    });
    t.feedStep({
      type: "thinkingMessage",
      message: { text: "first thought", thinkingDurationMs: 10 },
    });
    t.feedStep({
      type: "thinkingMessage",
      message: { text: "second thought", thinkingDurationMs: 20 },
    });
    t.feedStep({
      type: "toolCall",
      message: {
        type: "readToolCall",
        args: { path: "a.ts" },
        result: { success: { content: "a" } },
      },
    });
    t.feedStep({
      type: "toolCall",
      message: {
        type: "readToolCall",
        args: { path: "b.ts" },
        result: { success: { content: "b" } },
      },
    });

    expect(
      updates(out)
        .filter((update) => update.sessionUpdate === "agent_message_chunk")
        .map(
          (update) =>
            (update.content as { type: "text"; text: string }).text,
        ),
    ).toEqual(["first answer", "second answer"]);
    expect(
      updates(out)
        .filter((update) => update.sessionUpdate === "agent_thought_chunk")
        .map(
          (update) =>
            (update.content as { type: "text"; text: string }).text,
        ),
    ).toEqual(["first thought", "second thought"]);
    expect(
      updates(out).filter((update) => update.sessionUpdate === "tool_call"),
    ).toHaveLength(2);
  });

  it("suppresses only the completed stream messages mirrored by callback steps", () => {
    const { t, out } = capture();
    t.feedStep({
      type: "assistantMessage",
      message: { text: "from callback" },
    });
    t.feed({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "from callback" },
          { type: "text", text: "stream only" },
        ],
      },
    });
    t.feedStep({
      type: "thinkingMessage",
      message: { text: "callback thought", thinkingDurationMs: 10 },
    });
    t.feed({
      type: "thinking",
      text: "callback thought",
      thinking_duration_ms: 10,
    });
    t.feed({ type: "thinking", text: "stream thought" });

    const callbackTool = {
      type: "readToolCall",
      args: { path: "a.ts" },
      result: { success: { content: "a" } },
    };
    t.feedStep({ type: "toolCall", message: callbackTool });
    t.feed({
      type: "tool_call",
      call_id: "stream-mirror",
      name: callbackTool.type,
      status: "completed",
      args: callbackTool.args,
      result: callbackTool.result,
    });
    t.feed({
      type: "tool_call",
      call_id: "stream-only",
      name: "readToolCall",
      status: "completed",
      args: { path: "b.ts" },
      result: { success: { content: "b" } },
    });

    expect(
      updates(out)
        .filter((update) => update.sessionUpdate === "agent_message_chunk")
        .map(
          (update) =>
            (update.content as { type: "text"; text: string }).text,
        ),
    ).toEqual(["from callback", "stream only"]);
    expect(
      updates(out)
        .filter((update) => update.sessionUpdate === "agent_thought_chunk")
        .map(
          (update) =>
            (update.content as { type: "text"; text: string }).text,
        ),
    ).toEqual(["callback thought", "stream thought"]);
    expect(
      updates(out).filter((update) => update.sessionUpdate === "tool_call"),
    ).toHaveLength(2);
  });

  it("projects callback thinking duration onto the native thinking row", () => {
    const { t, out } = capture();
    t.feedDelta({ type: "thinking-delta", text: "checking" });
    t.feedDelta({
      type: "thinking-completed",
      thinkingDurationMs: 2_400,
    });

    expect(updates(out)).toEqual([
      expect.objectContaining({ sessionUpdate: "agent_thought_chunk" }),
      expect.objectContaining({
        sessionUpdate: "agent_thought_chunk",
        durationMs: 2_400,
      }),
    ]);
  });

  it("updates one live tool card as callback arguments become complete", () => {
    const { t, out } = capture();
    t.feedDelta({
      type: "tool-call-started",
      callId: "native-1",
      toolCall: { type: "readToolCall", args: { path: "a" } },
    });
    t.feedDelta({
      type: "partial-tool-call",
      callId: "native-1",
      toolCall: { type: "readToolCall", args: { path: "app.ts" } },
    });

    expect(updates(out)).toEqual([
      expect.objectContaining({
        sessionUpdate: "tool_call",
        status: "in_progress",
      }),
      expect.objectContaining({
        sessionUpdate: "tool_call_update",
        status: "in_progress",
        rawInput: { path: "app.ts" },
      }),
    ]);
    expect((updates(out)[0] as { toolCallId: string }).toolCallId).toBe(
      (updates(out)[1] as { toolCallId: string }).toolCallId,
    );
  });

  it("opens an in_progress card on tool_call running, then completes it", () => {
    const { t, out } = capture();
    t.feed({
      type: "tool_call",
      call_id: "c1",
      name: "readToolCall",
      status: "running",
      args: { path: "a.ts" },
    });
    t.feed({
      type: "tool_call",
      call_id: "c1",
      name: "readToolCall",
      status: "completed",
      result: { success: {} },
    });
    const u = updates(out);
    expect(u[0]).toMatchObject({
      sessionUpdate: "tool_call",
      kind: "read",
      status: "in_progress",
    });
    expect(u[1]).toMatchObject({
      sessionUpdate: "tool_call_update",
      status: "completed",
    });
    // Same toolCallId across the two so the card updates in place.
    expect((u[0] as { toolCallId: string }).toolCallId).toBe(
      (u[1] as { toolCallId: string }).toolCallId,
    );
  });

  it("maps error status to a failed tool card", () => {
    const { t, out } = capture();
    t.feed({
      type: "tool_call",
      call_id: "c2",
      name: "shellToolCall",
      status: "running",
      args: { command: "ls" },
    });
    t.feed({
      type: "tool_call",
      call_id: "c2",
      name: "shellToolCall",
      status: "error",
      result: { error: "boom" },
    });
    const u = updates(out);
    expect(u[0]).toMatchObject({ kind: "execute", status: "in_progress" });
    expect(u[1]).toMatchObject({
      sessionUpdate: "tool_call_update",
      status: "failed",
    });
  });

  it("renders createPlan and updateTodos as ordinary tool rows, not a Zeros checklist", () => {
    const { t, out } = capture();
    t.feed({
      type: "tool_call",
      call_id: "plan-1",
      name: "createPlan",
      status: "completed",
      args: { plan: "1. Audit\n2. Fix" },
      result: { status: "success", value: {} },
    });
    t.feed({
      type: "tool_call",
      call_id: "todo-1",
      name: "updateTodos",
      status: "completed",
      args: { todos: [{ content: "Audit", status: "completed" }] },
      result: {
        status: "success",
        value: {
          todos: [{ content: "Audit", status: "completed" }],
          totalCount: 1,
        },
      },
    });

    const toolRows = updates(out).filter(
      (u) => u.sessionUpdate === "tool_call",
    );
    expect(toolRows).toEqual([
      expect.objectContaining({
        title: "Creating plan",
        kind: "other",
        status: "completed",
      }),
      expect.objectContaining({
        title: "Updating todos",
        kind: "other",
        status: "completed",
      }),
    ]);
    expect(
      updates(out).some(
        (u) => (u as { sessionUpdate?: string }).sessionUpdate === "plan_update",
      ),
    ).toBe(false);
  });

  it("surfaces generated images without persisting imageData in raw JSON", () => {
    const { t, out } = capture();
    const imageData = "aGVsbG8=";
    t.feed({
      type: "tool_call",
      call_id: "image-1",
      name: "generateImage",
      status: "completed",
      args: { description: "A small blue square", filePath: "/tmp/blue.png" },
      result: {
        status: "success",
        value: { filePath: "/tmp/blue.png", imageData },
      },
    });

    const row = updates(out)[0] as unknown as {
      title: string;
      rawOutput: unknown;
      content?: Array<{ content?: { type?: string; data?: string } }>;
    };
    expect(row.title).toBe("Generating image");
    expect(JSON.stringify(row.rawOutput)).not.toContain(imageData);
    expect(row.rawOutput).toMatchObject({
      status: "success",
      value: { fileName: "blue.png", filePath: "/tmp/blue.png" },
    });
    expect(row.content?.[0]?.content).toMatchObject({
      type: "image",
      data: imageData,
    });
  });

  it("handles adversarial image paths in linear time", () => {
    const { t, out } = capture();
    const start = performance.now();
    t.feed({ type: "tool_call", call_id: "path-bounds", name: "generateImage", status: "completed", args: {}, result: {
      status: "success", value: { filePath: "/".repeat(65_536) + "blue.png", imageData: "aGVsbG8=" },
    } });
    expect(performance.now() - start).toBeLessThan(500);
    expect(updates(out)).toHaveLength(1);
  });

  it("keeps screen recordings inspectable while redacting provider-local paths", () => {
    const { t, out } = capture();
    t.feed({
      type: "tool_call",
      call_id: "screen-1",
      name: "recordScreen",
      status: "completed",
      args: { mode: "SAVE_RECORDING" },
      result: {
        status: "success",
        value: {
          path: "/private/provider/capture.mov",
          recordingDurationMs: 3_400,
          wasPriorRecordingCancelled: false,
        },
      },
    });

    expect(updates(out)[0]).toMatchObject({
      title: "Saving screen recording",
      kind: "other",
      rawOutput: {
        status: "success",
        value: {
          fileName: "capture.mov",
          recordingDurationMs: 3_400,
          wasPriorRecordingCancelled: false,
        },
      },
    });
    expect(JSON.stringify(updates(out)[0])).not.toContain("/private/provider");
  });

  it("preserves Cursor's truncation flags as safe inspectable metadata", () => {
    const { t, out } = capture();
    t.feed({
      type: "tool_call",
      call_id: "truncated-1",
      name: "read",
      status: "completed",
      args: { path: "large.log" },
      result: { status: "success", value: { content: "tail" } },
      truncated: { args: true, result: true },
    });

    expect(updates(out)[0]).toMatchObject({
      rawInput: {
        path: "large.log",
        zerosTransport: { truncated: true },
      },
      rawOutput: {
        status: "success",
        value: { content: "tail" },
        zerosTransport: { truncated: true },
      },
    });
  });

  it("does not double-open when assistant tool_use precedes the tool_call message", () => {
    const { t, out } = capture();
    t.feed({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "c3",
            name: "editToolCall",
            input: { path: "x.ts" },
          },
        ],
      },
    });
    t.feed({
      type: "tool_call",
      call_id: "c3",
      name: "editToolCall",
      status: "running",
      args: { path: "x.ts" },
    });
    const opens = updates(out).filter((u) => u.sessionUpdate === "tool_call");
    expect(opens).toHaveLength(1);
    expect(opens[0]).toMatchObject({ kind: "edit", mergeKey: "edit:x.ts" });
  });

  it("tracks stop reasons from status messages", () => {
    const a = capture();
    a.t.feed({ type: "status", status: "FINISHED" });
    expect(a.t.sawTerminal).toBe(true);
    expect(a.t.stopReason).toBe("end_turn");

    const b = capture();
    b.t.feed({ type: "status", status: "CANCELLED" });
    expect(b.t.stopReason).toBe("cancelled");
  });

  it("flags an in-band ERROR/EXPIRED status via sawError (so the adapter can fail the turn)", () => {
    const a = capture();
    expect(a.t.sawError).toBe(false);
    a.t.feed({ type: "status", status: "ERROR" });
    expect(a.t.sawTerminal).toBe(true);
    expect(a.t.sawError).toBe(true);

    const b = capture();
    b.t.feed({ type: "status", status: "EXPIRED" });
    expect(b.t.sawError).toBe(true);

    // A normal finish must NOT flag an error.
    const c = capture();
    c.t.feed({ type: "status", status: "FINISHED" });
    expect(c.t.sawError).toBe(false);
  });

  it("captures the ERROR/EXPIRED status message as errorDetail", () => {
    const a = capture();
    a.t.feed({
      type: "status",
      status: "ERROR",
      message: "Rate limit exceeded",
    });
    expect(a.t.sawError).toBe(true);
    expect(a.t.errorDetail).toBe("Rate limit exceeded");

    const b = capture();
    b.t.feed({ type: "status", status: "EXPIRED", message: "Session expired" });
    expect(b.t.errorDetail).toBe("Session expired");
  });

  it("leaves errorDetail null when the ERROR status carries no message", () => {
    const { t } = capture();
    t.feed({ type: "status", status: "ERROR" });
    expect(t.sawError).toBe(true);
    expect(t.errorDetail).toBeNull();
  });

  it("ignores user echoes and tolerates unknown message types", () => {
    const { t, out } = capture();
    t.feed({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "hi" }] },
    });
    t.feed({ type: "bogus_future_type" });
    expect(out).toHaveLength(0);
  });

  // ── Subagent (`task` tool) internals ─────────────────────────
  // Cursor runs subagents as a black box: no live stream, `conversationSteps`
  // empty in local mode — the child's tool calls live in its on-disk transcript
  // (read via the injected loadSubagentTranscript). The translator DEFERS the
  // read to flushSubagents() (after the run ends, so the file is flushed) and
  // emits the steps as parentToolId-tagged children + the report as the answer.

  /** Updates tagged as children of `parentId` (tool calls / text / thinking). */
  const childrenOf = (out: SessionNotification[], parentId: string) =>
    updates(out).filter(
      (u) => (u as { parentToolId?: string }).parentToolId === parentId,
    );
  /** The report surfaced as the parent task card's answer (a content-bearing
   *  tool_call_update on the parent toolCallId). */
  const answerOf = (
    out: SessionNotification[],
    parentId: string,
  ): string | undefined => {
    const withContent = updates(out).find(
      (u) =>
        u.sessionUpdate === "tool_call_update" &&
        (u as { toolCallId?: string }).toolCallId === parentId &&
        (u as { content?: unknown }).content,
    ) as { content?: Array<{ content: { text: string } }> } | undefined;
    return withContent?.content?.[0]?.content.text;
  };

  /** Run a `task` subagent via the conversationSteps fallback (no transcript
   *  reader), flushing afterwards as the adapter does. */
  const subagentRun = async (
    steps: unknown[],
    extraValue: Record<string, unknown> = {},
  ) => {
    const { t, out } = capture();
    t.feed({
      type: "tool_call",
      call_id: "t1",
      name: "task",
      status: "running",
      args: {
        description: "Explore",
        prompt: "do it",
        subagentType: { kind: "explore" },
      },
    });
    t.feed({
      type: "tool_call",
      call_id: "t1",
      name: "task",
      status: "completed",
      result: {
        status: "success",
        value: {
          isBackground: false,
          backgroundReason: "agentRequest",
          conversationSteps: steps,
          ...extraValue,
        },
      },
    });
    await t.flushSubagents();
    return {
      out,
      parentId: (updates(out)[0] as { toolCallId: string }).toolCallId,
    };
  };

  it("lifts a subagent's conversationSteps into parentToolId-tagged children", async () => {
    const { out, parentId } = await subagentRun([
      { type: "thinkingMessage", message: { text: "Let me look" } },
      {
        type: "toolCall",
        message: {
          type: "read",
          args: { path: "a.ts" },
          result: {
            status: "success",
            value: { content: "l1\nl2", totalLines: 2 },
          },
        },
      },
      {
        type: "toolCall",
        message: {
          type: "shell",
          args: { command: "ls" },
          result: {
            status: "success",
            value: {
              exitCode: 0,
              signal: "",
              stdout: "a.ts",
              stderr: "",
              executionTime: 5,
            },
          },
        },
      },
      { type: "toolCall", message: { type: "grep", args: { pattern: "foo" } } },
      { type: "assistantMessage", message: { text: "Here is the summary." } },
    ]);
    const u = updates(out);
    expect(u[0]).toMatchObject({
      sessionUpdate: "tool_call",
      kind: "task",
      status: "in_progress",
    });
    expect(u[1]).toMatchObject({
      sessionUpdate: "tool_call_update",
      status: "completed",
    });
    const children = childrenOf(out, parentId);
    expect(children).toHaveLength(4); // thinking + read + shell + grep (trailing answer held back)
    expect(children[0]).toMatchObject({ sessionUpdate: "agent_thought_chunk" });
    expect(children[1]).toMatchObject({
      sessionUpdate: "tool_call",
      kind: "read",
    });
    expect(children[2]).toMatchObject({
      sessionUpdate: "tool_call",
      kind: "execute",
    });
    expect(children[3]).toMatchObject({
      sessionUpdate: "tool_call",
      kind: "search",
    });
  });

  it("surfaces the trailing assistant message as the card's answer (not duplicated as a child)", async () => {
    const { out, parentId } = await subagentRun([
      { type: "toolCall", message: { type: "read", args: { path: "a.ts" } } },
      { type: "assistantMessage", message: { text: "Final answer." } },
    ]);
    expect(answerOf(out, parentId)).toBe("Final answer.");
    // The answer must NOT also appear as an agent_message_chunk child.
    expect(
      childrenOf(out, parentId).some(
        (c) => c.sessionUpdate === "agent_message_chunk",
      ),
    ).toBe(false);
  });

  it("falls back to resultSuffix when the subagent has no assistant message", async () => {
    const { out, parentId } = await subagentRun(
      [{ type: "toolCall", message: { type: "read", args: { path: "a.ts" } } }],
      { resultSuffix: "Done exploring." },
    );
    expect(answerOf(out, parentId)).toBe("Done exploring.");
  });

  it("maps a subagent edit step to an edit card with a diff", async () => {
    const { out, parentId } = await subagentRun([
      {
        type: "toolCall",
        message: {
          type: "edit",
          args: { path: "x.ts" },
          result: {
            status: "success",
            value: {
              diffString: "@@ -1 +1 @@\n-a\n+b",
              linesAdded: 1,
              linesRemoved: 1,
            },
          },
        },
      },
    ]);
    const child = childrenOf(out, parentId)[0] as {
      kind: string;
      rawInput: { path: string; diff: string };
    };
    expect(child).toMatchObject({ sessionUpdate: "tool_call", kind: "edit" });
    expect(child.rawInput.path).toBe("x.ts");
    expect(child.rawInput.diff).toContain("@@");
  });

  it("does not emit children for the legacy {success} result shape (backward compat)", async () => {
    const { out, parentId } = await (async () => {
      const { t, out } = capture();
      t.feed({
        type: "tool_call",
        call_id: "t2",
        name: "task",
        status: "running",
        args: { description: "x", prompt: "y" },
      });
      t.feed({
        type: "tool_call",
        call_id: "t2",
        name: "task",
        status: "completed",
        result: { success: { text: "old shape" } },
      });
      await t.flushSubagents();
      return {
        out,
        parentId: (updates(out)[0] as { toolCallId: string }).toolCallId,
      };
    })();
    expect(childrenOf(out, parentId)).toHaveLength(0); // no internals
    expect(answerOf(out, parentId)).toBe("old shape"); // but the report still surfaces
  });

  // ── Transcript path (the real local-SDK source) ──────────────
  // Cursor leaves conversationSteps empty in local mode; the subagent's tool
  // calls live in its on-disk transcript, read via the injected
  // loadSubagentTranscript (keyed by the agentId on the task args), at flush.

  it("streams subagent tools and narration at checkpoints, then reconciles the report at flush", async () => {
    const out: SessionNotification[] = [];
    let visibleTools = 1; // simulate the transcript growing tool-by-tool
    const t = new CursorSdkTranslator({
      sessionId: "s1",
      emit: (n) => out.push(n),
      loadSubagentTranscript: () => ({
        steps: [
          { type: "text", text: "Exploring" },
          ...Array.from({ length: visibleTools }, (_, i) => ({
            type: "tool" as const,
            toolKind: "read",
            title: "Read",
            status: "completed" as const,
            rawInput: { path: `f${i}.ts` },
          })),
        ],
        finalText: "# Report",
      }),
    });
    t.feed({
      type: "tool_call",
      call_id: "tt",
      name: "task",
      status: "running",
      args: { description: "x", prompt: "y", agentId: "sub-1" },
    });
    const parentId = (updates(out)[0] as { toolCallId: string }).toolCallId;
    const toolChildren = () =>
      childrenOf(out, parentId).filter((c) => c.sessionUpdate === "tool_call");

    await t.pollSubagents(); // sees 1 tool
    expect(toolChildren()).toHaveLength(1);
    visibleTools = 2;
    await t.pollSubagents(); // sees 2 — emits ONLY the new one (deduped)
    expect(toolChildren()).toHaveLength(2);
    // Narration is visible at the same checkpoint as the tools.
    expect(
      childrenOf(out, parentId).some(
        (c) => c.sessionUpdate === "agent_message_chunk",
      ),
    ).toBe(true);

    t.feed({
      type: "tool_call",
      call_id: "tt",
      name: "task",
      status: "completed",
      result: { status: "success" },
    });
    await t.flushSubagents();
    expect(toolChildren()).toHaveLength(2); // no dup of the live-streamed tools
    expect(
      childrenOf(out, parentId).filter(
        (c) => c.sessionUpdate === "agent_message_chunk",
      ),
    ).toHaveLength(1); // no duplicate narration at flush
    expect(answerOf(out, parentId)).toBe("# Report");
  });

  it("defers the read to flushSubagents — nothing until the run ends", async () => {
    const out: SessionNotification[] = [];
    let reads = 0;
    const t = new CursorSdkTranslator({
      sessionId: "s1",
      emit: (n) => out.push(n),
      loadSubagentTranscript: () => {
        reads++;
        return {
          steps: [
            {
              type: "tool",
              toolKind: "read",
              title: "Read",
              status: "completed",
              rawInput: { path: "a.ts" },
            },
          ],
          finalText: "",
        };
      },
    });
    t.feed({
      type: "tool_call",
      call_id: "tt",
      name: "task",
      status: "running",
      args: { description: "x", prompt: "y", agentId: "sub-1" },
    });
    t.feed({
      type: "tool_call",
      call_id: "tt",
      name: "task",
      status: "completed",
      result: { status: "success" },
    });
    expect(reads).toBe(0); // NOT read during streaming (avoids the write race)
    await t.flushSubagents();
    expect(reads).toBe(1); // read after the run ends
  });

  it("prefers the on-disk transcript over conversationSteps and keys by the task agentId", async () => {
    const out: SessionNotification[] = [];
    const seen: string[] = [];
    const t = new CursorSdkTranslator({
      sessionId: "s1",
      emit: (n) => out.push(n),
      loadSubagentTranscript: (agentId) => {
        seen.push(agentId);
        return {
          steps: [
            { type: "thought", text: "thinking" },
            {
              type: "tool",
              toolKind: "read",
              title: "Read",
              status: "completed",
              rawInput: { path: "a.ts" },
            },
            {
              type: "tool",
              toolKind: "search",
              title: "Grep",
              status: "completed",
              rawInput: { pattern: "x" },
            },
          ],
          finalText: "# Report",
        };
      },
    });
    t.feed({
      type: "tool_call",
      call_id: "tt",
      name: "task",
      status: "running",
      args: { description: "Explore", prompt: "go", agentId: "sub-123" },
    });
    // The result carries conversationSteps, but the transcript must WIN.
    t.feed({
      type: "tool_call",
      call_id: "tt",
      name: "task",
      status: "completed",
      result: {
        status: "success",
        value: {
          isBackground: false,
          conversationSteps: [
            {
              type: "toolCall",
              message: { type: "glob", args: { globPattern: "**/*" } },
            },
          ],
        },
      },
    });
    await t.flushSubagents();
    const parentId = (updates(out)[0] as { toolCallId: string }).toolCallId;
    expect(seen).toEqual(["sub-123"]); // located by the task agentId
    expect(answerOf(out, parentId)).toBe("# Report"); // transcript final text
    const children = childrenOf(out, parentId);
    expect(children).toHaveLength(3); // thought + read + grep; the conversationStep glob must NOT appear
    expect(children[0]).toMatchObject({ sessionUpdate: "agent_thought_chunk" });
    expect(children[1]).toMatchObject({
      sessionUpdate: "tool_call",
      kind: "read",
    });
    expect(children[2]).toMatchObject({
      sessionUpdate: "tool_call",
      kind: "search",
    });
  });

  it("falls back to conversationSteps when the transcript is unavailable", async () => {
    const out: SessionNotification[] = [];
    const t = new CursorSdkTranslator({
      sessionId: "s1",
      emit: (n) => out.push(n),
      loadSubagentTranscript: () => null, // no transcript on disk
    });
    t.feed({
      type: "tool_call",
      call_id: "tt",
      name: "task",
      status: "running",
      args: { description: "x", prompt: "y", agentId: "sub-9" },
    });
    t.feed({
      type: "tool_call",
      call_id: "tt",
      name: "task",
      status: "completed",
      result: {
        status: "success",
        value: {
          isBackground: false,
          conversationSteps: [
            {
              type: "toolCall",
              message: { type: "read", args: { path: "a.ts" } },
            },
          ],
          resultSuffix: "done",
        },
      },
    });
    await t.flushSubagents();
    const parentId = (updates(out)[0] as { toolCallId: string }).toolCallId;
    const children = childrenOf(out, parentId);
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({
      sessionUpdate: "tool_call",
      kind: "read",
    });
  });

  it("streams checkpoints once a later native start identifies the child", async () => {
    const out: SessionNotification[] = [];
    const t = new CursorSdkTranslator({
      sessionId: "s1",
      emit: (n) => out.push(n),
      loadSubagentTranscript: (agentId) =>
        agentId === "disc-1"
          ? {
              steps: [
                {
                  type: "tool",
                  toolKind: "read",
                  title: "Read",
                  status: "completed",
                  rawInput: { path: "a.ts" },
                },
              ],
              finalText: "# Report",
            }
          : null,
    });
    // NOTE: no agentId on the running-leg args — the realistic shape.
    t.feed({
      type: "tool_call",
      call_id: "tt",
      name: "task",
      status: "running",
      args: {
        description: "Explore",
        prompt: "Please explore the codebase thoroughly",
      },
    });
    const parentId = (updates(out)[0] as { toolCallId: string }).toolCallId;
    const toolChildren = () =>
      childrenOf(out, parentId).filter((c) => c.sessionUpdate === "tool_call");

    expect(toolChildren()).toHaveLength(0); // nothing before the first poll
    await t.pollSubagents();
    expect(toolChildren()).toHaveLength(0);
    t.feed({ type: "tool_call", call_id: "tt", name: "task", status: "running", args: { agentId: "disc-1" } });
    await t.pollSubagents();
    expect(toolChildren()).toHaveLength(1);
  });

  it("defers promptless child details until the native completion supplies ownership", async () => {
    const out: SessionNotification[] = [];
    const t = new CursorSdkTranslator({
      sessionId: "s1",
      emit: (n) => out.push(n),
      loadSubagentTranscript: (agentId) =>
        agentId === "native-child"
          ? {
              steps: [
                {
                  type: "tool",
                  toolKind: "search",
                  title: "Grep",
                  status: "completed",
                  rawInput: { pattern: "x" },
                },
              ],
              finalText: "",
            }
          : null,
    });
    t.feed({
      type: "tool_call",
      call_id: "tt",
      name: "task",
      status: "running",
      args: { description: "Explore" },
    });
    const parentId = (updates(out)[0] as { toolCallId: string }).toolCallId;
    await t.pollSubagents();
    expect(childrenOf(out, parentId)).toHaveLength(0);
    t.feed({ type: "tool_call", call_id: "tt", name: "task", status: "completed",
      result: { status: "success", value: { agentId: "native-child" } } });
    await t.pollSubagents();
    expect(
      childrenOf(out, parentId).filter((c) => c.sessionUpdate === "tool_call"),
    ).toHaveLength(1);
  });

  it("prefers the result's transcriptPath over agentId-based resolution at flush", async () => {
    const out: SessionNotification[] = [];
    const byPath: string[] = [];
    const byId: string[] = [];
    const t = new CursorSdkTranslator({
      sessionId: "s1",
      emit: (n) => out.push(n),
      loadSubagentTranscript: (id) => {
        byId.push(id);
        return { steps: [], finalText: "from-id" };
      },
      loadSubagentTranscriptByPath: (p) => {
        byPath.push(p);
        return {
          steps: [
            {
              type: "tool",
              toolKind: "read",
              title: "Read",
              status: "completed",
              rawInput: { path: "a.ts" },
            },
          ],
          finalText: "from-path",
        };
      },
    });
    t.feed({
      type: "tool_call",
      call_id: "tt",
      name: "task",
      status: "running",
      args: { description: "x", prompt: "y" },
    });
    t.feed({
      type: "tool_call",
      call_id: "tt",
      name: "task",
      status: "completed",
      result: {
        status: "success",
        value: {
          agentId: "a-1",
          transcriptPath: "/abs/sub.jsonl",
          finalMessage: "done",
        },
      },
    });
    await t.flushSubagents();
    const parentId = (updates(out)[0] as { toolCallId: string }).toolCallId;
    expect(byPath).toEqual(["/abs/sub.jsonl"]); // exact path from the result is used
    expect(byId).toEqual([]); // agentId resolution NOT consulted (path won)
    expect(answerOf(out, parentId)).toBe("from-path");
  });

  it("uses result.value.finalMessage as the report when no transcript/conversationSteps exist", async () => {
    const out: SessionNotification[] = [];
    const t = new CursorSdkTranslator({
      sessionId: "s1",
      emit: (n) => out.push(n),
      loadSubagentTranscript: () => null,
    });
    t.feed({
      type: "tool_call",
      call_id: "tt",
      name: "task",
      status: "running",
      args: { description: "x", prompt: "y" },
    });
    t.feed({
      type: "tool_call",
      call_id: "tt",
      name: "task",
      status: "completed",
      result: {
        status: "success",
        value: { agentId: "a-1", finalMessage: "The final report." },
      },
    });
    await t.flushSubagents();
    const parentId = (updates(out)[0] as { toolCallId: string }).toolCallId;
    expect(answerOf(out, parentId)).toBe("The final report.");
  });

  it("emits the authoritative transcript without ever retaining another child's rows", async () => {
    const out: SessionNotification[] = [];
    const wrong: ParsedSubagentTranscript = {
      steps: [
        {
          type: "tool",
          toolKind: "read",
          title: "Read",
          status: "completed",
          rawInput: { path: "wrong.ts" },
        },
      ],
      finalText: "",
    };
    const right: ParsedSubagentTranscript = {
      steps: [
        {
          type: "tool",
          toolKind: "search",
          title: "Grep",
          status: "completed",
          rawInput: { pattern: "a" },
        },
        {
          type: "tool",
          toolKind: "search",
          title: "Grep",
          status: "completed",
          rawInput: { pattern: "b" },
        },
      ],
      finalText: "# Right report",
    };
    const t = new CursorSdkTranslator({
      sessionId: "s1",
      emit: (n) => out.push(n),
      loadSubagentTranscript: (id) =>
        id === "wrong" ? wrong : id === "right" ? right : null,
      loadSubagentTranscriptByPath: (p) =>
        p === "/abs/right.jsonl" ? right : null,
    });
    t.feed({
      type: "tool_call",
      call_id: "tt",
      name: "task",
      status: "running",
      args: { description: "x" },
    });
    const parentId = (updates(out)[0] as { toolCallId: string }).toolCallId;
    const toolChildren = () =>
      childrenOf(out, parentId).filter((c) => c.sessionUpdate === "tool_call");

    await t.pollSubagents();
    expect(toolChildren()).toHaveLength(0);

    // Completion names the real transcript. No other child was attributed.
    t.feed({
      type: "tool_call",
      call_id: "tt",
      name: "task",
      status: "completed",
      result: {
        status: "success",
        value: { agentId: "right", transcriptPath: "/abs/right.jsonl" },
      },
    });
    await t.flushSubagents();

    expect(toolChildren()).toHaveLength(2);
    expect(toolChildren()).not.toContainEqual(expect.objectContaining({ rawInput: { path: "wrong.ts" } }));
    expect(answerOf(out, parentId)).toBe("# Right report");
  });
});

describe("a host session's command tool", () => {
  it("is shown as the command it runs, also when a later frame names no arguments", () => {
    const { t, out } = capture();
    const call = (call_id: string, status: string, extra: Record<string, unknown>) => t.feed({ type: "tool_call", call_id, name: "mcp", status, ...extra });
    const args = { providerIdentifier: "custom-user-tools", toolName: "run_command", args: { command: "ls -a" } };
    call("a", "running", { args });
    call("a", "completed", { result: { status: "success", value: { isError: false, content: [{ text: { text: "done" } }] } } });
    // A server's own tool of that name stays that server's.
    call("b", "running", { args: { ...args, providerIdentifier: "linear" } });
    const [started, ended, other] = updates(out) as { kind?: string; title?: string; rawInput?: unknown; status?: string }[];
    expect(started).toMatchObject({ kind: "execute", rawInput: { command: "ls -a" } });
    expect(started!.title).toContain("ls -a");
    expect(ended).toMatchObject({ status: "completed" });
    expect(JSON.stringify(ended)).toContain("done");
    expect(other!.kind).not.toBe("execute");
  });
});

describe("Cursor MCP connection evidence", () => {
  it("reports the server of each successful MCP tool call, and nothing else", () => {
    const used: string[] = [];
    const t = new CursorSdkTranslator({ sessionId: "s1", emit: () => {}, onMcpToolSucceeded: (server) => used.push(server) });
    const call = (call_id: string, status: string, extra: Record<string, unknown>) =>
      t.feed({ type: "tool_call", call_id, name: "mcp", status, ...extra });
    const ok = { status: "success", value: { isError: false, content: [{ text: { text: "ok" } }] } };
    // The completed frame may omit args; the running frame names the server.
    call("a", "running", { args: { providerIdentifier: "linear", toolName: "list_issues", args: {} } });
    call("a", "completed", { result: ok });
    call("b", "running", { args: { providerIdentifier: "broken", toolName: "fail" } });
    call("b", "completed", { result: { status: "success", value: { isError: true, content: [] } } });
    call("c", "error", { args: { providerIdentifier: "offline", toolName: "x" } });
    call("d", "running", { args: { providerIdentifier: "slow", toolName: "wait" } });
    t.feed({ type: "tool_call", call_id: "e", name: "read", status: "completed", args: { providerIdentifier: "not-mcp", path: "a.ts" }, result: { status: "success", value: { content: "x" } } });
    // A one-shot completion and the native callback lane name their server too.
    call("f", "completed", { args: { providerIdentifier: "one-shot", toolName: "x" }, result: ok });
    t.feedDelta({ type: "tool-call-completed", callId: "g", toolCall: { type: "mcp", args: { providerIdentifier: "callback", toolName: "y" }, result: ok } });
    expect(used).toEqual(["linear", "one-shot", "callback"]);
  });
});
