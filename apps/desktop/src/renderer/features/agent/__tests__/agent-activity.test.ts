import { describe, expect, it } from "vitest";
import {
  agentActivity,
  agentExecutionActivity,
  chatAgentActivity,
  chatCompacting,
  chatTurnFailed,
  chatWorkingActivity,
  cloudSendInFlight,
  combinedAgentActivity,
  parkedOnUser,
  workingActivity,
} from "../agent-activity";
import { backgroundBlocksPrompt } from "../background-task-state";
import { agentSessionHasActiveWork, anyAgentHasActiveWork, awaitingKindOfSlot, BLANK } from "../sessions-store";
import type { AgentSessionState } from "../use-agent-session";

const waiting = {
  ...BLANK,
  status: "ready" as const,
  agentId: "claude",
  waitingForBackgroundTasks: true,
  backgroundActivity: { state: "idle" as const, startedAt: 100 },
  backgroundTasks: [
    { taskId: "task-1", name: "Tests", startedAt: 200, updatedAt: 200 },
  ],
};

describe("Claude turn endings", () => {
  const prompt = { id: "u1", kind: "text", role: "user", text: "Check", createdAt: 1 } as const;
  const notice = { id: "e", kind: "error_notice", severity: "error", recoverable: false, message: "Stopped", createdAt: 2 } as const;
  const background = { ...notice, code: "claude-background-failed" };
  const recovered = { ...notice, id: "r", code: "claude-background-recovered", recoverable: true, severity: "warning" } as const;
  const answer = { ...prompt, role: "agent", id: "a", text: "Done" } as const;
  const done: AgentSessionState = { ...BLANK, agentId: "claude", status: "ready", foregroundTurnId: prompt.id, lastStopReason: "end_turn" };

  it.each(["blocking_limit", "prompt_too_long"] as const)("counts %s even without a saved error", lastStopReason => {
    expect(chatTurnFailed({ ...done, lastStopReason })).toBe(true);
  });

  it.each(["claude-background-failed", "claude-background-transport-closed"])("honors %s after a successful foreground turn", code => {
    expect(chatTurnFailed({ ...done, messages: [prompt, answer, { ...background, code }] })).toBe(true);
  });

  it("follows recovery and later failures across steers of the same turn", () => {
    const steer = { ...prompt, id: "s", steeredTurnId: prompt.id };
    const failed = { ...done, turnFailed: true, error: "Stopped", lastStopReason: null };
    expect(chatTurnFailed({ ...failed, messages: [prompt, notice, steer, answer] })).toBe(false);
    expect(chatTurnFailed({ ...failed, messages: [prompt, notice, recovered] })).toBe(false);
    expect(chatTurnFailed({ ...done, messages: [prompt, recovered, background] })).toBe(true);
  });

  it("ignores child errors, recoverable notices, and outcomes belonging to another turn", () => {
    for (const other of [{ parentToolId: "child" }, { recoverable: true }, { turnId: "old" },
      { turnFailure: { turnId: "old", kind: "protocol-error" } }]) {
      expect(chatTurnFailed({ ...done, messages: [prompt, { ...background, ...other }] })).toBe(false);
    }
    expect(chatTurnFailed({ ...done, messages: [{ ...prompt, id: "old" }, background, prompt] })).toBe(false);
    expect(chatTurnFailed({ ...done, turnFailed: true, messages: [prompt, notice, { ...answer, turnId: "old" }] })).toBe(true);
    expect(chatTurnFailed({ ...done, messages: [prompt, notice] })).toBe(false);
  });
});

