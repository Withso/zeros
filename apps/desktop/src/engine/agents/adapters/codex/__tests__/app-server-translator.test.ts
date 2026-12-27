// Tests for CodexAppServerTranslator — the spine of the new
// conversational adapter. Every notification the runtime fans out
// flows through this class; a regression here shows up as missing
// chat bubbles or stuck tool cards.
//
// Tests are shape-based, not snapshot-based — they assert the
// notification kind + the load-bearing fields and ignore generated
// ids / timestamps so the suite survives reasonable refactors.

import { describe, it, expect, beforeEach, vi } from "vitest";
import { applyUpdate, type AgentMessage } from "@zeros/protocol/agent-messages";

import { classifyCodexErrorInfo, CodexAppServerTranslator } from "../app-server-translator";
import { CodexEventMapper } from "../../../../../../../cloud-worker/src/drivers/codex/event-mapper";
import type { SessionNotification } from "../../../types";

describe.each([CodexAppServerTranslator, CodexEventMapper])("%p provider notices", (Translator) => {
  it("persists quiet warning payloads across turns and logs each message once", () => {
    const logs: string[] = [];
    const updates: unknown[] = [];
    const options = { sessionId: "quiet", emit: (event: unknown) => updates.push(event), onLog: (line: string) => logs.push(line) };
    const translator = new Translator(options);
    const notices = [
      ["warning", { threadId: "thread", message: "Configured service tier `ultrafast` is not advertised as supported for model `gpt-6.1-sol`." }],
      ["configWarning", { summary: "Invalid option", details: "Using defaults." }],
      ["deprecationNotice", { summary: "Old option", details: "Use its replacement." }],
      ["guardianWarning", { threadId: "thread", message: "Guardian diagnostic" }],
    ] as const;
    for (let turn = 0; turn < 2; turn++) {
      translator.startTurn();
      for (const [method, params] of notices) translator.handle(method, params);
    }
    expect(updates).toHaveLength(8);
    expect(updates).toEqual(Array.from({ length: 8 }, () => expect.objectContaining({
      update: expect.objectContaining({ sessionUpdate: "error_notice", display: "quiet" }),
    })));
    expect(logs).toHaveLength(4);
    expect(logs[0]).toContain("ultrafast");
    expect(logs[1]).toContain("Using defaults.");
  });

  it("keeps the full-context code on its terminal notice so the turn can offer compaction", () => {
    const updates: Array<{ update: Record<string, unknown> }> = [];
    const translator = new Translator({ sessionId: "full", emit: (event: unknown) => updates.push(event as never), onLog: () => {} });
    translator.startTurn();
    translator.handle("error", { error: { message: "Codex ran out of room in the model's context window.", codexErrorInfo: "contextWindowExceeded" }, willRetry: false });
    translator.handle("error", { error: { message: "Server overloaded", codexErrorInfo: "internalServerError" }, willRetry: false });
    const notices = updates.map(event => event.update).filter(update => update.sessionUpdate === "error_notice" && update.severity === "error");
    expect(notices.map(notice => notice.code)).toEqual(["contextWindowExceeded", undefined]);
  });
});

function collect(): {
  emitted: SessionNotification[];
  unknown: Array<{ method: string; params: unknown }>;
  logs: string[];
  onLog: (line: string) => void;
  emit: (n: SessionNotification) => void;
  onUnknown: (method: string, params: unknown) => void;
} {
  const emitted: SessionNotification[] = [];
  const logs: string[] = [];
  const unknown: Array<{ method: string; params: unknown }> = [];
  return {
    emitted,
    unknown,
    logs,
    onLog: line => logs.push(line),
    emit: (n) => emitted.push(n),
    onUnknown: (method, params) => unknown.push({ method, params }),
  };
}

function build(): {
  t: CodexAppServerTranslator;
  out: ReturnType<typeof collect>;
} {
  const out = collect();
  const t = new CodexAppServerTranslator({
    sessionId: "test-session",
    emit: out.emit,
    onUnknown: out.onUnknown,
    onLog: out.onLog,
  });
  return { t, out };
}

