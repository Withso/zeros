import type { BackgroundTasksUpdate } from "@zeros/protocol/agent-events";
import { isBackgroundCommand } from "../../../../shared/background-command";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { cloudWorkspaceDocument } from "../../state/cloud-workspace-catalog";
import type { AgentSessionState } from "./use-agent-session";

type BackgroundSlot = Partial<Pick<AgentSessionState,
  "cwd" | "backgroundTasks" | "backgroundActivity" | "waitingForBackgroundTasks" | "workflows"
>>;

function hasActiveBackgroundAgent(slot?: BackgroundSlot): boolean {
  return slot?.backgroundActivity?.state === "running" ||
    slot?.backgroundActivity?.state === "requires_action" ||
    slot?.workflows?.some(workflow => workflow.status === "running") === true;
}

/** Only live shell commands in this chat's current execution count. A waiting
 * reply, subagent, workflow, scheduled wake-up or transcript row is not evidence
 * that a command is still running. */
export function hasRunningBackgroundCommand(slot?: BackgroundSlot): boolean {
  return slot?.backgroundTasks?.some(isBackgroundCommand) ?? false;
}

/** Process ownership remains active for Stop even after the foreground reply. */
export function hasBackgroundAgentWork(
  slot?: BackgroundSlot,
  { forLocalRestart = false } = {},
): boolean {
  return !!slot?.backgroundTasks?.length ||
    slot?.waitingForBackgroundTasks === true ||
    hasActiveBackgroundAgent(slot) ||
    (forLocalRestart && !isCloudWorkspace(slot?.cwd) &&
      slot?.workflows?.some(workflow => workflow.status === "paused") === true);
}

export function backgroundBlocksPrompt(slot?: BackgroundSlot): boolean {
  if (hasActiveBackgroundAgent(slot)) return true;
  const tasks = slot?.backgroundTasks;
  if (!tasks?.length) return slot?.waitingForBackgroundTasks === true;
  if (!isCloudWorkspace(slot?.cwd)) return false;
  // An activated cloud worker keeps the sender's lease while its tasks live.
  const target = parseCloudWorkspaceKey(slot?.cwd);
  const workspace = target && cloudWorkspaceDocument(target);
  return !workspace || workspace.sharing?.teamWriting === true;
}

/** Bounded snapshots received while the renderer is still binding a route.
 * Unlike transcript deltas, these full replacements can safely be replayed. */
export class BackgroundTaskSnapshots {
  private readonly snapshots = new Map<
    string,
    { chatId: string; snapshot: BackgroundTasksUpdate }
  >();

  remember(
    chatId: string,
    executionId: string,
    snapshot: BackgroundTasksUpdate,
  ): void {
    const key = JSON.stringify([chatId, executionId]);
    this.snapshots.delete(key);
    this.snapshots.set(key, { chatId, snapshot });
    if (this.snapshots.size > 64)
      this.snapshots.delete(this.snapshots.keys().next().value!);
  }

  take(chatId: string, executionId: string): BackgroundTasksUpdate | undefined {
    const key = JSON.stringify([chatId, executionId]);
    const snapshot = this.snapshots.get(key)?.snapshot;
    this.snapshots.delete(key);
    return snapshot;
  }

  clearChat(chatId: string): void {
    for (const [key, value] of this.snapshots)
      if (value.chatId === chatId) this.snapshots.delete(key);
  }

  clear(): void {
    this.snapshots.clear();
  }
}

/** Bind this with the execution route so reload never paints a snapshot owned
 * by the previous process. Historical task records are not live evidence. */
export function loadedBackgroundTaskState(
  snapshot?: BackgroundTasksUpdate,
): Pick<
  AgentSessionState,
  | "backgroundTasks"
  | "backgroundActivity"
  | "waitingForBackgroundTasks"
  | "backgroundTasksWaitingSince"
> {
  const tasks = snapshot?.tasks ?? [];
  const waiting = snapshot?.waiting === true && tasks.length > 0;
  return {
    backgroundTasks: tasks,
    backgroundActivity: snapshot?.activity ?? null,
    waitingForBackgroundTasks: waiting,
    backgroundTasksWaitingSince: waiting
      ? (snapshot?.activity?.startedAt ?? tasks[0]?.startedAt ?? null)
      : null,
  };
}
