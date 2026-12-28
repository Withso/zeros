import { describe, expect, it } from "vitest";
import {
  BackgroundTaskSnapshots,
  backgroundBlocksPrompt,
  hasBackgroundAgentWork,
  hasRunningBackgroundCommand,
  loadedBackgroundTaskState,
} from "../background-task-state";
import type { BackgroundTasksUpdate } from "@zeros/protocol/agent-events";

const waiting: BackgroundTasksUpdate = {
  sessionUpdate: "background_tasks_update",
  tasks: [{ taskId: "tests", name: "Tests", startedAt: 200, updatedAt: 500 }],
  waiting: true,
  activity: { state: "idle", startedAt: 100 },
};

describe("background activity across live execution adoption", () => {
  it("counts live shell commands independently of waiting, workflows and agent activity", () => {
    const task = waiting.tasks[0]!;
    const slot = loadedBackgroundTaskState(waiting);
    expect(hasRunningBackgroundCommand(slot)).toBe(false);
    expect(hasRunningBackgroundCommand(undefined)).toBe(false);
    for (const taskType of ["local_agent", "local_workflow", "scheduled_wakeup"]) {
      expect(hasRunningBackgroundCommand({ backgroundTasks: [{ ...task, taskType, command: "ignored" }] })).toBe(false);
    }
    for (const taskType of ["local_bash", "shell", "codex_terminal", "cursor_shell"]) {
      expect(hasRunningBackgroundCommand({ backgroundTasks: [{ ...task, taskType }] })).toBe(true);
    }
    expect(hasRunningBackgroundCommand({ backgroundTasks: [{ ...task, command: "npm run dev" }] })).toBe(true);
    expect(hasRunningBackgroundCommand({ backgroundTasks: [] })).toBe(false);
  });

  it("keeps a paused Local workflow visible to restart deferral without blocking ordinary follow-ups", () => {
    const paused = { taskId: "workflow", name: "Verify", status: "paused" as const, startedAt: 1, updatedAt: 2, phases: [] };
    const local = { cwd: "/workspace", workflows: [paused] };
    const restart = { forLocalRestart: true };
    expect(hasBackgroundAgentWork(local, restart)).toBe(true);
    expect(hasBackgroundAgentWork(local)).toBe(false);
    expect(backgroundBlocksPrompt(local)).toBe(false);
    expect(hasBackgroundAgentWork({ ...local, workflows: [{ ...paused, status: "completed" }] }, restart)).toBe(false);
    expect(hasBackgroundAgentWork({ ...local, cwd: "cloud://org/workspace" }, restart)).toBe(false);
  });

  it("restores the original clock without inferring live work from history", () => {
    expect(loadedBackgroundTaskState(waiting)).toMatchObject({
      waitingForBackgroundTasks: true,
      backgroundTasksWaitingSince: 100,
    });
    expect(loadedBackgroundTaskState()).toMatchObject({
      waitingForBackgroundTasks: false,
      backgroundActivity: null,
      backgroundTasks: [],
    });
  });
  it("retains the latest exact-execution observation before bind, including an empty replacement", () => {
    const snapshots = new BackgroundTaskSnapshots();
    snapshots.remember("chat", "old", waiting);
    snapshots.remember("chat", "new", waiting);
    snapshots.remember("chat", "new", {
      ...waiting,
      tasks: [],
      waiting: false,
    });
    expect(snapshots.take("chat", "new")?.tasks).toEqual([]);
    expect(snapshots.take("chat", "new")).toBeUndefined();
    snapshots.clearChat("chat");
    expect(snapshots.take("chat", "old")).toBeUndefined();
  });
  it("bounds unseen execution snapshots", () => {
    const snapshots = new BackgroundTaskSnapshots();
    for (let i = 0; i < 1_000; i++)
      snapshots.remember(`chat-${i}`, `exec-${i}`, waiting);
    expect(snapshots.take("chat-0", "exec-0")).toBeUndefined();
    expect(snapshots.take("chat-999", "exec-999")).toEqual(waiting);
    snapshots.clear();
    expect(snapshots.take("chat-998", "exec-998")).toBeUndefined();
  });
});