describe("CodexAppServerTranslator", () => {
  let env: ReturnType<typeof build>;
  beforeEach(() => {
    env = build();
  });

  describe("thread lifecycle", () => {
    it("retains the terminal provider reason, excluding automatic retries and earlier turns", () => {
      env.t.handle("error", {
        willRetry: true,
        error: { message: "Retrying transport" },
      });
      expect(env.t.terminalError).toBeNull();
      env.t.handle("turn/completed", {
        turn: {
          id: "u1",
          status: "failed",
          error: {
            message:
              "Selected model is at capacity. Please try a different model.",
          },
        },
      });
      expect(env.t.terminalError).toBe(
        "Selected model is at capacity. Please try a different model.",
      );
      env.t.startTurn();
      expect(env.t.terminalError).toBeNull();
      env.t.handle("error", {
        willRetry: false,
        error: { message: "Please rephrase your request." },
      });
      expect(env.t.terminalError).toBe("Please rephrase your request.");
    });

    it("captures threadId from thread/started", () => {
      env.t.handle("thread/started", { thread: { id: "thr_abc123" } });
      expect(env.t.codexThreadId).toBe("thr_abc123");
      // Spec lifecycle events that aren't user-facing don't emit
      // anything visible to the chat.
      expect(env.out.emitted).toHaveLength(0);
    });

    it("treats turn/started as a no-op", () => {
      env.t.handle("turn/started", { threadId: "t1", turn: { id: "u1" } });
      expect(env.out.emitted).toHaveLength(0);
    });

    it("accepts aggregate diff and plan notifications without unknown-event noise", () => {
      env.t.handle("turn/diff/updated", {
        threadId: "t1",
        turnId: "u1",
        diff: "diff --git a/a.ts b/a.ts",
      });
      env.t.handle("turn/plan/updated", {
        threadId: "t1",
        turnId: "u1",
        explanation: null,
        plan: [{ step: "Fix it", status: "inProgress" }],
      });

      expect(env.out.unknown).toEqual([]);
      expect(env.out.emitted).toEqual([]);
    });

    it("turn/completed with status=completed sets stopReason=end_turn", () => {
      env.t.handle("turn/completed", {
        threadId: "t1",
        turn: { id: "u1", status: "completed" },
      });
      expect(env.t.sawTurnTerminal).toBe(true);
      expect(env.t.stopReason).toBe("end_turn");
    });

    it("turn/completed with status=interrupted sets stopReason=cancelled", () => {
      // Generated TurnStatus has no "cancelled" — a user abort is
      // "interrupted". (Was asserted with a fabricated "cancelled".)
      env.t.handle("turn/completed", {
        threadId: "t1",
        turn: { id: "u1", status: "interrupted" },
      });
      expect(env.t.sawTurnTerminal).toBe(true);
      expect(env.t.stopReason).toBe("cancelled");
    });

    it("turn/completed failed + codexErrorInfo=contextWindowExceeded → max_turn_requests", () => {
      env.t.handle("turn/completed", {
        threadId: "t1",
        turn: {
          id: "u1",
          status: "failed",
          error: { codexErrorInfo: "contextWindowExceeded" },
        },
      });
      expect(env.t.stopReason).toBe("max_turn_requests");
    });

    it("turn/completed failed + codexErrorInfo=unauthorized flags an auth failure", () => {
      env.t.handle("turn/completed", {
        threadId: "t1",
        turn: {
          id: "u1",
          status: "failed",
          error: { codexErrorInfo: "unauthorized" },
        },
      });
      // Generated TurnError carries the identity in codexErrorInfo, not a
      // non-existent `.code`; auth/quota is surfaced via authQuotaFailure.
      expect(env.t.authQuotaFailure).toContain("unauthorized");
    });

    it("startTurn() resets terminal + tool-call state without clearing threadId", () => {
      env.t.handle("thread/started", { thread: { id: "thr1" } });
      env.t.handle("turn/completed", {
        threadId: "t1",
        turn: { id: "u1", status: "completed" },
      });
      expect(env.t.sawTurnTerminal).toBe(true);
      env.t.startTurn();
      expect(env.t.sawTurnTerminal).toBe(false);
      expect(env.t.stopReason).toBe("end_turn");
      expect(env.t.codexThreadId).toBe("thr1");
    });
  });

  describe("agent message streaming", () => {
    it("preserves commentary and final-answer phases across delta notifications", () => {
      env.t.handle("item/started", {
        item: {
          type: "agentMessage",
          id: "commentary-1",
          text: "",
          phase: "commentary",
        },
      });
      env.t.handle("item/agentMessage/delta", {
        itemId: "commentary-1",
        delta: "I will inspect it.",
      });
      env.t.handle("item/started", {
        item: {
          type: "agentMessage",
          id: "final-1",
          text: "",
          phase: "final_answer",
        },
      });
      env.t.handle("item/agentMessage/delta", {
        itemId: "final-1",
        delta: "The inspection is complete.",
      });

      const chunks = env.out.emitted
        .filter((n) => n.update.sessionUpdate === "agent_message_chunk")
        .map((n) => n.update as { phase?: string });
      expect(chunks.map((chunk) => chunk.phase)).toEqual([
        "commentary",
        "final_answer",
      ]);
    });

    it("publishes a late phase declared only by item/completed", () => {
      env.t.handle("item/started", {
        item: { type: "agentMessage", id: "late-phase", text: "" },
      });
      env.t.handle("item/agentMessage/delta", {
        itemId: "late-phase",
        delta: "I am still checking.",
      });
      env.t.handle("item/completed", {
        item: {
          type: "agentMessage",
          id: "late-phase",
          text: "I am still checking.",
          phase: "commentary",
        },
      });

      const chunks = env.out.emitted
        .filter((n) => n.update.sessionUpdate === "agent_message_chunk")
        .map((n) => n.update as { content: { text: string }; phase?: string });
      expect(chunks).toHaveLength(2);
      expect(chunks[0]).toMatchObject({
        content: { text: "I am still checking." },
      });
      expect(chunks[0]?.phase).toBeUndefined();
      expect(chunks[1]).toMatchObject({
        content: { text: "" },
        phase: "commentary",
      });
    });

    it("agentMessage delta emits chunks with accumulated text", () => {
      env.t.handle("item/started", {
        item: { type: "agentMessage", id: "msg-1", text: "" },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });
      env.t.handle("item/agentMessage/delta", {
        threadId: "t1",
        turnId: "u1",
        itemId: "msg-1",
        delta: "Hello",
      });
      env.t.handle("item/agentMessage/delta", {
        threadId: "t1",
        turnId: "u1",
        itemId: "msg-1",
        delta: " world",
      });

      const chunks = env.out.emitted.filter(
        (n) => n.update.sessionUpdate === "agent_message_chunk",
      );
      expect(chunks).toHaveLength(2);
      const c0 = chunks[0].update as { content: { text: string } };
      const c1 = chunks[1].update as { content: { text: string } };
      expect(c0.content.text).toBe("Hello");
      expect(c1.content.text).toBe(" world");
    });

    it("reasoning textDelta emits agent_thought_chunk (not agent_message_chunk)", () => {
      env.t.handle("item/started", {
        item: { type: "reasoning", id: "rsn-1" },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });
      env.t.handle("item/reasoning/textDelta", {
        threadId: "t1",
        turnId: "u1",
        itemId: "rsn-1",
        delta: "Thinking…",
      });
      const thoughts = env.out.emitted.filter(
        (n) => n.update.sessionUpdate === "agent_thought_chunk",
      );
      expect(thoughts).toHaveLength(1);
      // No agent_message_chunk should have been emitted from a
      // reasoning item.
      const messages = env.out.emitted.filter(
        (n) => n.update.sessionUpdate === "agent_message_chunk",
      );
      expect(messages).toHaveLength(0);
    });

    it("item/completed with full text emits only the new suffix (dedup by length)", () => {
      env.t.handle("item/started", {
        item: { type: "agentMessage", id: "msg-2", text: "First" },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });
      // The "First" came in started. Now completed sends the full
      // accumulated text — should NOT re-emit "First".
      env.t.handle("item/completed", {
        item: { type: "agentMessage", id: "msg-2", text: "First and second" },
        threadId: "t1",
        turnId: "u1",
        completedAtMs: 100,
      });
      const chunks = env.out.emitted.filter(
        (n) => n.update.sessionUpdate === "agent_message_chunk",
      );
      expect(chunks).toHaveLength(2);
      const c0 = chunks[0].update as { content: { text: string } };
      const c1 = chunks[1].update as { content: { text: string } };
      expect(c0.content.text).toBe("First");
      expect(c1.content.text).toBe(" and second");
    });

    it("renders the review's final agent message once and hides native mode bookkeeping", () => {
      env.t.handle("item/started", {
        item: {
          type: "enteredReviewMode",
          id: "review-entered",
          review: "Review the working tree",
        },
        threadId: "t1",
        turnId: "u1",
      });
      env.t.handle("item/completed", {
        item: {
          type: "exitedReviewMode",
          id: "review-exited",
          review: "Found one blocking race in src/store.ts.",
        },
        threadId: "t1",
        turnId: "u1",
      });
      env.t.handle("item/completed", {
        item: {
          type: "agentMessage",
          id: "review-final-message",
          text: "Found one blocking race in src/store.ts.",
        },
        threadId: "t1",
        turnId: "u1",
      });

      const chunks = env.out.emitted.filter(
        (n) => n.update.sessionUpdate === "agent_message_chunk",
      );
      expect(chunks).toHaveLength(1);
      expect(chunks[0].update).toMatchObject({
        content: {
          type: "text",
          text: "Found one blocking race in src/store.ts.",
        },
      });
      expect(
        env.out.emitted.some((n) => n.update.sessionUpdate === "tool_call"),
      ).toBe(false);
    });
  });

  describe("tool-call lifecycle", () => {
    it("preserves dynamic-tool output as canonical Zeros content", () => {
      env.t.handle("item/started", {
        item: {
          type: "dynamicToolCall",
          id: "dynamic-1",
          namespace: "workspace",
          tool: "inspect",
          arguments: { path: "README.md" },
          status: "inProgress",
          contentItems: null,
          success: null,
        },
        threadId: "t1",
        turnId: "u1",
      });
      env.t.handle("item/completed", {
        item: {
          type: "dynamicToolCall",
          id: "dynamic-1",
          namespace: "workspace",
          tool: "inspect",
          arguments: { path: "README.md" },
          status: "completed",
          success: true,
          contentItems: [
            { type: "inputText", text: "inspection complete" },
            {
              type: "inputImage",
              imageUrl: "data:image/png;base64,aGVsbG8=",
            },
            {
              type: "inputAudio",
              audioUrl: "data:audio/wav;base64,d2F2",
            },
            {
              type: "inputImage",
              imageUrl: "https://example.com/result.png",
            },
          ],
        },
        threadId: "t1",
        turnId: "u1",
      });

      const call = env.out.emitted.find(
        (notification) => notification.update.sessionUpdate === "tool_call",
      );
      expect(call?.update).toMatchObject({
        title: "workspace/inspect",
        rawInput: {
          namespace: "workspace",
          tool: "inspect",
          arguments: { path: "README.md" },
        },
      });
      const update = env.out.emitted.find(
        (notification) =>
          notification.update.sessionUpdate === "tool_call_update",
      );
      expect(update?.update).toMatchObject({
        status: "completed",
        content: [
          {
            type: "content",
            content: { type: "text", text: "inspection complete" },
          },
          {
            type: "content",
            content: { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
          },
          {
            type: "content",
            content: { type: "audio", mimeType: "audio/wav", data: "d2F2" },
          },
          {
            type: "content",
            content: {
              type: "resource_link",
              uri: "https://example.com/result.png",
              name: "Dynamic tool image",
            },
          },
        ],
      });
    });

    it("keeps an explicit transcript note for unrenderable dynamic-tool media", () => {
      env.t.handle("item/started", {
        item: {
          type: "dynamicToolCall",
          id: "dynamic-unrenderable",
          namespace: "workspace",
          tool: "inspect",
          arguments: {},
          status: "inProgress",
          contentItems: null,
          success: null,
        },
        threadId: "t1",
        turnId: "u1",
      });
      env.t.handle("item/completed", {
        item: {
          type: "dynamicToolCall",
          id: "dynamic-unrenderable",
          namespace: "workspace",
          tool: "inspect",
          arguments: {},
          status: "completed",
          success: true,
          contentItems: [
            {
              type: "inputImage",
              imageUrl: "data:image/svg+xml,%3Csvg%3E%3C/svg%3E",
            },
            {
              type: "inputAudio",
              audioUrl: "data:image/png;base64,aGVsbG8=",
            },
          ],
        },
        threadId: "t1",
        turnId: "u1",
      });

      const update = env.out.emitted.find(
        (notification) =>
          notification.update.sessionUpdate === "tool_call_update",
      );
      expect(update?.update).toMatchObject({
        status: "completed",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Dynamic tool image output could not be rendered.",
            },
          },
          {
            type: "content",
            content: {
              type: "text",
              text: "Dynamic tool audio output could not be rendered.",
            },
          },
        ],
      });
      const renderedContent = (update?.update as { content?: unknown }).content;
      expect(JSON.stringify(renderedContent)).not.toContain("%3Csvg%3E");
    });

    it("commandExecution: started → tool_call(execute, in_progress), completed exit 0 → completed", () => {
      env.t.handle("item/started", {
        item: {
          type: "commandExecution",
          id: "cmd-1",
          command: "ls -la",
          cwd: "/tmp",
        },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });
      env.t.handle("item/completed", {
        item: {
          type: "commandExecution",
          id: "cmd-1",
          command: "ls -la",
          cwd: "/tmp",
          exitCode: 0,
          aggregatedOutput: "file1\nfile2\n",
        },
        threadId: "t1",
        turnId: "u1",
        completedAtMs: 100,
      });

      const calls = env.out.emitted.filter(
        (n) => n.update.sessionUpdate === "tool_call",
      );
      const updates = env.out.emitted.filter(
        (n) => n.update.sessionUpdate === "tool_call_update",
      );
      expect(calls).toHaveLength(1);
      expect(updates).toHaveLength(1);
      const call = calls[0].update as {
        kind: string;
        status: string;
        title: string;
      };
      expect(call.kind).toBe("execute");
      expect(call.status).toBe("in_progress");
      expect(call.title).toMatch(/ls -la/);
      const update = updates[0].update as { status: string };
      expect(update.status).toBe("completed");
    });

    it("does not replace a richer completed command with its capped persisted replay", () => {
      const output = "Captured command output.\n".repeat(4000);
      const item = { type: "commandExecution", id: "large-output", command: "pnpm test", status: "completed", exitCode: 0, aggregatedOutput: output };
      env.t.handle("item/completed", { item });
      const completed = env.out.emitted.filter((event) => event.update.sessionUpdate === "tool_call_update");
      expect(completed.at(-1)?.update).toMatchObject({ status: "completed", rawOutput: { output, exitCode: 0 } });
      const count = env.out.emitted.length;
      env.t.handle("item/completed", { item: { ...item, aggregatedOutput: output.slice(0, 64 * 1024) } });
      env.t.handle("turn/completed", { turn: { id: "turn", status: "completed", items: [{ ...item, aggregatedOutput: output.slice(0, 64 * 1024) }] } });
      expect(env.out.emitted).toHaveLength(count);
      // A fresh history-only observation still exposes the capped output.
      const restored = build();
      restored.t.handle("item/completed", { item: { ...item, aggregatedOutput: output.slice(0, 64 * 1024) } });
      expect(restored.out.emitted.at(-1)?.update).toMatchObject({ status: "completed", rawOutput: { output: output.slice(0, 64 * 1024), exitCode: 0 } });
    });

    it("appends command output deltas instead of replacing the visible log", () => {
      env.t.handle("item/started", {
        item: { type: "commandExecution", id: "cmd-stream", command: "build" },
        threadId: "t1",
        turnId: "u1",
      });
      env.t.handle("item/commandExecution/outputDelta", {
        threadId: "t1",
        turnId: "u1",
        itemId: "cmd-stream",
        delta: "first line\n",
      });
      env.t.handle("item/commandExecution/outputDelta", {
        threadId: "t1",
        turnId: "u1",
        itemId: "cmd-stream",
        delta: "second line\n",
      });

      const updates = env.out.emitted
        .filter((n) => n.update.sessionUpdate === "tool_call_update")
        .map((n) => (n.update as { rawOutput?: unknown }).rawOutput);
      expect(updates).toEqual(["first line\n", "first line\nsecond line\n"]);
    });

    it("replaces rather than re-glues an output snapshot", () => {
      env.t.handle("item/started", {
        item: { type: "commandExecution", id: "cmd-snap", command: "build" },
        threadId: "t1",
        turnId: "u1",
      });
      // `output` names the whole log so far, not an increment. Appending it
      // would render "first\n" then "first\nfirst\nsecond\n".
      env.t.handle("item/commandExecution/outputDelta", {
        itemId: "cmd-snap",
        output: "first\n",
      });
      env.t.handle("item/commandExecution/outputDelta", {
        itemId: "cmd-snap",
        output: "first\nsecond\n",
      });
      // An unchanged snapshot must not churn the timeline.
      env.t.handle("item/commandExecution/outputDelta", {
        itemId: "cmd-snap",
        output: "first\nsecond\n",
      });
      // A later true delta resumes appending onto the snapshot.
      env.t.handle("item/commandExecution/outputDelta", {
        itemId: "cmd-snap",
        delta: "third\n",
      });

      const updates = env.out.emitted
        .filter((n) => n.update.sessionUpdate === "tool_call_update")
        .map((n) => (n.update as { rawOutput?: unknown }).rawOutput);
      expect(updates).toEqual([
        "first\n",
        "first\nsecond\n",
        "first\nsecond\nthird\n",
      ]);
    });

    it("bounds live output and never echoes terminal stdin into the log", () => {
      env.t.handle("item/started", {
        item: { type: "commandExecution", id: "cmd-bounded", command: "build" },
        threadId: "t1",
        turnId: "u1",
      });
      env.t.handle("item/commandExecution/outputDelta", {
        itemId: "cmd-bounded",
        delta: "x".repeat(25_000),
      });
      env.t.handle("item/commandExecution/outputDelta", {
        itemId: "cmd-bounded",
        delta: "must-not-trigger-an-identical-update",
      });
      env.t.handle("item/commandExecution/terminalInteraction", {
        itemId: "cmd-bounded",
        stdin: "secret typed into the process",
      });

      const updates = env.out.emitted.filter(
        (n) => n.update.sessionUpdate === "tool_call_update",
      );
      expect(updates).toHaveLength(1);
      const output = (updates[0].update as { rawOutput?: string }).rawOutput;
      expect(output).toHaveLength(20_001);
      expect(output).not.toContain("secret typed into the process");
    });

    it("commandExecution exit != 0 → failed", () => {
      env.t.handle("item/started", {
        item: { type: "commandExecution", id: "cmd-2", command: "false" },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });
      env.t.handle("item/completed", {
        item: {
          type: "commandExecution",
          id: "cmd-2",
          command: "false",
          exitCode: 1,
        },
        threadId: "t1",
        turnId: "u1",
        completedAtMs: 100,
      });
      const update = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call_update",
      );
      expect(update).toBeTruthy();
      expect((update!.update as { status: string }).status).toBe("failed");
    });

    it("commandExecution with a single read action → tool_call(read) + N-line content", () => {
      // Codex attaches `commandActions` (its own command parse) to every shell
      // item. A lone `sed`/`cat` should render as a Read card, not Bash —
      // parity with the Claude adapter's cards.
      env.t.handle("item/started", {
        item: {
          type: "commandExecution",
          id: "cmd-read",
          command: "sed -n '1,3p' README.md",
          commandActions: [
            {
              type: "read",
              command: "sed -n '1,3p' README.md",
              name: "README.md",
              path: "/repo/README.md",
            },
          ],
        },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });
      const call = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call",
      );
      const u = call!.update as {
        kind: string;
        title: string;
        rawInput: { file_path?: string };
      };
      expect(u.kind).toBe("read");
      expect(u.title).toMatch(/README\.md/);
      expect(u.rawInput.file_path).toBe("/repo/README.md");

      // Completion surfaces the output as a content block (drives the renderer's
      // "N lines" count) rather than only the {exitCode, output} rawOutput.
      env.t.handle("item/completed", {
        item: {
          type: "commandExecution",
          id: "cmd-read",
          command: "sed -n '1,3p' README.md",
          exitCode: 0,
          aggregatedOutput: "line1\nline2\nline3",
        },
        threadId: "t1",
        turnId: "u1",
        completedAtMs: 100,
      });
      const upd = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call_update",
      );
      const content = (
        upd!.update as { content?: Array<{ content: { text: string } }> }
      ).content;
      expect(content?.[0]?.content.text).toBe("line1\nline2\nline3");
    });

    it("commandExecution with a search action → tool_call(search)", () => {
      env.t.handle("item/started", {
        item: {
          type: "commandExecution",
          id: "cmd-grep",
          command: "rg foo src",
          commandActions: [
            {
              type: "search",
              command: "rg foo src",
              query: "foo",
              path: "src",
            },
          ],
        },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });
      const call = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call",
      );
      const u = call!.update as { kind: string; rawInput: { query?: string } };
      expect(u.kind).toBe("search");
      expect(u.rawInput.query).toBe("foo");
    });

    it("commandExecution with a listFiles action → tool_call(list)", () => {
      env.t.handle("item/started", {
        item: {
          type: "commandExecution",
          id: "cmd-ls",
          command: "ls frontend",
          commandActions: [
            { type: "listFiles", command: "ls frontend", path: "frontend" },
          ],
        },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });
      const call = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call",
      );
      const u = call!.update as { kind: string; rawInput: { path?: string } };
      expect(u.kind).toBe("list");
      expect(u.rawInput.path).toBe("frontend");
    });

    it("compound command with an unknown fragment stays a Bash (execute) card", () => {
      // `pwd && rg --files`: pwd parses as unknown → no clean single action, so
      // it must remain a generic Bash row.
      env.t.handle("item/started", {
        item: {
          type: "commandExecution",
          id: "cmd-mixed",
          command: "pwd && rg --files",
          commandActions: [
            { type: "unknown", command: "pwd" },
            { type: "search", command: "rg --files", query: null, path: null },
          ],
        },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });
      const call = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call",
      );
      expect((call!.update as { kind: string }).kind).toBe("execute");
    });

    it("commandExecution with no commandActions falls back to a Bash (execute) card", () => {
      // Backward-compat: older codex builds (or non-parsed commands) omit
      // commandActions entirely.
      env.t.handle("item/started", {
        item: {
          type: "commandExecution",
          id: "cmd-plain",
          command: "make build",
        },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });
      const call = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call",
      );
      const u = call!.update as { kind: string; title: string };
      expect(u.kind).toBe("execute");
      expect(u.title).toMatch(/make build/);
    });

    it("imageView emits a Read image tool with the image path", () => {
      env.t.handle("item/started", {
        item: {
          type: "imageView",
          id: "image-view-1",
          path: "/tmp/footer-diff-hover.png",
        },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });

      const call = env.out.emitted.find(
        (notification) => notification.update.sessionUpdate === "tool_call",
      );
      expect(call?.update).toMatchObject({
        title: "Read image",
        kind: "read",
        rawInput: { path: "/tmp/footer-diff-hover.png" },
      });
    });

    it("fileChange describes every path in a batched edit without merging it as one file", () => {
      env.t.handle("item/started", {
        item: {
          type: "fileChange",
          id: "fc-1",
          changes: [{ path: "src/app.ts" }, { path: "src/lib.ts" }],
        },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });
      const call = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call",
      );
      expect(call).toBeTruthy();
      const u = call!.update as {
        kind: string;
        mergeKey?: string;
        title: string;
      };
      expect(u.kind).toBe("edit");
      expect(u.mergeKey).toBeUndefined();
      expect(u.title).toBe("Editing 2 files");
    });

    it("keeps the path and merge key for a single-file edit", () => {
      env.t.handle("item/started", {
        item: {
          type: "fileChange",
          id: "fc-single",
          changes: [{ path: "src/app.ts" }],
        },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });
      const call = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call",
      );
      expect(call?.update).toMatchObject({
        kind: "edit",
        mergeKey: "edit:src/app.ts",
        title: "Editing src/app.ts",
      });
    });

    it("mcpToolCall with error completes as failed", () => {
      env.t.handle("item/started", {
        item: {
          type: "mcpToolCall",
          id: "mcp-1",
          server: "zeros",
          tool: "get_variant",
          arguments: { id: "v1" },
        },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });
      env.t.handle("item/completed", {
        item: {
          type: "mcpToolCall",
          id: "mcp-1",
          server: "zeros",
          tool: "get_variant",
          arguments: { id: "v1" },
          error: { code: "not_found", message: "no variant" },
        },
        threadId: "t1",
        turnId: "u1",
        completedAtMs: 100,
      });
      const update = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call_update",
      );
      expect((update!.update as { status: string }).status).toBe("failed");
    });

    it("respects native MCP failed status even when no error object is present", () => {
      env.t.handle("item/started", {
        item: {
          type: "mcpToolCall",
          id: "mcp-status-failed",
          server: "node_repl",
          tool: "js",
          arguments: { title: "Browse", code: "await work();" },
        },
        threadId: "t1",
        turnId: "u1",
      });
      env.t.handle("item/completed", {
        item: {
          type: "mcpToolCall",
          id: "mcp-status-failed",
          server: "node_repl",
          tool: "js",
          status: "failed",
          arguments: { title: "Browse", code: "await work();" },
          error: null,
          result: null,
        },
        threadId: "t1",
        turnId: "u1",
      });

      const update = env.out.emitted.find(
        (notification) =>
          notification.update.sessionUpdate === "tool_call_update",
      );
      expect(update?.update).toMatchObject({ status: "failed" });
    });

    it("marks the official node_repl timeout result as failed", () => {
      env.t.handle("item/started", {
        item: {
          type: "mcpToolCall",
          id: "browser-timeout",
          server: "node_repl",
          tool: "js",
          arguments: { title: "Follow public links", code: "await walk();" },
        },
        threadId: "t1",
        turnId: "u1",
      });
      env.t.handle("item/completed", {
        item: {
          type: "mcpToolCall",
          id: "browser-timeout",
          server: "node_repl",
          tool: "js",
          status: "completed",
          arguments: { title: "Follow public links", code: "await walk();" },
          error: null,
          result: {
            content: [
              {
                type: "text",
                text: "js execution timed out; kernel reset, rerun your request",
              },
            ],
            structuredContent: null,
            _meta: { "codex/browserUse": true },
          },
        },
        threadId: "t1",
        turnId: "u1",
      });

      const update = env.out.emitted.find(
        (notification) =>
          notification.update.sessionUpdate === "tool_call_update",
      );
      expect(update?.update).toMatchObject({ status: "failed" });
    });

    it.each(["node_repl", "cua_repl"])("uses the official %s title for native tool calls", (server) => {
      env.t.handle("item/started", {
        item: {
          type: "mcpToolCall",
          id: "browser-1",
          server,
          tool: "js",
          arguments: {
            title: "Browse nammatn.in",
            code: "await iab.tabs.new();",
            timeout_ms: 30_000,
          },
        },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });

      const call = env.out.emitted.find(
        (notification) => notification.update.sessionUpdate === "tool_call",
      );
      expect(call?.update).toMatchObject({
        title: "Browse nammatn.in",
        kind: "mcp",
        rawInput: {
          server,
          tool: "js",
        },
      });
    });

    it("preserves official Browser metadata when it is nested in the MCP raw result", () => {
      env.t.handle("item/started", {
        item: {
          type: "mcpToolCall",
          id: "browser-meta",
          server: "node_repl",
          tool: "js",
          arguments: { title: "Inspect example", code: "await tab.url();" },
        },
        threadId: "t1",
        turnId: "u1",
      });
      env.t.handle("item/completed", {
        item: {
          type: "mcpToolCall",
          id: "browser-meta",
          server: "node_repl",
          tool: "js",
          status: "completed",
          result: {
            content: [{ type: "text", text: "done" }],
            raw: {
              content: [{ type: "text", text: "done" }],
              _meta: {
                browser_use: { url: "https://example.com/dashboard" },
                "codex/browserUse": true,
              },
            },
          },
        },
        threadId: "t1",
        turnId: "u1",
      });

      const update = env.out.emitted.find(
        (notification) =>
          notification.update.sessionUpdate === "tool_call_update",
      );
      expect(update?.update).toMatchObject({
        rawOutput: {
          raw: {
            _meta: {
              browser_use: { url: "https://example.com/dashboard" },
              "codex/browserUse": true,
            },
          },
        },
      });
    });

    it("retains native connector identity for app artwork and human titles", () => {
      env.t.handle("item/started", { item: {
        type: "mcpToolCall", id: "native-app", server: "codex_apps", tool: "workos.query",
        arguments: {}, pluginId: "workos@remote",
        appContext: { connectorId: "workos", appName: "WorkOS", actionName: "Query", linkId: "private-link", resourceUri: "private-resource" },
      }, threadId: "t1", turnId: "u1" });
      const update = env.out.emitted.find((n) => n.update.sessionUpdate === "tool_call")?.update;
      expect(update).toMatchObject({ rawInput: { pluginId: "workos@remote", appContext: { connectorId: "workos", appName: "WorkOS", actionName: "Query" } } });
      expect(JSON.stringify(update)).not.toContain("private-link");
      expect(JSON.stringify(update)).not.toContain("private-resource");
    });

    it("renders native computer screenshots and text while retaining the target metadata", () => {
      const item = { type: "mcpToolCall", id: "computer-state", server: "cua_repl", tool: "js", arguments: { title: "Inspect Calculator", code: "await calculator.getAXStateAndScreenshot()" }, status: "completed", result: { content: [{ type: "text", text: "Calculator window" }, { type: "image", mimeType: "image/png", data: "cGl4ZWw=" }], _meta: { "codex/toolSurface": { kind: "computerUse", app: { kind: "appId", appId: "com.apple.Calculator" } } } } };
      env.t.handle("item/started", { item, threadId: "t1", turnId: "u1" });
      env.t.handle("item/completed", { item, threadId: "t1", turnId: "u1" });
      const update = env.out.emitted.find((n) => n.update.sessionUpdate === "tool_call_update")?.update;
      expect(update).toMatchObject({ content: [{ type: "content", content: { type: "text", text: "Calculator window" } }, { type: "content", content: { type: "image", mimeType: "image/png", data: "cGl4ZWw=" } }], rawOutput: { _meta: item.result._meta } });
    });

    it("logs an unknown item type without a tool row", () => {
      env.t.handle("item/started", {
        item: { type: "futureToolKind", id: "x-1" },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });
      const call = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call",
      );
      expect(call).toBeUndefined();
      expect(env.out.logs).toEqual([expect.stringContaining("futureToolKind")]);
    });

    it("request_user_input emits a question tool row even without item/started", () => {
      const params = {
        threadId: "t1",
        turnId: "u1",
        itemId: "ask-1",
        questions: [
          {
            id: "q0",
            header: "Choose",
            question: "Which button fix?",
            isOther: false,
            isSecret: false,
            options: [{ label: "Behavior", description: "API and state" }],
          },
        ],
      };

      const toolCallId = env.t.emitUserInputToolCall(params);

      expect(toolCallId).toBeTruthy();
      expect(env.t.toolCallIdFor("ask-1")).toBe(toolCallId);
      const call = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call",
      );
      expect(call).toBeTruthy();
      const update = call!.update as {
        kind: string;
        nativeToolCallId?: string;
        rawInput?: unknown;
      };
      expect(update.kind).toBe("question");
      expect(update.nativeToolCallId).toBe("ask-1");
      expect(update.rawInput).toEqual(params);
    });

    it("request_user_input row is updated, not duplicated, if item/started arrives later", () => {
      env.t.emitUserInputToolCall({
        threadId: "t1",
        turnId: "u1",
        itemId: "ask-1",
        questions: [{ id: "q0", question: "Pick one" }],
      });

      env.t.handle("item/started", {
        item: {
          type: "dynamicToolCall",
          id: "ask-1",
          toolName: "request_user_input",
          arguments: { questions: [{ question: "Pick one" }] },
        },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });

      const calls = env.out.emitted.filter(
        (n) => n.update.sessionUpdate === "tool_call",
      );
      const updates = env.out.emitted.filter(
        (n) => n.update.sessionUpdate === "tool_call_update",
      );
      expect(calls).toHaveLength(1);
      expect(updates).toHaveLength(1);
      expect((updates[0].update as { toolCallId?: string }).toolCallId).toBe(
        (calls[0].update as { toolCallId?: string }).toolCallId,
      );
    });
  });

  describe("collab agent tool calls (codex multi-agent)", () => {
    it("spawnAgent emits kind=subagent with the prompt in rawInput", () => {
      env.t.handle("item/started", {
        item: {
          type: "collabAgentToolCall",
          id: "collab-1",
          tool: "spawnAgent",
          status: "inProgress",
          senderThreadId: "parent-thread",
          receiverThreadIds: [],
          prompt: "Survey the repository structure and report back.",
          model: null,
          reasoningEffort: null,
          agentsStates: {},
        },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });
      const call = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call",
      );
      expect(call).toBeTruthy();
      const update = call!.update as {
        kind: string;
        title: string;
        rawInput?: { prompt?: string };
      };
      expect(update.kind).toBe("subagent");
      // Title stays in the subagent-matcher vocabulary so the SubagentCard
      // recognizes the row and headers it with the prompt excerpt.
      expect(update.title).toBe("spawnAgent");
      expect(update.rawInput?.prompt).toBe(
        "Survey the repository structure and report back.",
      );
    });

    it("wait emits a human row title, and completion carries agentsStates", () => {
      env.t.handle("item/started", {
        item: {
          type: "collabAgentToolCall",
          id: "collab-2",
          tool: "wait",
          status: "inProgress",
          senderThreadId: "parent-thread",
          receiverThreadIds: ["019f2e0c-f63c-7183-ae41-41ab54638eaa"],
          prompt: null,
          agentsStates: {},
        },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });
      const call = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call",
      );
      expect((call!.update as { kind: string }).kind).toBe("other");
      expect((call!.update as { title: string }).title).toBe(
        "Waiting for agent 019f2e0c",
      );

      env.t.handle("item/completed", {
        item: {
          type: "collabAgentToolCall",
          id: "collab-2",
          tool: "wait",
          status: "completed",
          senderThreadId: "parent-thread",
          receiverThreadIds: ["019f2e0c-f63c-7183-ae41-41ab54638eaa"],
          prompt: null,
          agentsStates: {
            "019f2e0c-f63c-7183-ae41-41ab54638eaa": {
              status: "completed",
              message: "Repo map: …",
            },
          },
        },
        threadId: "t1",
        turnId: "u1",
      });
      const done = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call_update",
      );
      const doneUpdate = done!.update as {
        status: string;
        rawOutput?: unknown;
      };
      expect(doneUpdate.status).toBe("completed");
      expect(doneUpdate.rawOutput).toMatchObject({
        "019f2e0c-f63c-7183-ae41-41ab54638eaa": { status: "completed" },
      });
    });

    it("a failed collab call completes as failed", () => {
      env.t.handle("item/started", {
        item: {
          type: "collabAgentToolCall",
          id: "collab-3",
          tool: "closeAgent",
          status: "inProgress",
        },
        threadId: "t1",
        turnId: "u1",
        startedAtMs: 0,
      });
      env.t.handle("item/completed", {
        item: {
          type: "collabAgentToolCall",
          id: "collab-3",
          tool: "closeAgent",
          status: "failed",
        },
        threadId: "t1",
        turnId: "u1",
      });
      const done = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call_update",
      );
      expect((done!.update as { status: string }).status).toBe("failed");
    });

    it("labels the added coordination tools and does not mark an interruption completed", () => {
      const cases = [
        ["sendMessage", "Messaging agent 019f2e0c"],
        ["followupTask", "Following up with agent 019f2e0c"],
        ["interruptAgent", "Interrupting agent 019f2e0c"],
        ["listAgents", "Listing agents"],
      ] as const;

      for (const [index, [tool, title]] of cases.entries()) {
        const id = `collab-new-${index}`;
        env.t.handle("item/started", {
          item: {
            type: "collabAgentToolCall",
            id,
            tool,
            status: "inProgress",
            receiverThreadIds:
              tool === "listAgents"
                ? []
                : ["019f2e0c-f63c-7183-ae41-41ab54638eaa"],
          },
        });
        const started = env.out.emitted.at(-1)!.update as {
          title: string;
        };
        expect(started.title).toBe(title);

        env.t.handle("item/completed", {
          item: {
            type: "collabAgentToolCall",
            id,
            tool,
            status: tool === "interruptAgent" ? "interrupted" : "completed",
          },
        });
        const completed = env.out.emitted.at(-1)!.update as {
          status: string;
        };
        expect(completed.status).toBe(
          tool === "interruptAgent" ? "failed" : "completed",
        );
      }
    });

    it("thread/status/changed is a known no-op (no unknown-notification log)", () => {
      env.t.handle("thread/status/changed", {
        threadId: "t1",
        status: "running",
      });
      expect(env.out.unknown).toHaveLength(0);
      expect(env.out.emitted).toHaveLength(0);
    });
  });

  describe("error + advisory notices", () => {
    it("shows an actionable model refusal and retains raw evidence separately", () => {
      const message = "unexpected status 403 Forbidden: Project `proj_fixture` does not have access to model `gpt-6.1-sol`, url: https://proxy.example.test/v2/cloud/proxy/openai/responses, cf-ray: fixture-ray, request id: fixture-request";
      env.t.handle("error", { error: { message, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 403 } } }, willRetry: false });
      expect(env.t.terminalFailure).toMatchObject({ category: "model-unavailable", message });
      const notices = env.out.emitted.filter(event => event.update.sessionUpdate === "error_notice");
      expect(notices).toHaveLength(1);
      expect(notices[0].update).toMatchObject({ message: "Your OpenAI key can't use GPT-6.1 Sol. Pick another model.",
        rawMessage: message });
    });

    it.each([
      ["futureProviderError", "futureProviderError"],
      [{ futureTransportError: { httpStatusCode: 529 } }, "futureTransportError (HTTP 529)"],
    ])("retains an unknown CodexErrorInfo variant without changing the stop reason (%j)", (codexErrorInfo, label) => {
      env.t.handle("turn/completed", { threadId: "t1", turn: { status: "failed", error: { codexErrorInfo } } });
      expect(env.t.stopReason).toBe("end_turn");
      expect(env.t.sawTurnTerminal).toBe(true);
      expect(classifyCodexErrorInfo(codexErrorInfo)).toEqual({ stopReason: "end_turn", label });
    });
    // 2026-07-04: errors/advisories emit `error_notice` rows (one compact
    // timeline row per event), NOT agent_message_chunk prose — a retry burst
    // used to render as one run-on "⚠ Codex error: …⚠ Codex error: …" blob.
    it("error notification marks terminal + emits an error_notice row", () => {
      env.t.handle("error", {
        threadId: "t1",
        turnId: "u1",
        willRetry: false,
        error: {
          code: "invalid_request_error",
          message: JSON.stringify({
            error: { message: "model X is unavailable" },
          }),
        },
      });
      expect(env.t.sawTurnTerminal).toBe(true);
      const notice = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "error_notice",
      );
      expect(notice).toBeTruthy();
      const upd = notice!.update as {
        severity: string;
        message: string;
        noticeId: string;
      };
      expect(upd.severity).toBe("error");
      expect(upd.message).toBe("Your Codex connection can't use the selected model. Pick another model.");
      // The diagnostic still unwraps the JSON-in-JSON provider envelope.
      expect(env.t.terminalFailure?.message).toContain("model X is unavailable");
      expect(upd.noticeId).toBeTruthy();
    });

    it("classifies structured provider overload separately from auth", () => {
      env.t.handle("error", {
        threadId: "t1",
        turnId: "u1",
        willRetry: false,
        error: {
          codexErrorInfo: "serverOverloaded",
          message: "Server overloaded",
        },
      });
      expect(env.t.terminalFailure).toMatchObject({ category: "transport-closed", code: "serverOverloaded" });
      expect(env.t.rateLimitFailure).toBeNull();
      expect(env.t.authQuotaFailure).toBeNull();
    });

    it("classifies the new rateLimitExceeded code as provider throttling", () => {
      env.t.handle("error", {
        threadId: "t1",
        turnId: "u1",
        willRetry: false,
        error: {
          codexErrorInfo: "rateLimitExceeded",
          message: "Too many requests",
        },
      });

      expect(env.t.rateLimitFailure).toBe("Rate limit exceeded");
      expect(env.t.authQuotaFailure).toBeNull();
    });

    it("classifies a structured HTTP 429 as provider throttling", () => {
      env.t.handle("error", {
        threadId: "t1",
        turnId: "u1",
        willRetry: false,
        error: {
          codexErrorInfo: {
            responseStreamConnectionFailed: { httpStatusCode: 429 },
          },
          message: "Request could not be completed",
        },
      });

      expect(env.t.rateLimitFailure).toContain("429");
      expect(env.t.authQuotaFailure).toBeNull();
    });

    it("each error gets its OWN notice row (no run-on blob)", () => {
      env.t.handle("error", {
        error: { message: "Reconnecting… 2/5" },
      });
      env.t.handle("error", {
        error: { message: "Reconnecting… 3/5" },
      });
      const notices = env.out.emitted.filter(
        (n) => n.update.sessionUpdate === "error_notice",
      );
      expect(notices).toHaveLength(2);
      const ids = notices.map(
        (n) => (n.update as { noticeId: string }).noticeId,
      );
      expect(new Set(ids).size).toBe(2);
    });

    // 2026-07-10: retryable (willRetry:true) errors are no longer silent —
    // they surface ONE api_retry notice per burst (the renderer shows it as
    // the shimmering "Reconnecting agent" row while live), matching the
    // Claude translator's system/api_retry handling. Still never terminal.
    it("willRetry emits ONE api_retry notice per burst, never terminal", () => {
      env.t.handle("error", {
        willRetry: true,
        error: { message: "Reconnecting… 2/5" },
      });
      env.t.handle("error", {
        willRetry: true,
        error: { message: "Reconnecting… 3/5" },
      });
      expect(env.t.sawTurnTerminal).toBe(false);
      const notices = env.out.emitted.filter(
        (n) => n.update.sessionUpdate === "error_notice",
      );
      expect(notices).toHaveLength(1);
      const upd = notices[0].update as {
        severity: string;
        recoverable?: boolean;
        code?: string;
        message: string;
      };
      expect(upd.severity).toBe("warning");
      expect(upd.recoverable).toBe(true);
      // The renderer keys its live "Reconnecting agent" shimmer on this code.
      expect(upd.code).toBe("api_retry");
      expect(upd.message).toMatch(/retrying/i);
    });

    it("a new retry burst after item progress gets its own notice row", () => {
      env.t.handle("error", {
        willRetry: true,
        error: { message: "Reconnecting… 2/5" },
      });
      // The retried call got through — an item streams.
      env.t.handle("item/started", {
        item: { id: "i-1", type: "agentMessage", text: "" },
      });
      // A second blip later in the same turn.
      env.t.handle("error", {
        willRetry: true,
        error: { message: "Reconnecting… 2/5" },
      });
      const notices = env.out.emitted.filter(
        (n) => n.update.sessionUpdate === "error_notice",
      );
      expect(notices).toHaveLength(2);
      const ids = notices.map(
        (n) => (n.update as { noticeId: string }).noticeId,
      );
      expect(new Set(ids).size).toBe(2);
    });

    it("marks the benign WebSocket-to-HTTPS fallback advisory quiet", () => {
      env.t.handle("warning", {
        message:
          "Falling back from WebSockets to HTTPS transport. request timed out.",
      });
      expect(env.out.emitted[0]?.update).toMatchObject({ sessionUpdate: "error_notice", display: "quiet" });
    });

    it("keeps provider warnings in history as quiet notices", () => {
      env.t.handle("warning", {
        message: "The selected model is deprecated",
      });
      const notice = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "error_notice",
      );
      expect(notice?.update).toMatchObject({ display: "quiet", message: "Codex warning: The selected model is deprecated" });
    });

    it("keeps deprecation notices in history as quiet notices", () => {
      env.t.handle("deprecationNotice", {
        message: "feature codex_hooks renamed to hooks",
      });
      const notice = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "error_notice",
      );
      expect(notice?.update).toMatchObject({ display: "quiet" });
    });
  });

  describe("context compaction → two-state tool row", () => {
    // "Compacting.." while the item runs → "Context
    // compacted" + Done chip when it settles. Kind `compaction` routes the
    // renderer to CompactionRecordCard.
    it("item/started renders 'Compacting..' with kind compaction", () => {
      env.t.handle("item/started", {
        item: { type: "contextCompaction", id: "cc-1" },
        threadId: "t1",
        turnId: "u1",
      });
      const started = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call",
      )!.update as { title: string; kind: string; status: string };
      expect(started.title).toBe("Compacting..");
      expect(started.kind).toBe("compaction");
      expect(started.status).toBe("in_progress");
    });

    it("item/completed relabels the SAME row to 'Context compacted'", () => {
      env.t.handle("item/started", {
        item: { type: "contextCompaction", id: "cc-1" },
        threadId: "t1",
        turnId: "u1",
      });
      env.t.handle("item/completed", {
        item: { type: "contextCompaction", id: "cc-1" },
        threadId: "t1",
        turnId: "u1",
      });
      const started = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call",
      )!.update as { toolCallId: string };
      const settled = env.out.emitted.find(
        (n) => n.update.sessionUpdate === "tool_call_update",
      )!.update as { toolCallId: string; title?: string; status: string };
      expect(settled.toolCallId).toBe(started.toolCallId); // same row
      expect(settled.title).toBe("Context compacted");
      expect(settled.status).toBe("completed");
    });

    // User-initiated compaction (Compact now / /compact) arms
    // expectManualCompaction before the RPC and
    // renders STANDALONE; codex's own auto-compactions stay grouped.
    it("stamps rawInput.trigger 'auto' by default and 'manual' after expectManualCompaction", () => {
      env.t.handle("item/started", {
        item: { type: "contextCompaction", id: "cc-auto" },
        threadId: "t1",
        turnId: "u1",
      });
      env.t.expectManualCompaction();
      env.t.handle("item/started", {
        item: { type: "contextCompaction", id: "cc-manual" },
        threadId: "t1",
        turnId: "u1",
      });
      const rows = env.out.emitted
        .filter((n) => n.update.sessionUpdate === "tool_call")
        .map((n) => n.update as { rawInput?: { trigger?: string } });
      expect(rows.map((r) => r.rawInput?.trigger)).toEqual(["auto", "manual"]);
    });

    it("the manual flag is one-shot (a later compaction reverts to auto), and disarm cancels it", () => {
      env.t.expectManualCompaction();
      env.t.handle("item/started", {
        item: { type: "contextCompaction", id: "cc-1" },
        threadId: "t1",
        turnId: "u1",
      });
      env.t.handle("item/started", {
        item: { type: "contextCompaction", id: "cc-2" },
        threadId: "t1",
        turnId: "u1",
      });
      env.t.expectManualCompaction();
      env.t.disarmManualCompaction(); // rejected RPC path
      env.t.handle("item/started", {
        item: { type: "contextCompaction", id: "cc-3" },
        threadId: "t1",
        turnId: "u1",
      });
      const rows = env.out.emitted
        .filter((n) => n.update.sessionUpdate === "tool_call")
        .map((n) => n.update as { rawInput?: { trigger?: string } });
      expect(rows.map((r) => r.rawInput?.trigger)).toEqual([
        "manual",
        "auto",
        "auto",
      ]);
    });
  });

  describe("token usage → usage_update (context gauge)", () => {
    // `used` must be the current window fill (last call's full
    // prompt + its output), not the lifetime thread total — the total only
    // ever climbs, so the gauge would read ~90% on a freshly-compacted,
    // mostly-empty window.
    it("emits window fill (last.input+output), not the cumulative total", () => {
      env.t.handle("thread/tokenUsage/updated", {
        threadId: "t1",
        turnId: "u1",
        tokenUsage: {
          total: {
            totalTokens: 178_340,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
          },
          last: {
            totalTokens: 0,
            inputTokens: 44_000,
            cachedInputTokens: 40_000,
            outputTokens: 2_200,
            reasoningOutputTokens: 0,
          },
          modelContextWindow: 258_000,
        },
      });
      expect(env.out.emitted).toHaveLength(1);
      const upd = env.out.emitted[0].update as {
        sessionUpdate: string;
        size: number;
        used: number;
      };
      expect(upd.sessionUpdate).toBe("usage_update");
      expect(upd.used).toBe(46_200); // 44k prompt + 2.2k output — NOT 178,340
      expect(upd.size).toBe(258_000);
    });

    it("uses last.totalTokens for the post-compaction re-report (input/output are 0)", () => {
      // Wire-verified (codex 0.144.1): after thread/compact/start the
      // update carries the NEW window fill only in last.totalTokens —
      // input/output are 0 because no inference ran. Summing the parts
      // made the gauge read a false ZERO right after compacting.
      env.t.handle("thread/tokenUsage/updated", {
        threadId: "t1",
        turnId: "u1",
        tokenUsage: {
          total: {
            totalTokens: 28_803,
            inputTokens: 28_680,
            cachedInputTokens: 24_064,
            outputTokens: 123,
            reasoningOutputTokens: 17,
          },
          last: {
            totalTokens: 4_298,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
          },
          modelContextWindow: 353_400,
        },
      });
      const upd = env.out.emitted[0].update as { used: number; size: number };
      expect(upd.used).toBe(4_298); // the compacted fill — not 0, not 28,803
      expect(upd.size).toBe(353_400);
    });

    it("the reading DROPS across a compaction (next call's prompt shrinks)", () => {
      const fill = (inputTokens: number) => ({
        threadId: "t1",
        turnId: "u1",
        tokenUsage: {
          total: {
            totalTokens: 999_999,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
          },
          last: {
            totalTokens: 0,
            inputTokens,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
          },
          modelContextWindow: 258_000,
        },
      });
      env.t.handle("thread/tokenUsage/updated", fill(238_000)); // near-full
      env.t.handle("thread/tokenUsage/updated", fill(46_000)); // post-compaction
      const reads = env.out.emitted.map(
        (n) => (n.update as { used: number }).used,
      );
      expect(reads).toEqual([238_000, 46_000]);
    });

    it("falls back to the cumulative total when `last` is absent", () => {
      env.t.handle("thread/tokenUsage/updated", {
        threadId: "t1",
        turnId: "u1",
        tokenUsage: {
          total: { totalTokens: 12_345 },
          modelContextWindow: null,
        },
      });
      const upd = env.out.emitted[0].update as { used: number; size: number };
      expect(upd.used).toBe(12_345);
      expect(upd.size).toBe(0);
    });
  });

  describe("rich lifecycle parity", () => {
    it("updates an existing MCP row with bounded progress", () => {
      env.t.handle("item/started", {
        item: {
          type: "mcpToolCall",
          id: "mcp-1",
          server: "docs",
          tool: "search",
        },
      });
      env.t.handle("item/mcpToolCall/progress", {
        itemId: "mcp-1",
        message: "Searching the index",
      });
      expect(env.out.emitted.at(-1)?.update).toMatchObject({
        sessionUpdate: "tool_call_update",
        status: "in_progress",
        rawOutput: { progress: "Searching the index" },
      });
      expect(env.out.emitted.at(-1)?.update).not.toHaveProperty("title");
    });

    it("does not let late MCP progress reopen a completed row", () => {
      env.t.handle("item/started", {
        item: {
          type: "mcpToolCall",
          id: "mcp-late",
          server: "docs",
          tool: "search",
          arguments: {},
        },
      });
      env.t.handle("item/completed", {
        item: {
          type: "mcpToolCall",
          id: "mcp-late",
          server: "docs",
          tool: "search",
          arguments: {},
          status: "completed",
          result: { content: [] },
          error: null,
        },
      });
      const settledCount = env.out.emitted.length;
      env.t.handle("item/mcpToolCall/progress", {
        itemId: "mcp-late",
        message: "Late progress",
      });
      expect(env.out.emitted).toHaveLength(settledCount);
      expect(env.out.emitted.at(-1)?.update).toMatchObject({
        sessionUpdate: "tool_call_update",
        status: "completed",
      });
    });

    it.each([
      ["blocked", "preToolUse", "The preToolUse hook blocked this action."],
      ["failed", "postToolUse", "The postToolUse hook failed."],
      ["stopped", "stop", "The stop hook stopped the agent."],
    ])("keeps successful hooks quiet and explains a %s hook by name", (status, eventName, message) => {
      const run = {
        id: "hook-1",
        eventName,
        status: "running",
        sourcePath: "/private/hooks/secret.sh",
        displayOrder: 1n,
      };
      env.t.handle("hook/started", { run });
      env.t.handle("hook/completed", {
        run: { ...run, status: "completed", statusMessage: "Checked" },
      });
      const quiet = expect.objectContaining({ sessionUpdate: "error_notice", display: "quiet" });
      expect(env.out.emitted.map(({ update }) => update)).toEqual([quiet, quiet]);
      env.t.handle("hook/completed", { run: { ...run, status, statusMessage: "Raw provider details" } });
      expect(env.out.emitted.map(({ update }) => update)).toEqual([
        quiet, quiet,
        expect.objectContaining({ sessionUpdate: "error_notice", message }),
      ]);
      expect(env.out.emitted.at(-1)?.update).not.toHaveProperty("display");
    });

    it("maps reroute, verification, and opt-in safety buffering", () => {
      env.t.handle("model/rerouted", {
        fromModel: "gpt-primary",
        toModel: "gpt-safe",
        reason: "highRiskCyberActivity",
      });
      env.t.handle("model/verification", {
        verifications: ["trustedAccessForCyber"],
      });
      env.t.handle("model/safetyBuffering/updated", {
        model: "gpt-safe",
        reasons: ["verification"],
        showBufferingUi: false,
      });
      expect(env.out.emitted).toHaveLength(2);
      expect(env.out.emitted[1].update).toMatchObject({ sessionUpdate: "error_notice", display: "quiet" });
      env.t.handle("model/safetyBuffering/updated", {
        model: "gpt-safe",
        reasons: ["verification"],
        showBufferingUi: true,
      });
      expect(env.out.emitted.map((item) => item.update.sessionUpdate)).toEqual([
        "model_fallback",
        "error_notice",
        "error_notice",
      ]);
      expect(env.out.emitted.at(-1)?.update).toMatchObject({ message: "Verifying response…" });
    });

    it("sanitizes Guardian actions and removes the opaque retry id after retry", () => {
      env.t.handle("item/autoApprovalReview/completed", {
        reviewId: "review-1",
        review: {
          status: "denied",
          riskLevel: "high",
          rationale: "Needs approval",
        },
        action: {
          type: "command",
          command: "do-not-leak --token secret",
          cwd: "/private/repo",
        },
        zerosRetryId: "opaque-retry",
      });
      let serialized = JSON.stringify(env.out.emitted);
      expect(serialized).toContain("opaque-retry");
      expect(serialized).toContain("Needs approval");
      expect(serialized).not.toContain("do-not-leak");
      expect(serialized).not.toContain("/private/repo");

      const completedCount = env.out.emitted.length;
      env.t.handle("item/autoApprovalReview/started", {
        reviewId: "review-1",
        review: { status: "inProgress" },
        action: { type: "command" },
      });
      expect(env.out.emitted).toHaveLength(completedCount);

      env.t.markSafetyReviewRetried("opaque-retry");
      serialized = JSON.stringify(env.out.emitted.at(-1));
      expect(serialized).toContain('"retried":true');
      expect(serialized).not.toContain("opaque-retry");
    });

    it("recognizes a Guardian write-stdin review without leaking its payload", () => {
      env.t.handle("item/autoApprovalReview/completed", {
        reviewId: "review-stdin",
        review: {
          status: "approved",
          riskLevel: "low",
          rationale: "Terminal input reviewed",
        },
        action: {
          type: "writeStdin",
          approvalId: "private-approval-id",
          processId: "private-process-id",
          stdin: "super-secret-input",
          cwd: "/private/repo",
        },
      });

      const serialized = JSON.stringify(env.out.emitted);
      expect(serialized).toContain('"actionType":"writeStdin"');
      expect(serialized).not.toContain("super-secret-input");
      expect(serialized).not.toContain("private-approval-id");
      expect(serialized).not.toContain("private-process-id");
      expect(serialized).not.toContain("/private/repo");
    });

    it("keeps environment transport lifecycle out of the agent transcript", () => {
      for (const state of ["connected", "disconnected", "connected", "disconnected"]) {
        env.t.handle(`thread/environment/${state}`, { environmentId: "env-1" });
      }
      expect(env.out.emitted).toEqual([]);
    });

    it("logs bounded configuration import summaries", () => {
      env.t.handle("externalAgentConfig/import/completed", {
        importId: "import-1",
        itemTypeResults: [
          {
            itemType: "sessions",
            successes: [{ cwd: "/private/source", title: "Secret title" }],
            failures: [{ message: "sensitive failure" }],
          },
        ],
      });
      expect(env.out.emitted[0]?.update).toMatchObject({ sessionUpdate: "error_notice", display: "quiet",
        message: "Codex external agent configuration import completed." });
      const serialized = env.out.logs.join("\n");
      expect(serialized).toBe("Codex external agent configuration import completed.");
      expect(serialized).not.toContain("/private/source");
      expect(serialized).not.toContain("Secret title");
      expect(serialized).not.toContain("sensitive failure");
    });

    it.each(["starting", "ready", "failed", "cancelled"])(
      "keeps repeated MCP %s startup notifications out of chat throughout the session",
      (status) => {
        const refresh = () => {
          for (const threadId of [null, "t1", "t1"]) {
            env.t.handle("mcpServer/startupStatus/updated", {
              threadId,
              name: "cloudflare-api",
              status,
              error: "Provider startup diagnostic",
              failureReason:
                status === "failed" ? "reauthenticationRequired" : null,
            });
          }
        };
        refresh(); // Opening Tools before the first prompt.
        env.t.startTurn();
        refresh(); // Revalidation while a prompt is running.
        expect(env.t.sawTurnTerminal).toBe(false);
        expect(env.t.authQuotaFailure).toBeNull();
        env.t.handle("turn/completed", {
          threadId: "t1",
          turn: { id: "u1", status: "completed" },
        });
        refresh(); // Revalidation after the turn has finished.

        expect(env.out.emitted).toEqual([]);
        expect(env.out.unknown).toEqual([]);
        expect(env.t.stopReason).toBe("end_turn");
      },
    );

    it("retains actual MCP tool failures when startup failures arrive during the call", () => {
      env.t.startTurn();
      const item = {
        type: "mcpToolCall",
        id: "cloudflare-call",
        server: "cloudflare-api",
        tool: "list_workers",
        arguments: {},
      };
      env.t.handle("item/started", {
        threadId: "t1",
        turnId: "u1",
        item,
      });
      env.t.handle("mcpServer/startupStatus/updated", {
        threadId: "t1",
        name: "cloudflare-api",
        status: "failed",
      });
      env.t.handle("item/completed", {
        threadId: "t1",
        turnId: "u1",
        item: {
          ...item,
          status: "failed",
          error: { code: "unauthorized", message: "Authentication required" },
        },
      });

      expect(env.out.emitted).toHaveLength(2);
      expect(env.out.emitted[0].update).toMatchObject({
        sessionUpdate: "tool_call",
        kind: "mcp",
      });
      expect(env.out.emitted[1].update).toMatchObject({
        sessionUpdate: "tool_call_update",
        status: "failed",
        rawOutput: { code: "unauthorized", message: "Authentication required" },
      });
    });

    it("retains explicit MCP sign-in failures without projecting native diagnostics into chat", () => {
      env.t.handle("mcpServer/oauthLogin/completed", {
        name: "docs",
        success: false,
        error: "token=secret at /private/callback",
      });
      env.t.handle("mcpServer/startupStatus/updated", {
        name: "repo",
        status: "failed",
        error: "API_KEY=secret at /private/server",
      });
      const serialized = JSON.stringify(env.out.emitted);
      expect(env.out.emitted).toHaveLength(1);
      expect(serialized).toContain("docs MCP sign-in failed");
      expect(serialized).not.toContain("repo MCP is failed");
      expect(serialized).not.toContain("token=secret");
      expect(serialized).not.toContain("API_KEY=secret");
      expect(serialized).not.toContain("/private/");
    });
  });

  describe("forward compatibility", () => {
    it.each(["plus", "sci", "sci_plus"])("dispatches account/* notifications for %s without surfacing them as bubbles", (planType) => {
      env.t.handle("account/updated", {
        authMode: "chatgpt",
        planType,
      });
      env.t.handle("account/rateLimits/updated", { snapshots: [] });
      // The translator deliberately swallows account events — the
      // adapter owns the auth/usage UI, not the chat stream.
      expect(env.out.emitted).toHaveLength(0);
    });

    it("calls onUnknown for methods the translator doesn't model", () => {
      env.t.handle("remoteControl/status/changed", {
        status: "disabled",
      });
      expect(env.out.unknown).toHaveLength(1);
      expect(env.out.unknown[0].method).toBe("remoteControl/status/changed");
    });
  });
});

