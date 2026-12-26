import type { BackgroundTask, SessionUpdate } from "@zeros/protocol/agent-events";
import type { RemoteCompaction } from "@zeros/protocol/remote-chat-agent";
import { redactLogSecrets } from "@zeros/protocol/scrub";
import type { HostSessionGateway, HostSessionTripwire } from "./agent-sessions";
import type { SessionCommand } from "./operation-params";

type Sender = { controllerId?: string; turnId: string; authorize: () => boolean };
type Task = { sender: Sender; startedAt: number; stopped?: boolean };

/** An agent that never says how its compaction ended holds nobody up for longer. */
const COMPACTION_MS = 10 * 60_000;

export class SessionCommands {
  private last?: Sender;
  /** After its last turn. One for each turn. */
  compaction: RemoteCompaction | null = null;
  /** The step by which the agent reports it. */
  private compactionStep?: string;
  private compactionLimit?: ReturnType<typeof setTimeout>;
  private shared = false;
  private tasks = new Map<string, Task>();
  private readonly seen = new Set<string>();

  /** `compactionMoved`: it began, or it is over. */
  constructor(private readonly compactionMoved: (lastTurnId: string) => void = () => {}) {}

  begin(sender: Sender) {
    if (this.last && this.last.controllerId !== sender.controllerId) this.shared = true;
    this.last = sender;
    this.compaction = null;
  }

  get compacting(): boolean { return this.compaction === "running"; }

  /** An agent takes the request at once, and reports by a step without a turn how it goes. */
  reported(update: SessionUpdate): void {
    if (!this.compacting || (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")) return;
    if (update.kind === "compaction") this.compactionStep ??= update.toolCallId;
    if (update.toolCallId !== this.compactionStep) return;
    if (update.status === "completed") this.compactionOver("done");
    else if (update.status === "failed") this.compactionOver("failed");
  }

  /** The agent says how full its context is, which it does last. */
  filled(): void { if (this.compaction && !this.compacting) this.compactionMoved(this.last!.turnId); }

  compactionOver(ended: Exclude<RemoteCompaction, "running">): void {
    if (!this.compacting) return;
    clearTimeout(this.compactionLimit);
    this.compactionStep = undefined;
    this.compaction = ended;
    this.compactionMoved(this.last!.turnId);
  }

  /** Whether whoever sent its last turn may still run it: what that turn left running has no other right to go on. `before`: until its first turn. */
  allowed(before = () => true): boolean { return this.last ? this.last.authorize() : before(); }

  /** The turn that this device may compact after, or null. The same rule as `run`. */
  compactable(controllerId: string): string | null {
    const { last } = this;
    return last && !this.compaction && last.controllerId === controllerId && last.authorize() ? last.turnId : null;
  }

  // Provider updates replace the entire list, including tasks that outlive their turn.
  // A reused id cannot prove which incarnation the caller saw.
  observe(tasks: readonly BackgroundTask[], active?: string, reported?: string) {
    // Once two senders have used the session, an untagged first sighting cannot identify its owner.
    const sender = this.last && this.last.turnId === active && (!this.shared || reported === active) ? this.last : undefined;
    const next = new Map<string, Task>();
    for (const { taskId, startedAt } of tasks) {
      if (taskId.length > 256) continue;
      if (next.has(taskId)) {
        next.delete(taskId);
        continue;
      }
      const known = this.tasks.get(taskId);
      if (known?.startedAt === startedAt) next.set(taskId, known);
      if (this.seen.has(taskId) || this.seen.size >= 512) continue;
      this.seen.add(taskId);
      if (sender) next.set(taskId, { sender, startedAt });
    }
    this.tasks = next;
  }

  async run(gateway: HostSessionGateway, provider: string, sessionId: string, controllerId: string, command: SessionCommand,
    idle: boolean, current: () => boolean, tripwire?: HostSessionTripwire) {
    const owns = (sender?: Sender) => sender?.controllerId === controllerId && sender.turnId === command.params.turnId &&
      current() && sender.authorize();
    if (command.operation === "AGENT_COMPACT") {
      if (!gateway.compactContext || !idle || this.compaction || !owns(this.last)) return null;
      this.compaction = "running";
      this.compactionLimit = setTimeout(() => this.compactionOver("failed"), COMPACTION_MS);
      this.compactionLimit.unref?.();
      this.compactionMoved(this.last!.turnId);
      try {
        await gateway.compactContext(provider, sessionId);
        return { ...command.params, started: true as const };
      } catch (error) {
        this.compactionOver("failed");
        throw error;
      }
    }

    const { taskId, turnId } = command.params;
    const task = this.tasks.get(taskId);
    if (!task || task.stopped || !owns(task.sender)) return null;
    if (command.operation === "AGENT_STOP_BACKGROUND_TASK") {
      if (!gateway.stopBackgroundTask) return null;
      task.stopped = true;
      await gateway.stopBackgroundTask(provider, sessionId, taskId);
      return { ...command.params, stopped: true as const };
    }

    const tail = await gateway.readBackgroundTaskOutput?.(provider, sessionId, taskId);
    if (!tail || tail.taskId !== taskId || typeof tail.output !== "string" || tail.output.length > 262144) return null;
    tripwire?.refresh(true);
    await tripwire?.settled?.();
    if (task.stopped || this.tasks.get(taskId) !== task || !owns(task.sender)) return null;
    const match = tripwire?.scan(tail.output);
    if (match) {
      tripwire?.matched(match, turnId);
      return null;
    }
    const clean = redactLogSecrets(tail.output);
    const output = clean.slice(-8192).replace(/^[\uDC00-\uDFFF]/, "");
    return { ...command.params, output, totalBytes: tail.totalBytes, truncated: tail.truncated || output.length < clean.length };
  }
}
