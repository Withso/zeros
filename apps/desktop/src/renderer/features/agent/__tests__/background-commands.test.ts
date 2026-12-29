import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { backgroundCommandsOf, hasCommandOutput, plainOutput } from "../background-commands";

const record = (id: string, input: Record<string, unknown>, status: "in_progress" | "completed" | "failed", extra: Partial<AgentMessage> = {}, output: Record<string, unknown> = {}) => ({
  kind: "tool", id, toolCallId: id, title: "Background Task", toolKind: "background_task", status,
  rawInput: input, rawOutput: output, createdAt: 1_000, updatedAt: 2_000, ...extra,
}) as unknown as AgentMessage;

describe("backgroundCommandsOf", () => {
  it("shows OpenCode commands even when an action cannot be offered safely", () => {
    const shell = { taskId: "sh_one", name: "npm run dev", command: "npm run dev", taskType: "opencode_shell",
      startedAt: 2000, updatedAt: 2000, canStop: false, canOpen: false };
    expect(hasCommandOutput(shell)).toBe(false);
    expect(backgroundCommandsOf("chat", [], [shell], [
      { taskId: "sh_old", command: "watch", startedAt: 1000, endedAt: 1500, stopped: true, canOpen: false },
    ])).toMatchObject([
      { taskId: shell.taskId, state: "running", canOpen: false, canStop: false },
      { taskId: "sh_old", state: "stopped", canOpen: false },
    ]);
  });

  it("lists shell commands, running and finished, newest first, and leaves subagents and wake-ups out", () => {
    const messages = [
      record("a", { taskId: "t1", command: "pnpm test --filter auth" }, "completed", { createdAt: 1_000, settledAt: 5_000 }),
      record("b", { taskId: "t2", command: "pnpm dev" }, "in_progress", { createdAt: 3_000 }),
      record("c", { taskId: "t3", name: "Explore", taskType: "local_agent", command: "x" }, "in_progress"),
      record("d", { taskId: "t4", name: "Check deploy" }, "in_progress"),
      record("e", { taskId: "t5", command: "sleep 60" }, "failed", { createdAt: 500 }, { status: "killed" }),
      record("f", { taskId: "t6", command: "exit 1" }, "failed", { createdAt: 400 }),
    ];
    expect(backgroundCommandsOf("chat", messages)).toEqual([
      { chatId: "chat", taskId: "t2", command: "pnpm dev", state: "running", startedAt: 3_000 },
      { chatId: "chat", taskId: "t1", command: "pnpm test --filter auth", state: "done", startedAt: 1_000, endedAt: 5_000 },
      { chatId: "chat", taskId: "t5", command: "sleep 60", state: "stopped", startedAt: 500, endedAt: 2_000 },
      { chatId: "chat", taskId: "t6", command: "exit 1", state: "failed", startedAt: 400, endedAt: 2_000 },
    ]);
  });

  it("keeps one row per task, from its newest run", () => {
    const messages = [
      record("a", { taskId: "t1", command: "pnpm dev" }, "completed", { createdAt: 1_000 }),
      record("b", { taskId: "t1", command: "pnpm dev" }, "in_progress", { createdAt: 4_000 }),
    ];
    expect(backgroundCommandsOf("chat", messages)).toEqual([
      { chatId: "chat", taskId: "t1", command: "pnpm dev", state: "running", startedAt: 4_000 },
    ]);
  });
});

describe("hasCommandOutput", () => {
  it("offers output for shell commands: Claude tasks, and Codex and Cursor terminals", () => {
    expect(hasCommandOutput({ taskType: "local_bash", command: "pnpm dev" })).toBe(true);
    expect(hasCommandOutput({ command: "pnpm dev" })).toBe(true);
    for (const taskType of ["codex_terminal", "cursor_shell"]) expect(hasCommandOutput({ taskType, command: "pnpm dev" })).toBe(true);
    expect(hasCommandOutput({ taskType: "local_agent", command: "x" })).toBe(false);
    expect(hasCommandOutput({ taskType: "local_bash" })).toBe(false);
  });

  it.each(["codex_terminal", "cursor_shell"])("lists live terminals (%s) as running and ended ones as done", taskType => {
    const live = [
      { taskId: "c1", name: "pnpm dev", taskType, command: "pnpm dev", startedAt: 3_000, updatedAt: 3_500 },
      { taskId: "w1", name: "Explore", taskType: "local_agent", command: "x", startedAt: 3_000, updatedAt: 3_000 },
    ];
    const ended = [{ taskId: "c0", command: "pnpm build", startedAt: 1_000, endedAt: 2_000 }];
    expect(backgroundCommandsOf("chat", [], live, ended)).toEqual([
      { chatId: "chat", taskId: "c1", command: "pnpm dev", state: "running", startedAt: 3_000 },
      { chatId: "chat", taskId: "c0", command: "pnpm build", state: "done", startedAt: 1_000, endedAt: 2_000 },
    ]);
  });
});

describe("plainOutput", () => {
  it("drops colours and keeps the last redraw of a progress line", () => {
    expect(plainOutput("\u001b[32m✓\u001b[0m built\r\n10%\r50%\r100%\nVITE ready\n"))
      .toBe("✓ built\n100%\nVITE ready\n");
  });
});
