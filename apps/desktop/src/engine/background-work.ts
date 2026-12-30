import type { BackgroundTasksUpdate } from "@zeros/protocol/agent-events";

/** Periods that are remembered. */
const KEPT = 1_000;

interface Period {
  workspaceId: string | null;
  since: number;
}

/** Waiting is no work: Claude's process stays `idle` until the next message or the wake-up it set, and runs from there. */
const isWork = ({ tasks, activity }: Pick<BackgroundTasksUpdate, "tasks" | "activity">): boolean =>
  tasks.some((task) => task.taskType !== "scheduled_wakeup") || (activity != null && activity.state !== "idle");

/** When the agents of each workspace went on outside their turns. Known until the engine ends. */
export class BackgroundWork {
  private readonly running = new Map<string, Period>();
  private readonly past: (Period & { until: number })[] = [];

  reported(executionId: string, update: Pick<BackgroundTasksUpdate, "tasks" | "activity">, workspaceOf: (executionId: string) => string | null): void {
    if (!isWork(update)) this.ended(executionId);
    else if (!this.running.has(executionId)) this.running.set(executionId, { workspaceId: workspaceOf(executionId), since: Date.now() });
  }

  /** The work, or the process it ran in, is over. */
  ended(executionId: string): void {
    const period = this.running.get(executionId);
    if (!period) return;
    this.running.delete(executionId);
    this.past.push({ ...period, until: Date.now() });
    if (this.past.length > KEPT) this.past.shift();
  }

  /** Whether an agent of this workspace works now, or did at some moment between the two times. */
  ranDuring(workspaceId: string, since: number, through: number): boolean {
    return [...this.running.values()].some((period) => period.workspaceId === workspaceId) ||
      this.past.some((period) => period.workspaceId === workspaceId && period.since <= through && period.until >= since);
  }
}
