import type { AgentMessage, AgentSessionState } from "./use-agent-session";
import { agentFamily } from "./model-catalog";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { cloudPresentationRunning, cloudTurnEnding } from "./cloud-turn-presentation";
import { backgroundBlocksPrompt, hasRunningBackgroundCommand } from "./background-task-state";

export type AgentActivity = "running" | "waiting" | null;

/** After partial output a transport failure leaves the session ready for another prompt. */
export function chatTurnFailed(slot: AgentSessionState): boolean {
  return slot.status === "failed" || slot.status === "auth-required" || !!slot.turnFailed ||
    (slot.status === "ready" && !!(slot.failure || slot.error)) || cloudTurnEnding(slot)?.status === "failed";
}

function foregroundTurnRunning(slot: AgentSessionState | undefined): boolean {
  return !!slot && (slot.status === "streaming" ||
    (slot.status === "warming" || slot.status === "reconnecting") &&
    slot.lastStopReason !== "cancelled" && slot.activeTurnStartedAt !== null);
}

/** Codex and Cursor retain their foreground-only chat-tab indicator. Their
 * native background process tracking still participates in workspace safety.
 * A send this renderer has in flight is foreground work for every agent, so a
 * tab starts working the moment its message is sent, even while the session
 * is still warming up. */
export function chatAgentActivity(
  slot: AgentSessionState | undefined,
  pendingLocalTurnId?: string | null,
): AgentActivity {
  const presented = slot && cloudPresentationRunning(slot, pendingLocalTurnId);
  if (presented !== undefined) return presented ? "running" : null;
  if (slot?.cloudStop && isCloudWorkspace(slot.cwd)) return "running";
  if (slot?.cloudPromptPending && isCloudWorkspace(slot.cwd)) return null;
  if (pendingLocalTurnId) return "running";
  return agentFamily(slot?.agentId ?? null) === "claude"
    ? agentActivity(slot, pendingLocalTurnId)
    : foregroundTurnRunning(slot)
      ? "running"
      : null;
}

/** Shared by the transcript and tabs. A settled send and a live Claude
 * continuation are independent; task/child traffic alone is not parent work. */
export function agentActivity(
  slot: AgentSessionState | undefined,
  pendingLocalTurnId?: string | null,
): AgentActivity {
  const presented = slot && cloudPresentationRunning(slot, pendingLocalTurnId);
  if (presented !== undefined) return presented ? "running" : null;
  if (!pendingLocalTurnId && slot?.status === "ready" && slot.backgroundTasks.length > 0 &&
      !slot.cloudStop && !backgroundBlocksPrompt(slot)) {
    // One-shot wake-ups still have a waiting card after the turn settles.
    return slot.waitingForBackgroundTasks &&
      slot.backgroundTasks.some(task => task.taskType === "scheduled_wakeup")
      ? "waiting" : null;
  }
  return agentExecutionActivity(slot, pendingLocalTurnId);
}

/** Safety gates retain native work independently of the cloud feedback clock. */
export function agentExecutionActivity(
  slot: AgentSessionState | undefined,
  pendingLocalTurnId?: string | null,
): AgentActivity {
  if (slot?.cloudStop && isCloudWorkspace(slot.cwd)) return "running";
  if (slot?.cloudPromptPending && isCloudWorkspace(slot.cwd)) return null;
  if (pendingLocalTurnId) return "running";
  if (!slot) return null;
  const claude = agentFamily(slot.agentId) === "claude";
  // Claude can hold the SDK Result while children finish. A native end_turn
  // parks only the parent presentation; the outstanding send stays cancellable.
  if (slot.status === "streaming") {
    // Ambient watchers retain the native process, but an idle parent with no
    // visible work must not keep the transcript or tabs working until Result.
    if (claude && slot.backgroundActivity?.state === "idle" &&
        slot.backgroundTasks.length === 0 &&
        !slot.workflows.some((workflow) => workflow.status === "running")) return null;
    return claude &&
      slot.waitingForBackgroundTasks &&
      slot.backgroundTasks.length > 0 &&
      slot.backgroundActivity?.state === "idle"
      ? "waiting"
      : "running";
  }
  if (slot.lastStopReason === "cancelled") {
    return !isCloudWorkspace(slot.cwd) && (claude || slot.agentId === "opencode") && hasRunningBackgroundCommand(slot)
      ? "running" : null;
  }
  if (
    (slot.status === "warming" || slot.status === "reconnecting") &&
    slot.activeTurnStartedAt !== null
  )
    return "running";
  if (
    claude &&
    slot.backgroundActivity &&
    slot.backgroundActivity.state !== "idle"
  )
    return "running";
  if (slot.workflows.some((workflow) => workflow.status === "running"))
    return "running";
  if (slot.backgroundTasks.length > 0) {
    return claude && slot.waitingForBackgroundTasks ? "waiting" : "running";
  }
  return null;
}

