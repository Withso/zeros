// Send now while Claude waits for a command or a helper: Claude reads a message
// only between two steps, so what holds up the turn goes to the background and
// reports there. This Mac's adapter and the cloud worker's driver share it.
import type { SessionNotification } from "./agent-events";

/** For Claude, whoever sent the message: a person, or a program through the API. */
export const CLAUDE_MOVED_NOTE = "Zeros moved this to the background so that you can read a message that just arrived. " +
  "Nobody asked for it to run in the background. It is still running, and you will be told when it ends. " +
  "Wait for its result before any step that needs it.";
/** How long Zeros asks again for one call that Claude Code won't move yet. */
export const CLAUDE_MOVE_WINDOW_MS = 15_000;
const MOVE_AGAIN_MS = 1_000;

/** The tools whose calls Claude Code can move, for the hook that carries the note. */
export const CLAUDE_MOVABLE_TOOLS = "^(Bash|PowerShell|Agent|Task)$";

/** The live query's own control. Programs without it keep the message waiting, as before. */
interface MovableQuery { backgroundTasks?(toolUseId: string): Promise<boolean> }
/** A root call that is still running. Claude Code can move it once it has a task. */
interface Call { taskId?: string; until: number; again: number }

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** What a moved command printed until then. Its result tells the model that "the user" moved it, and where its output
 * file is; the chat shows neither. Undefined for every other call, so a command that prints such words keeps them. */
export function claudeMovedCommandOutput(result: unknown): string | undefined {
  const { backgroundedByUser, stdout, stderr } = record(result);
  return backgroundedByUser === true ? [stdout, stderr].filter(text => typeof text === "string" && text).join("\n") : undefined;
}

/** One per Claude process. Moves only while a Send now message is unread, and
 * only the calls this turn waits for: never a helper's own calls, never work
 * already in the background, and nothing while the person is being asked. */
