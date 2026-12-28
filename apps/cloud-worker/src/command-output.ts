import type { SessionNotification } from "@zeros/protocol/agent-events";

// Each entry holds at most one cumulative snapshot (the mapper caps it at 20,001 characters).
const MAX_COMMANDS = 32;
const OUTPUT_FIELDS = new Set(["sessionUpdate", "toolCallId", "status", "rawOutput", "at"]);

interface Command {
  sent: number;
  pending?: SessionNotification;
  timer?: NodeJS.Timeout;
  due?: number;
}

/** Live delivery only. SessionStore has already folded every provider update. */
export class CommandOutput {
  private readonly commands = new Map<string, Command>();

  constructor(
    private readonly send: (event: SessionNotification) => Promise<void>,
    private readonly enqueue: (work: () => Promise<void>) => void,
  ) {}

  async update(event: SessionNotification): Promise<void> {
    const { update } = event;
    if (update.sessionUpdate !== "tool_call_update" || update.status !== "in_progress" ||
        typeof update.rawOutput !== "string" || !Object.keys(update).every(key => OUTPUT_FIELDS.has(key))) {
      if (this.commands.size) await this.flush();
      if (update.sessionUpdate === "tool_call_update" && (update.status === "completed" || update.status === "failed"))
        this.commands.delete(update.toolCallId);
      if (update.sessionUpdate === "turn_state" && update.state !== "running") this.commands.clear();
      return this.send(event);
    }

    const id = update.toolCallId;
    const command = this.commands.get(id);
    const now = Date.now();
    if (!command) {
      if (this.commands.size >= MAX_COMMANDS) {
        const [oldest, previous] = this.commands.entries().next().value!;
        this.commands.delete(oldest);
        await this.release(previous);
      }
      this.commands.set(id, { sent: Date.now() });
      return this.send(event);
    }

    // Keep the order of the latest snapshots when an intervening event drains them.
    this.commands.delete(id);
    this.commands.set(id, command);
    command.pending = event;
    const due = command.sent + (update.rawOutput.length > 4_000 ? 500 : 100);
    if (due <= now) return this.release(command);
    if (command.due === due) return;
    clearTimeout(command.timer);
    command.due = due;
    const timer = setTimeout(() => this.enqueue(async () => {
      // Another update or Stop may have drained this while it was queued.
      if (command.timer === timer) await this.release(command);
    }), due - now);
    command.timer = timer;
    timer.unref();
  }

  async flush(): Promise<void> {
    await Promise.all([...this.commands.values()].map(command => this.release(command)));
  }

  private async release(command: Command): Promise<void> {
    if (!command.pending) return;
    const event = command.pending;
    clearTimeout(command.timer);
    command.pending = undefined;
    command.timer = undefined;
    command.due = undefined;
    command.sent = Date.now();
    await this.send(event);
  }
}
