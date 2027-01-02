// What Claude planned to start by itself, and what Stop ended of it. Claude has
// no request that ends a planned prompt: an interrupt leaves it, and a repeating
// one is back after the conversation resumes. So a stopped one is refused when
// it comes due.

/** The tools with which Claude plans, for the hook that hears of it. */
export const CLAUDE_PLANNING_TOOLS = "^(CronCreate|ScheduleWakeup)$";
export type ClaudeWakeupSource = "loop_wakeup" | "schedule_wakeup";

/** Claude Code allows 50 jobs at a time. */
const MAX_STOPPED = 200;
interface Cron { id: string; prompt: string; loop?: boolean }

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const wakeupSource = (value: unknown): value is ClaudeWakeupSource => value === "loop_wakeup" || value === "schedule_wakeup";

/** Claude shortens a long prompt in its list, never in the prompt that comes due. */
function samePrompt(listed: string, due: string): boolean {
  const cut = /^([\s\S]*)… \[\+\d+ chars\]$/.exec(listed);
  return cut ? due.trim().startsWith(cut[1]!.trim()) : due.trim() === listed.trim();
}

/** One per chat. It outlives a Claude process, as the repeating prompts do. */
export class ClaudeWakeups {
  private crons = new Map<string, Cron>();
  private readonly stopped: Set<string>;
  private readonly told: Set<string>;
  private unsaved = false;
  /** Planned after the last Stop. Undefined until there was one. */
  private since?: Set<string>;
  /** ScheduleWakeup has one wake-up at a time, and a new one replaces it. */
  private loopStopped = false;
  /** The wake-up Claude is reading now. */
  private due?: { source: ClaudeWakeupSource; refused?: boolean };

  constructor(stopped: readonly string[] = []) {
    this.stopped = new Set(stopped);
    this.told = new Set(stopped);
  }

  /** What to refuse when this conversation resumes, when that has changed. */
  changed(): string[] | undefined {
    if (!this.unsaved) return undefined;
    this.unsaved = false;
    return [...this.stopped];
  }

  /** Every native frame, in order. Claude names a wake-up here, before its prompt hook runs.
   * True for what it says about a refused one, which is neither an answer nor news. */
  observe(value: unknown): boolean {
    const frame = record(value);
    if (frame.parent_tool_use_id || frame.agent_id) return false;
    if (frame.type === "command_lifecycle") {
      if (frame.state === "started") this.due = wakeupSource(frame.wakeup_source) ? { source: frame.wakeup_source } : undefined;
      else if (frame.state === "completed") this.due = undefined;
      return false;
    }
    return this.due?.refused === true && (frame.type === "result" || (frame.type === "system" && frame.subtype === "informational"));
  }

  /** The wake-up behind a prompt hook, or undefined for a message. */
  async source(hookSource: unknown): Promise<ClaudeWakeupSource | undefined> {
    if (wakeupSource(hookSource)) return hookSource;
    // A hook can overtake the frames that came before it.
    await new Promise<void>(resolve => { setImmediate(resolve); });
    return this.due?.source;
  }

  /** Claude planned a prompt. */
  planned(tool: string, input: unknown, response: unknown): void {
    if (tool === "ScheduleWakeup") {
      if (record(input).stop === true) return;
      this.loopStopped = false;
      for (const [id, cron] of this.crons) if (cron.loop) this.crons.delete(id);
      return;
    }
    const { id } = record(response), { prompt } = record(input);
    if (typeof id !== "string" || !id || typeof prompt !== "string") return;
    this.since?.add(id);
    this.crons.set(id, { id, prompt });
  }

  /** Claude's own list after a turn. Returns what of it still runs. */
  list<T extends { id: string; prompt?: string }>(crons: readonly T[]): T[] {
    this.crons = new Map();
    return crons.filter(cron => {
      const loop = (cron as { loop?: unknown }).loop === true;
      this.crons.set(cron.id, { id: cron.id, prompt: cron.prompt ?? "", loop });
      // Claude may have planned it in the very turn that was stopped.
      if (loop ? this.loopStopped : this.since && !this.since.has(cron.id)) this.end(cron.id);
      return !this.stopped.has(cron.id);
    });
  }

  /** Stop: of one planned prompt, or of everything planned until now. */
  stop(id?: string): void {
    if (id !== undefined) {
      if (this.crons.get(id)?.loop) this.loopStopped = true;
      this.end(id);
      return;
    }
    this.loopStopped = true;
    this.since = new Set();
    for (const known of this.crons.keys()) this.end(known);
  }

  /** Something stopped can still come due. */
  get mayRefuse(): boolean {
    return this.since !== undefined || this.stopped.size > 0;
  }

  refuses(source: ClaudeWakeupSource, prompt: string): boolean {
    const refused = source === "loop_wakeup" ? this.loopStopped : this.scheduleStopped(prompt);
    if (this.due) this.due.refused = refused;
    return refused;
  }

  private scheduleStopped(prompt: string): boolean {
    const crons = [...this.crons.values()].filter(cron => !cron.loop);
    const named = crons.filter(cron => samePrompt(cron.prompt, prompt));
    // Claude writes out such a placeholder only when it comes due.
    const due = named.length ? named : crons.filter(cron => cron.prompt.startsWith("<<"));
    return due.length ? due.every(cron => this.stopped.has(cron.id)) : this.since?.size === 0;
  }

  /** For Claude, with the next message: it still sees in its list what was stopped. */
  note(): string | undefined {
    const ids = [...this.crons.keys()].filter(id => this.stopped.has(id) && !this.told.has(id));
    if (!ids.length) return undefined;
    for (const id of ids) this.told.add(id);
    return `The person pressed Stop, which also ended what you had scheduled (${ids.join(", ")}). None of it will run, even if CronList still shows it. ` +
      "To schedule one of these again, delete the old job with CronDelete and create a new one.";
  }

  private end(id: string): void {
    if (this.stopped.has(id)) return;
    this.stopped.add(id);
    this.unsaved = true;
    while (this.stopped.size > MAX_STOPPED) this.stopped.delete(this.stopped.values().next().value!);
  }
}