/** True while a chat's turn is parked on the user: a blocking question
 * (Claude's AskUserQuestion, Codex's request_user_input, an MCP form), a
 * permission gate or a plan review waits for an answer, and the turn cannot
 * move until it comes. Codex's async questions don't park: the agent keeps
 * working while they wait. A running multi-agent workflow keeps the session
 * working beside the ask. Cursor asks only through permission gates.
 * `askedForComputer`: one of the person's computers asks about its work (askingChats). */
export function parkedOnUser(slot: AgentSessionState | undefined, askedForComputer = false): boolean {
  if (!slot) return false;
  const asking =
    askedForComputer ||
    slot.pendingPermission !== null ||
    slot.pendingQuestions.some((entry) => entry.request.blocking);
  if (!asking) return false;
  return !slot.workflows.some((workflow) => workflow.status === "running");
}

/** A send this Mac still holds for a cloud chat: in flight from this renderer, waiting to be accepted, or waiting
 * for its workspace to start. A stopping or stopped machine stays working on the row while it waits. */
export function cloudSendInFlight(
  slot: AgentSessionState | undefined,
  pendingLocalTurnId?: string | null,
): boolean {
  if (!slot || !isCloudWorkspace(slot.cwd)) return false;
  return !!pendingLocalTurnId || !!slot.cloudPromptPending || slot.cloudSendWait?.state === "waiting";
}

/** The activity a workspace's square shows: the chat's agent activity, at
 * rest while its turn is parked on the user. */
export function workingActivity(
  slot: AgentSessionState | undefined,
  pendingLocalTurnId?: string | null,
  askedForComputer = false,
): AgentActivity {
  return parkedOnUser(slot, askedForComputer) ? null : agentActivity(slot, pendingLocalTurnId);
}

/** The chat-tab variant of {@link workingActivity}. */
export function chatWorkingActivity(
  slot: AgentSessionState | undefined,
  pendingLocalTurnId?: string | null,
  askedForComputer = false,
): AgentActivity {
  return parkedOnUser(slot, askedForComputer) ? null : chatAgentActivity(slot, pendingLocalTurnId);
}

// Message lists are replaced, never edited, so one scan per list answers every
// row selector that reads it until the chat changes.
const latestCompactionRunning = new WeakMap<readonly AgentMessage[], boolean>();

/** Whether the chat's latest compaction row is still running, inside a turn or
 *  from Compact now outside one. A chat with no live agent (failed, signed
 *  out, never bound) has nothing compacting, whatever its last row says. */
export function chatCompacting(slot: AgentSessionState | undefined): boolean {
  if (!slot || slot.status === "idle" || slot.status === "failed" || slot.status === "auth-required") return false;
  const messages = slot.messages;
  let running = latestCompactionRunning.get(messages);
  if (running === undefined) {
    running = false;
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]!;
      if (message.kind !== "tool" || message.toolKind !== "compaction") continue;
      running = message.status === "pending" || message.status === "in_progress";
      break;
    }
    latestCompactionRunning.set(messages, running);
  }
  return running;
}

export function combinedAgentActivity(
  activities: Iterable<AgentActivity>,
): AgentActivity {
  let result: AgentActivity = null;
  for (const activity of activities) {
    if (activity === "running") return activity;
    if (activity === "waiting") result = activity;
  }
  return result;
}