describe("shared transcript and tab activity", () => {
  it.each([["claude", "local_bash"], ["opencode", "opencode_shell"]])("counts a surviving %s command for quit and updates after Stop", (agentId, taskType) => {
    const slot = { ...waiting, agentId, cwd: "/personal/project", lastStopReason: "cancelled" as const, waitingForBackgroundTasks: false,
      backgroundTasks: [{ ...waiting.backgroundTasks[0]!, command: "npm run dev", taskType }] };
    expect(agentSessionHasActiveWork(slot, null)).toBe(true);
    expect(anyAgentHasActiveWork({ sessions: { chat: slot }, pendingLocalTurns: {} })).toBe(true);
    expect(agentActivity(slot)).toBeNull();
    expect(agentExecutionActivity({ ...slot, backgroundTasks: [] })).toBeNull();
  });

  it("rests the transcript after a reply while keeping a dev server live for workspace safety", () => {
    const slot = { ...waiting, cwd: "/personal/project", backgroundTasks: [
      { ...waiting.backgroundTasks[0]!, taskType: "local_bash", name: "Dev server", command: "npm run dev" },
    ] };

    expect(agentActivity(slot)).toBeNull();
    expect(agentExecutionActivity(slot)).toBe("waiting");
  });

  it("keeps a scheduled wake-up visible while ordinary Local follow-ups can run", () => {
    const slot = { ...waiting, cwd: "/personal/project", backgroundTasks: [
      { ...waiting.backgroundTasks[0]!, taskType: "scheduled_wakeup", name: "Check deployment" },
    ] };

    expect(agentActivity(slot)).toBe("waiting");
    expect(backgroundBlocksPrompt(slot)).toBe(false);
  });

  it.each(["codex", "claude", "cursor"])("does not call an unaccepted cloud %s send a running turn", agentId => {
    const pending = { ...BLANK, agentId, status: "streaming" as const, cloudPromptPending: true,
      cwd: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222" };
    expect(agentActivity(pending, "submitted")).toBeNull();
    expect(chatAgentActivity(pending, "submitted")).toBeNull();
    expect(workingActivity(pending, "submitted")).toBeNull();
    expect(chatWorkingActivity(pending, "submitted")).toBeNull();
    expect(agentActivity({ ...pending, cloudPromptPending: false }, "submitted")).toBe("running");
    for (const cwd of ["/personal/project", "/organization/project"])
      expect(chatWorkingActivity({ ...pending, cwd }, "submitted")).toBe("running");
  });

  it("keeps Claude waiting visible in shared cloud and resumes on parent work after the task set clears", () => {
    const cloud = { ...waiting, cwd: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222" };
    expect(agentActivity(cloud)).toBe("waiting");
    expect(
      agentActivity({
        ...waiting,
        backgroundTasks: [],
        backgroundActivity: { state: "running", startedAt: 100 },
      }),
    ).toBe("running");
    expect(agentActivity({ ...waiting, backgroundTasks: [] })).toBeNull();
    expect(
      agentActivity({ ...waiting, lastStopReason: "cancelled" }),
    ).toBeNull();
  });
  it("lets current foreground work win over a waiting task in the same chat or workspace", () => {
    expect(agentActivity(waiting, "pending-user")).toBe("running");
    expect(
      agentActivity({
        ...waiting,
        status: "streaming",
        backgroundActivity: { state: "running", startedAt: 100 },
      }),
    ).toBe("running");
    expect(combinedAgentActivity(["waiting", "running"])).toBe("running");
    expect(combinedAgentActivity([null, "waiting"])).toBe("waiting");
  });
  it("uses native parent idleness while the SDK withholds the terminal result", () => {
    expect(agentActivity({ ...waiting, status: "streaming" })).toBe("waiting");
    expect(
      agentActivity({ ...waiting, status: "streaming" }, "new-prompt"),
    ).toBe("running");
  });
  it("rests when the parent is idle and only ambient tasks remain before Result", () => {
    const idle = { ...waiting, status: "streaming" as const, backgroundTasks: [], waitingForBackgroundTasks: false };
    expect(agentActivity(idle)).toBeNull();
    expect(chatWorkingActivity(idle)).toBeNull();
    expect(workingActivity(idle)).toBeNull();
    expect(agentActivity(idle, "new-prompt")).toBe("running");
    expect(agentActivity({ ...idle, backgroundActivity: { state: "running", startedAt: 100 } })).toBe("running");
    expect(agentActivity({ ...idle, workflows: [{
      taskId: "workflow", name: "Review", status: "running", phases: [], startedAt: 100, updatedAt: 200,
    }] })).toBe("running");
    for (const agentId of ["codex", "cursor"]) {
      expect(agentActivity({ ...idle, agentId })).toBe("running");
    }
  });
  it("does not invent Claude-style background continuation for Codex or Cursor", () => {
    for (const agentId of ["codex", "cursor"]) {
      expect(agentActivity({ ...waiting, agentId })).toBeNull();
      expect(agentExecutionActivity({ ...waiting, agentId })).toBe("running");
      expect(chatAgentActivity({ ...waiting, agentId })).toBeNull();
      expect(
        agentActivity({
          ...waiting,
          agentId,
          backgroundTasks: [],
          backgroundActivity: { state: "running", startedAt: 100 },
        }),
      ).toBeNull();
    }
  });
});

describe("a turn parked on the user", () => {
  const streaming = { ...BLANK, status: "streaming" as const, agentId: "claude" };
  const ask = (blocking: boolean) => ({
    questionId: blocking ? "blocking" : "optional",
    request: { blocking, questions: [] },
  });
  const gate = (title: string, rawInput: unknown = {}) => ({
    permissionId: "gate",
    agentId: "claude",
    request: { toolCall: { toolCallId: "tool", title, rawInput }, options: [] },
  });
  const slot = (overrides: object) => ({ ...streaming, ...overrides }) as unknown as AgentSessionState;
  const blockingAsk = slot({ pendingQuestions: [ask(true)] });
  const optionalAsk = slot({ pendingQuestions: [ask(false)] });
  const permission = slot({ pendingPermission: gate("Bash") });
  const planReview = slot({ pendingPermission: gate("ExitPlanMode", { plan: "Ship it" }) });

  it("rests while a blocking question, a permission or a plan review waits for an answer", () => {
    for (const slot of [blockingAsk, permission, planReview]) {
      expect(parkedOnUser(slot)).toBe(true);
      expect(workingActivity(slot)).toBeNull();
      expect(chatWorkingActivity(slot)).toBeNull();
      // The turn itself is still in flight.
      expect(agentActivity(slot)).toBe("running");
    }
    expect(workingActivity(blockingAsk, "pending-user")).toBeNull();
  });

  it("keeps working beside a question the agent doesn't wait for", () => {
    expect(parkedOnUser(optionalAsk)).toBe(false);
    expect(workingActivity(optionalAsk)).toBe("running");
    expect(chatWorkingActivity({ ...optionalAsk, agentId: "codex" })).toBe("running");
  });

  it("keeps working while a multi-agent workflow runs beside the ask", () => {
    const workflow = (status: string) => slot({ pendingQuestions: [ask(true)], workflows: [{ status }] });
    expect(parkedOnUser(workflow("running"))).toBe(false);
    expect(workingActivity(workflow("running"))).toBe("running");
    expect(parkedOnUser(workflow("paused"))).toBe(true);
  });

  it("changes nothing without an ask", () => {
    expect(parkedOnUser(streaming)).toBe(false);
    expect(parkedOnUser(undefined)).toBe(false);
    expect(workingActivity(streaming)).toBe("running");
    expect(workingActivity(undefined)).toBeNull();
    // A workspace whose other chat still works keeps working.
    expect(combinedAgentActivity([workingActivity(blockingAsk), workingActivity(streaming)])).toBe("running");
  });
});

describe("the question and plan marks", () => {
  const streaming = { ...BLANK, status: "streaming" as const, agentId: "codex" };
  const ask = (blocking: boolean) => ({ questionId: String(blocking), request: { blocking, questions: [] } });
  const plan = {
    permissionId: "plan",
    agentId: "claude",
    request: { toolCall: { toolCallId: "t", title: "ExitPlanMode", rawInput: { plan: "Ship it" } }, options: [] },
  };

  it("mark a question the agent keeps working beside, not only one it waits for", () => {
    expect(awaitingKindOfSlot({ ...streaming, pendingQuestions: [ask(false)] } as never)).toBe("input");
    expect(awaitingKindOfSlot({ ...streaming, pendingQuestions: [ask(true)] } as never)).toBe("input");
    expect(awaitingKindOfSlot(streaming as never)).toBeNull();
  });

  it("let a plan review outrank an optional question, but not a blocking one", () => {
    expect(awaitingKindOfSlot({ ...streaming, pendingPermission: plan, pendingQuestions: [ask(false)] } as never)).toBe("plan");
    expect(awaitingKindOfSlot({ ...streaming, pendingPermission: plan, pendingQuestions: [ask(true)] } as never)).toBe("input");
  });
});

describe("a chat tab the moment its message is sent", () => {
  it("works for every agent while this renderer's send is in flight", () => {
    for (const agentId of ["claude", "codex", "cursor"]) {
      // The first send in a new chat waits for its session: still working.
      const warming = { ...BLANK, agentId, status: "warming" as const };
      expect(chatAgentActivity(warming, "user-turn")).toBe("running");
      expect(chatWorkingActivity(warming, "user-turn")).toBe("running");
      expect(chatAgentActivity({ ...BLANK, agentId, status: "ready" as const }, "user-turn")).toBe("running");
    }
  });

  it("keeps Codex and Cursor foreground-only without a send in flight", () => {
    for (const agentId of ["codex", "cursor"]) {
      expect(chatAgentActivity({ ...BLANK, agentId, status: "warming" as const })).toBeNull();
      expect(
        chatAgentActivity({
          ...BLANK,
          agentId,
          status: "ready" as const,
          backgroundTasks: [{ taskId: "t", name: "dev server", startedAt: 1, updatedAt: 1 }],
        }),
      ).toBeNull();
    }
  });
});

// R13-10: a stopped cloud row stays working while this Mac still holds a send for one of its chats.
describe("cloudSendInFlight", () => {
  const cloud = { ...BLANK, cwd: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222" };
  it("holds a cloud send in flight, waiting for acceptance or for the workspace to start", () => {
    expect(cloudSendInFlight(cloud)).toBe(false);
    expect(cloudSendInFlight(cloud, "turn")).toBe(true);
    expect(cloudSendInFlight({ ...cloud, cloudPromptPending: true })).toBe(true);
    expect(cloudSendInFlight({ ...cloud, cloudSendWait: { state: "waiting", phase: "starting-workspace" } })).toBe(true);
    expect(cloudSendInFlight({ ...cloud, cloudSendWait: { state: "failed" } })).toBe(false);
  });
  it("is never true for a Local chat or a missing session", () => {
    expect(cloudSendInFlight(undefined, "turn")).toBe(false);
    expect(cloudSendInFlight({ ...BLANK, cwd: "/repo", cloudPromptPending: true }, "turn")).toBe(false);
  });
});

describe("a chat compacting its context", () => {
  const compaction = (status: "pending" | "in_progress" | "completed" | "failed", trigger = "auto") => ({
    id: `compact-${status}`, kind: "tool" as const, toolCallId: `compact-${status}`, title: "Compacting..",
    toolKind: "compaction", status, rawInput: { trigger },
  });
  const text = { id: "reply", kind: "text" as const, role: "agent" as const, text: "Done." };
  const chat = (status: AgentSessionState["status"], messages: unknown[]) =>
    ({ ...BLANK, agentId: "codex", status, messages }) as unknown as AgentSessionState;

  it("follows the latest compaction row, during a turn or from Compact now outside one", () => {
    expect(chatCompacting(chat("streaming", [text, compaction("in_progress")]))).toBe(true);
    expect(chatCompacting(chat("ready", [compaction("pending", "manual")]))).toBe(true);
    expect(chatCompacting(chat("streaming", [compaction("in_progress"), text]))).toBe(true);
    expect(chatCompacting(chat("streaming", [compaction("completed"), text]))).toBe(false);
    expect(chatCompacting(chat("ready", [compaction("in_progress"), compaction("failed")]))).toBe(false);
    expect(chatCompacting(chat("streaming", [text]))).toBe(false);
    expect(chatCompacting(undefined)).toBe(false);
  });

  it("ignores a running row left behind by a chat with no live agent", () => {
    for (const status of ["idle", "failed", "auth-required"] as const)
      expect(chatCompacting(chat(status, [compaction("in_progress")]))).toBe(false);
  });

  it("reads a replaced message list again", () => {
    const running = chat("streaming", [compaction("in_progress")]);
    expect(chatCompacting(running)).toBe(true);
    expect(chatCompacting({ ...running, messages: [compaction("completed")] } as unknown as AgentSessionState)).toBe(false);
  });
});