describe.each([CodexAppServerTranslator, CodexEventMapper])("%p recovered answers and completed plans", Translator => {
  const display = (mode: string) => ({ moderated: true, display: { mode, version: mode === "future" ? 2 : 1,
    reason: { kind: "cyber", trustedAccess: false }, replacement: { kind: "wellbeingPromptHelpline" } } });
  it.each(["hide", "block", "future"])("holds an item declared %s and keeps its text out of every event", mode => {
    const out = collect();
    const t = new Translator({ sessionId: "s", ...out });
    const item = { type: "agentMessage", id: "a", text: "PRIVATE BODY", moderation: display(mode) };
    t.handle("item/started", { item });
    t.handle("item/agentMessage/delta", { itemId: "a", delta: "PRIVATE DELTA" });
    t.handle("item/completed", { item });
    t.handle("item/agentMessage/delta", { itemId: "a", delta: "PRIVATE LATE" });
    t.handle("turn/completed", { turn: { status: "completed", itemsView: "full", items: [item] } });
    expect(JSON.stringify(out.emitted)).not.toContain("PRIVATE");
    expect(out.emitted.filter(event => event.update.sessionUpdate === "agent_message_chunk")).toHaveLength(1);
    expect(out.emitted[0].update).toMatchObject({ moderation: { mode: mode === "future" ? "hide" : mode } });
  });
  it.each(["hide", "block", "future"])("streams an unmoderated answer, then replaces all of it when completion says %s", mode => {
    const out = collect();
    const t = new Translator({ sessionId: "s", ...out });
    t.startTurn();
    const item = { type: "agentMessage", id: "a", text: "PRIVATE BODY", phase: "final_answer", moderation: null };
    t.handle("item/started", { item: { ...item, text: "" } });
    t.handle("item/agentMessage/delta", { itemId: "a", delta: "PRIVATE ONE " });
    t.handle("item/started", { item: { type: "commandExecution", id: "cmd", command: "ls", cwd: "/", status: "inProgress", commandActions: [] } });
    t.handle("item/agentMessage/delta", { itemId: "a", delta: "PRIVATE TWO" });
    const streamed = out.emitted.filter(event => event.update.sessionUpdate === "agent_message_chunk");
    expect(streamed.map(event => (event.update as { content: { text: string } }).content.text)).toEqual(["PRIVATE ONE ", "PRIVATE TWO"]);
    const completed = { ...item, moderation: display(mode) };
    t.handle("item/completed", { item: completed });
    t.handle("item/agentMessage/delta", { itemId: "a", delta: "PRIVATE LATE" });
    t.handle("turn/completed", { turn: { status: "completed", itemsView: "full", items: [completed] } });
    expect(JSON.stringify(out.emitted)).not.toContain("PRIVATE LATE");
    expect(out.emitted.at(-1)?.update).toMatchObject({ textMode: "replace", phase: "final_answer", moderation: { mode: mode === "future" ? "hide" : mode } });
    const folded = out.emitted.reduce<AgentMessage[]>((messages, event) => applyUpdate(messages, event), []);
    expect(JSON.stringify(folded)).not.toContain("PRIVATE");
    expect(folded.filter(message => message.kind === "text")).toEqual([expect.objectContaining({
      text: expect.stringMatching(mode === "block" ? /^Response blocked/ : /^This response isn't shown/) })]);
  });
  it("preserves only a successful turn's final plan as an actionable snapshot", () => {
    const out = collect();
    const t = new Translator({ sessionId: "s", ...out });
    t.handle("item/completed", { item: { type: "plan", id: "p", text: "Implement step A." } });
    expect(JSON.stringify(out.emitted)).not.toContain("codexPlanReady");
    t.handle("turn/completed", { turn: { id: "turn", status: "completed" } });
    expect(out.emitted.at(-1)?.update).toMatchObject({ codexPlanReady: true, textMode: "replace", content: { text: "Implement step A." } });
  });
});

describe.each([CodexAppServerTranslator, CodexEventMapper])("%p terminal display", Translator => {
  const shown = { moderated: true, display: { version: 1, mode: "show", annotation: { kind: "wellbeingHelpline", subject: "prompt" }, trustedContacts: "skip" } };
  it("streams an undeclared delta and applies the show annotation to the authoritative answer", () => {
    const out = collect();
    const t = new Translator({ sessionId: "s", ...out });
    t.handle("item/agentMessage/delta", { itemId: "a", delta: "unconfirmed draft" });
    t.handle("item/completed", { item: { type: "agentMessage", id: "a", text: "Approved answer", moderation: shown } });
    expect(out.emitted.map(event => event.update)).toEqual([
      expect.objectContaining({ content: { type: "text", text: "unconfirmed draft" } }),
      expect.objectContaining({ content: { type: "text", text: "Approved answer" }, textMode: "replace",
        moderation: { mode: "show", annotation: "prompt", trustedContacts: "skip" } }),
    ]);
    const folded = out.emitted.reduce<AgentMessage[]>((messages, event) => applyUpdate(messages, event), []);
    expect(folded).toEqual([expect.objectContaining({ text: "Approved answer", moderation: { mode: "show", annotation: "prompt", trustedContacts: "skip" } })]);
  });
  it("keeps a shown commentary answer in commentary", () => {
    const out = collect();
    const t = new Translator({ sessionId: "s", ...out });
    const item = { type: "agentMessage", id: "a", text: "Looking at the files.", phase: "commentary", moderation: shown };
    t.handle("item/started", { item });
    t.handle("item/agentMessage/delta", { itemId: "a", delta: "Looking" });
    t.handle("item/completed", { item });
    expect(out.emitted.map(event => event.update)).toEqual([expect.objectContaining({ content: { type: "text", text: "Looking at the files." },
      phase: "commentary", moderation: expect.objectContaining({ mode: "show" }) })]);
    t.handle("item/completed", { item: { type: "exitedReviewMode", id: "r", review: "Review text" } });
    t.handle("turn/completed", { turn: { id: "t", status: "completed" } });
    expect(JSON.stringify(out.emitted)).toContain("Review text");
  });
  it("asks a shown async question instead of printing it as an answer", () => {
    const out = collect();
    const onAsyncQuestion = vi.fn();
    const t = new Translator({ sessionId: "s", ...out, onAsyncQuestion });
    const item = { type: "agentMessage", id: "a", text: "Which branch?", delivery: "async", moderation: shown,
      questions: [{ title: "Which branch?", options: ["main", "dev"] }] };
    t.handle("item/started", { item });
    t.handle("item/completed", { item });
    expect(onAsyncQuestion).toHaveBeenCalledWith(expect.objectContaining({ questions: [expect.objectContaining({ prompt: "Which branch?" })] }));
    expect(out.emitted.some(event => event.update.sessionUpdate === "agent_message_chunk" && "phase" in event.update && event.update.phase === "final_answer")).toBe(false);
  });
  it.each(["failed", "interrupted"])("does not offer a plan after a %s turn", status => {
    const out = collect();
    const t = new Translator({ sessionId: "s", ...out });
    t.handle("item/completed", { item: { type: "plan", id: "p", text: "Partial plan" } });
    t.handle("turn/completed", { turn: { id: "t", status } });
    expect(JSON.stringify(out.emitted)).not.toContain("codexPlanReady");
  });
  it("preserves the native error code when only the terminal snapshot arrives", () => {
    const out = collect();
    const t = new Translator({ sessionId: "s", ...out });
    t.handle("turn/completed", { turn: { status: "failed", error: { message: "Budget exhausted", codexErrorInfo: "projectSpendLimitExceeded" } } });
    expect(out.emitted.at(-1)?.update).toMatchObject({ sessionUpdate: "error_notice", code: "projectSpendLimitExceeded" });
  });
});
