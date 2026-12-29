import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  BackgroundTask,
  SessionNotification,
} from "../../../platform/bridge/agent-events";
import { BLANK, useSessionsStore } from "../sessions-store";
import { hasBackgroundAgentWork } from "../background-task-state";

const task = (taskId: string, name = taskId): BackgroundTask => ({
  taskId,
  name,
  taskType: "shell",
  startedAt: 100,
  updatedAt: 100,
});

const note = (
  sessionId: string,
  tasks: BackgroundTask[],
  waiting = false,
): SessionNotification => ({
  sessionId,
  update: { sessionUpdate: "background_tasks_update", tasks, waiting },
});

describe("sessions-store background task snapshots", () => {
  it("keeps the request clock through waiting, resumption, and empty task sets without changing turn settlement", () => {
    const store = useSessionsStore.getState();
    store.setSession("chat-a", { ...BLANK, agentId: "claude", sessionId: "session-a", status: "ready" });
    for (const state of ["idle", "running", "idle"] as const) {
      const notification = note("session-a", state === "running" ? [] : [task("one")], state === "idle");
      store.applyBridgeUpdate({ ...notification, update: { ...notification.update, activity: { state, startedAt: 50 } } } as SessionNotification);
      expect(useSessionsStore.getState().sessions["chat-a"]).toMatchObject({
        status: "ready", backgroundActivity: { state, startedAt: 50 },
        backgroundTasksWaitingSince: state === "idle" ? 50 : null,
      });
    }
    const previous = useSessionsStore.getState().sessions["chat-a"];
    store.applyBridgeUpdate({ sessionId: "session-a", update: { sessionUpdate: "background_tasks_update", tasks: [task("one")], waiting: true, activity: { state: "idle", startedAt: 50 } } });
    expect(useSessionsStore.getState().sessions["chat-a"]).toBe(previous);
  });

  it("keeps the actions and actual stop outcome of an OpenCode shell in its own chat", () => {
    const store = useSessionsStore.getState();
    store.setSession("chat-a", { ...BLANK, agentId: "opencode", sessionId: "session-a", status: "ready" });
    const shell = { ...task("sh_one"), taskType: "opencode_shell", command: "npm run dev", canOpen: false, canStop: false };
    store.applyBridgeUpdate(note("session-a", [shell]));
    store.applyBridgeUpdate(note("session-a", [{ ...shell, canStop: true }]));
    expect(useSessionsStore.getState().sessions["chat-a"].backgroundTasks[0]).toMatchObject({ canStop: true });
    store.applyBridgeUpdate({ sessionId: "session-a", update: {
      sessionUpdate: "background_tasks_update", tasks: [], waiting: false, stoppedTaskIds: [shell.taskId],
    } });
    expect(useSessionsStore.getState().sessions["chat-a"].endedCodexTerminals).toMatchObject([
      { taskId: shell.taskId, command: shell.command, canOpen: false, stopped: true },
    ]);
  });

  it("remembers a Codex terminal that left the snapshot as ended", () => {
    vi.spyOn(Date, "now").mockReturnValue(9_000);
    const store = useSessionsStore.getState();
    store.setSession("chat-a", { ...BLANK, agentId: "codex", sessionId: "session-a", status: "ready" });
    const terminal: BackgroundTask = { ...task("term"), taskType: "codex_terminal", command: "pnpm dev" };
    store.applyBridgeUpdate(note("session-a", [terminal], true));
    expect(useSessionsStore.getState().sessions["chat-a"].endedCodexTerminals).toBeUndefined();
    store.applyBridgeUpdate(note("session-a", []));
    expect(useSessionsStore.getState().sessions["chat-a"].endedCodexTerminals).toEqual([
      { taskId: "term", command: "pnpm dev", startedAt: 100, endedAt: 9_000 },
    ]);
  });

  it("rejects a late snapshot for an old execution even with an authoritative chat id", () => {
    const store = useSessionsStore.getState();
    store.setSession("chat-a", { ...BLANK, agentId: "claude", sessionId: "session-new", executionId: "session-new" });
    store.applyBridgeUpdate({ ...note("session-old", [task("late")], true), chatId: "chat-a" } as SessionNotification);
    expect(useSessionsStore.getState().sessions["chat-a"].backgroundTasks).toEqual([]);
  });
  beforeEach(() => {
    useSessionsStore.getState().clearAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("replaces the exact session's task set and accepts an authoritative empty set", () => {
    const store = useSessionsStore.getState();
    store.setSession("chat-a", {
      ...BLANK,
      agentId: "claude",
      sessionId: "session-a",
    });
    store.setSession("chat-b", {
      ...BLANK,
      agentId: "claude",
      sessionId: "session-b",
    });

    store.applyBridgeUpdate(
      note("session-a", [task("one"), task("two")], true),
    );
    expect(
      useSessionsStore
        .getState()
        .sessions["chat-a"].backgroundTasks.map((t) => t.taskId),
    ).toEqual(["one", "two"]);
    expect(
      useSessionsStore.getState().sessions["chat-a"].waitingForBackgroundTasks,
    ).toBe(true);
    expect(
      useSessionsStore.getState().sessions["chat-b"].backgroundTasks,
    ).toEqual([]);

    store.applyBridgeUpdate(note("session-a", [task("two", "updated")]));
    expect(
      useSessionsStore.getState().sessions["chat-a"].backgroundTasks,
    ).toEqual([task("two", "updated")]);

    store.applyBridgeUpdate(note("session-a", []));
    expect(
      useSessionsStore.getState().sessions["chat-a"].backgroundTasks,
    ).toEqual([]);
    expect(
      useSessionsStore.getState().sessions["chat-a"].waitingForBackgroundTasks,
    ).toBe(false);
  });

  it("keeps selectors stable for a semantically identical snapshot", () => {
    const store = useSessionsStore.getState();
    store.setSession("chat-a", {
      ...BLANK,
      agentId: "codex",
      sessionId: "session-a",
    });
    store.applyBridgeUpdate(note("session-a", [task("p1", "pnpm test")]));
    const before = useSessionsStore.getState().sessions["chat-a"];

    store.applyBridgeUpdate(note("session-a", [task("p1", "pnpm test")]));

    expect(useSessionsStore.getState().sessions["chat-a"]).toBe(before);
  });

  it("treats a changed scheduled wake-up timestamp as new task metadata", () => {
    const store = useSessionsStore.getState();
    store.setSession("chat-a", {
      ...BLANK,
      agentId: "claude",
      sessionId: "session-a",
    });
    const wakeup = {
      ...task("scheduled-wakeup:one", "Next check"),
      taskType: "scheduled_wakeup",
      scheduledFor: 2_000,
    };
    store.applyBridgeUpdate(note("session-a", [wakeup]));
    const before = useSessionsStore.getState().sessions["chat-a"];

    store.applyBridgeUpdate(
      note("session-a", [{ ...wakeup, scheduledFor: 3_000 }]),
    );

    const after = useSessionsStore.getState().sessions["chat-a"];
    expect(after).not.toBe(before);
    expect(after.backgroundTasks[0]?.scheduledFor).toBe(3_000);
  });

  it("owns the continuous waiting duration in exact-session state across UI remounts", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const store = useSessionsStore.getState();
    store.setSession("chat-a", {
      ...BLANK,
      agentId: "claude",
      sessionId: "session-a",
    });

    store.applyBridgeUpdate(note("session-a", [task("one")], true));
    expect(
      useSessionsStore.getState().sessions["chat-a"]
        .backgroundTasksWaitingSince,
    ).toBe(1_000);

    now.mockReturnValue(9_000);
    store.applyBridgeUpdate(note("session-a", [task("one")], true));
    expect(
      useSessionsStore.getState().sessions["chat-a"]
        .backgroundTasksWaitingSince,
    ).toBe(1_000);

    store.applyBridgeUpdate(note("session-a", [task("one")], false));
    expect(
      useSessionsStore.getState().sessions["chat-a"]
        .backgroundTasksWaitingSince,
    ).toBeNull();

    now.mockReturnValue(12_000);
    store.applyBridgeUpdate(note("session-a", [task("one")], true));
    expect(
      useSessionsStore.getState().sessions["chat-a"]
        .backgroundTasksWaitingSince,
    ).toBe(12_000);
  });

  it("clears process-owned background work when its agent session exits", () => {
    const store = useSessionsStore.getState();
    store.setSession("chat-a", {
      ...BLANK,
      agentId: "claude",
      sessionId: "session-a",
      backgroundTasks: [task("one")],
      waitingForBackgroundTasks: true,
    });

    store.applyBridgeAgentExit("claude", "session-a");

    expect(useSessionsStore.getState().sessions["chat-a"]).toMatchObject({
      sessionId: null,
      backgroundTasks: [],
      waitingForBackgroundTasks: false,
    });
  });

  it("clears an autonomous parent on exit even after its task set is empty", () => {
    const store = useSessionsStore.getState();
    store.setSession("chat-a", { ...BLANK, agentId: "claude", sessionId: "session-a", status: "ready", backgroundActivity: { state: "running", startedAt: 100 } });
    store.applyBridgeAgentExit("claude", "session-a");
    expect(useSessionsStore.getState().sessions["chat-a"].backgroundActivity).toBeNull();
  });
});

describe("sessions-store workflow progress snapshots", () => {
  beforeEach(() => {
    useSessionsStore.getState().clearAll();
  });

  const workflow = (completed: number) => ({
    taskId: "workflow-1",
    name: "dependency-audit",
    status: "running",
    startedAt: 100,
    updatedAt: 200,
    phases: [
      {
        index: 0,
        title: "Find",
        completed,
        total: 4,
        status: "running",
      },
    ],
  });

  const workflowNote = (sessionId: string, workflows: unknown[]) =>
    ({
      sessionId,
      update: { sessionUpdate: "workflow_progress_update", workflows },
    }) as unknown as SessionNotification;

  it.each(["/repo", "/organization/repo", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"])(
    "does not hold a replacement execution's queue with a late workflow in %s",
    cwd => {
      const store = useSessionsStore.getState();
      store.setSession("chat-a", {
        ...BLANK, agentId: "claude", cwd, status: "ready",
        executionId: "replacement", sessionId: "replacement",
      });
      // The engine's chat id survives a process replacement, so routing alone
      // is insufficient to decide whether this still represents live work.
      store.applyBridgeUpdate({ ...workflowNote("old-execution", [workflow(1)]), chatId: "chat-a" } as SessionNotification);
      const slot = useSessionsStore.getState().sessions["chat-a"];
      expect(hasBackgroundAgentWork(slot)).toBe(false);
      expect(slot.workflows).toEqual([]);
    },
  );

  it("cannot release current workflow work with a superseded execution's completion", () => {
    const store = useSessionsStore.getState();
    store.setSession("chat-a", {
      ...BLANK, agentId: "claude", status: "ready",
      executionId: "replacement", sessionId: "replacement",
    });
    store.applyBridgeUpdate(workflowNote("replacement", [workflow(1)]));
    const current = useSessionsStore.getState().sessions["chat-a"];
    store.applyBridgeUpdate({ ...workflowNote("old-execution", []), chatId: "chat-a" } as SessionNotification);
    expect(useSessionsStore.getState().sessions["chat-a"]).toBe(current);
    expect(hasBackgroundAgentWork(useSessionsStore.getState().sessions["chat-a"])).toBe(true);
  });

  it("routes a full replacement only to the exact session", () => {
    const store = useSessionsStore.getState();
    store.setSession("chat-a", {
      ...BLANK,
      agentId: "claude",
      sessionId: "session-a",
    });
    store.setSession("chat-b", {
      ...BLANK,
      agentId: "claude",
      sessionId: "session-b",
    });

    store.applyBridgeUpdate(workflowNote("session-a", [workflow(3)]));
    expect(
      useSessionsStore.getState().sessions["chat-a"].workflows,
    ).toEqual([workflow(3)]);
    expect(
      useSessionsStore.getState().sessions["chat-b"].workflows,
    ).toEqual([]);

    store.applyBridgeUpdate(workflowNote("session-a", []));
    expect(
      useSessionsStore.getState().sessions["chat-a"].workflows,
    ).toEqual([]);
  });

  it("keeps the slot reference stable for a semantically identical frame", () => {
    const store = useSessionsStore.getState();
    store.setSession("chat-a", {
      ...BLANK,
      agentId: "claude",
      sessionId: "session-a",
    });
    store.applyBridgeUpdate(workflowNote("session-a", [workflow(3)]));
    const before = useSessionsStore.getState().sessions["chat-a"];
    store.applyBridgeUpdate(workflowNote("session-a", [workflow(3)]));
    expect(useSessionsStore.getState().sessions["chat-a"]).toBe(before);
  });

  it("clears process-owned workflow state when the session exits", () => {
    const store = useSessionsStore.getState();
    store.setSession("chat-a", {
      ...BLANK,
      agentId: "claude",
      sessionId: "session-a",
      workflows: [workflow(3)],
    } as never);
    store.applyBridgeAgentExit("claude", "session-a");
    expect(useSessionsStore.getState().sessions["chat-a"].workflows).toEqual(
      [],
    );
  });
});