export class ClaudeSendNow {
  private readonly unread = new Set<string>();
  private readonly calls = new Map<string, Call>();
  /** Tasks moved, or being moved, for messages that Claude has not read. */
  private readonly moved = new Map<string, Set<string>>();
  private readonly notes = new Set<string>();
  private readonly heldRows = new Set<string>();
  private readonly held: SessionNotification[] = [];
  private asking = 0;
  private moving = false;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly query: () => MovableQuery | null | undefined, private readonly show: (event: SessionNotification) => void = () => {}) {}

  /** A Send now message went to Claude. */
  sent(messageId: string): void {
    if (this.closed) return;
    this.unread.add(messageId);
    this.renew();
  }

  /** Claude read the message, or it went back or got lost. What was moved for it is ordinary background work now. */
  settled(messageId: string): void {
    this.unread.delete(messageId);
    for (const [taskId, messages] of this.moved) if (messages.has(messageId)) this.moved.delete(taskId);
    if (!this.unread.size) this.pause();
  }

  /** Every native frame, in order. */
  observe(value: unknown): void {
    const frame = record(value);
    if ((frame.type === "assistant" || frame.type === "stream_event") && !frame.parent_tool_use_id && !frame.agent_id) this.release();
    if (this.closed) return;
    if (frame.type === "system") {
      if (frame.subtype === "task_started") this.started(frame);
      return;
    }
    if (frame.parent_tool_use_id || frame.agent_id) return;
    if (frame.type === "result") { this.calls.clear(); this.notes.clear(); this.pause(); this.release(); return; }
    const content = record(frame.message).content;
    for (const item of Array.isArray(content) ? content : []) {
      const block = record(item);
      if (frame.type === "assistant" && block.type === "tool_use" && typeof block.id === "string") {
        if (record(block.input).run_in_background !== true) this.calls.set(block.id, { until: 0, again: 0 });
      } else if (frame.type === "user" && block.type === "tool_result" && typeof block.tool_use_id === "string") this.calls.delete(block.tool_use_id);
    }
  }

  /** Whether an event waits here for Claude's next words. A moved command's row belongs below the message that moved it,
   * and that message is recorded only once Claude has read it. */
  holds(event: SessionNotification): boolean {
    const update = event.update;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return false;
    const taskId = update.sessionUpdate === "tool_call" && update.kind === "background_task" ? record(update.rawInput).taskId : undefined;
    if (!this.heldRows.has(update.toolCallId) && !(typeof taskId === "string" && this.moved.has(taskId))) return false;
    this.heldRows.add(update.toolCallId); this.held.push(event);
    return true;
  }

  /** Wraps a callback that waits for the person: moving would not bring Claude to the message then. */
  whileAsking<A extends unknown[], T>(ask: (...args: A) => Promise<T>): (...args: A) => Promise<T> {
    return async (...args) => {
      this.asking++;
      try { return await ask(...args); }
      finally { if (--this.asking === 0) this.renew(); }
    };
  }

  /** The PostToolUse hook's answer: the note, once, for a call that Zeros really moved. */
  note(value: unknown): { hookSpecificOutput?: { hookEventName: "PostToolUse"; additionalContext: string } } {
    const hook = record(value), response = record(hook.tool_response);
    if (hook.hook_event_name !== "PostToolUse" || typeof hook.tool_use_id !== "string" || !this.notes.delete(hook.tool_use_id) ||
        response.backgroundedByUser !== true && response.status !== "async_launched") return {};
    return { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: CLAUDE_MOVED_NOTE } };
  }

  /** The person pressed Stop. Returns the tasks that have to end with the turn: an interrupt ends only what is in the foreground. */
  stopped(): string[] {
    const tasks = [...this.moved.keys()];
    this.unread.clear(); this.moved.clear(); this.calls.clear(); this.notes.clear(); this.pause(); this.release();
    return tasks;
  }

  /** The process is gone. */
  close(): void { this.closed = true; this.stopped(); }

  private started(frame: Record<string, unknown>): void {
    const call = typeof frame.tool_use_id === "string" ? this.calls.get(frame.tool_use_id) : undefined;
    if (!call || typeof frame.task_id !== "string" || frame.parent_task_id) return;
    if (frame.is_backgrounded === true) { this.calls.delete(frame.tool_use_id as string); return; }
    call.taskId = frame.task_id;
    call.until = Date.now() + CLAUDE_MOVE_WINDOW_MS;
    void this.move();
  }

  private release(): void {
    this.heldRows.clear();
    for (const event of this.held.splice(0)) this.show(event);
  }

  private renew(): void {
    for (const call of this.calls.values()) call.until = Date.now() + CLAUDE_MOVE_WINDOW_MS;
    void this.move();
  }

  private pause(): void { clearTimeout(this.timer); this.timer = undefined; }

  private get wanted(): boolean { return !this.closed && this.unread.size > 0 && this.asking === 0; }

  /** One request at a time, however many messages wait. */
  private async move(): Promise<void> {
    if (this.moving) return;
    this.pause(); this.moving = true;
    try {
      while (this.wanted) {
        const now = Date.now(), open = [...this.calls].filter(([, call]) => call.taskId && now < call.until);
        const next = open.find(([, call]) => call.again <= now);
        if (!next) {
          if (open.length) {
            this.timer = setTimeout(() => { void this.move(); }, Math.min(...open.map(([, call]) => call.again)) - now);
            this.timer.unref?.();
          }
          return;
        }
        await this.moveCall(next[0], next[1]);
      }
    } finally { this.moving = false; }
  }

  private async moveCall(id: string, call: Call): Promise<void> {
    const query = this.query(), taskId = call.taskId!;
    call.again = Date.now() + MOVE_AGAIN_MS;
    this.moved.set(taskId, new Set(this.unread)); this.notes.add(id);
    // A program without the control, or with background work switched off, says so once.
    try { if (await query?.backgroundTasks?.(id) === true) { this.calls.delete(id); return; } }
    catch { this.closed = true; }
    if (!query?.backgroundTasks) this.closed = true;
    this.moved.delete(taskId); this.notes.delete(id);
  }
}
