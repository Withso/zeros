// What Claude planned to start by itself, and what Stop ended of it. Claude has
// no request that ends a planned prompt: an interrupt leaves it, and a repeating
// one is back after the conversation resumes. So a stopped one is refused when
// it comes due.

/** The tools with which Claude plans, for the hook that hears of it. */
export const CLAUDE_PLANNING_TOOLS = "^(CronCreate|ScheduleWakeup)$";
export type ClaudeWakeupSource = "loop_wakeup" | "schedule_wakeup";

/** Claude Code allows 50 jobs at a time. */
const MAX_STOPPED = 200;
/** As much of a stopped prompt as Claude needs to recognize it. */
const MAX_NAMED = 500;
interface Cron { id: string; prompt: string; loop?: boolean; durable?: boolean }
/** One job of a prompt that came due. Without the job for lines that fit none. */
interface Part { text: string; crons: Cron[] }

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const wakeupSource = (value: unknown): value is ClaudeWakeupSource => value === "loop_wakeup" || value === "schedule_wakeup";

/** Claude writes out such a placeholder only when it comes due. */
const placeholder = (cron: Cron) => cron.prompt.startsWith("<<");

/** Claude shortens a long prompt in its list and says by how much, never in the prompt that comes due. */
function listed(cron: Cron) {
  const cut = /… \[\+(\d+) chars\]$/.exec(cron.prompt), start = cut ? cron.prompt.slice(0, cut.index) : cron.prompt;
  return { cron, start, length: start.length + Number(cut?.[1] ?? 0) };
}

/** Jobs that come due together arrive as one prompt, one below the other. Claude
 * names none of them, and a prompt can have several lines itself: so this is the
 * split that leaves the fewest lines without a known job. */
function dueParts(due: string, crons: readonly Cron[]): Part[] {
  const known = crons.filter(cron => cron.prompt).map(listed), written = crons.filter(placeholder);
  const at = (from: number) => known.filter(({ start, length }) => due.startsWith(start, from) &&
    (from + length === due.length || due[from + length] === "\n"));
  const ends = [...due.matchAll(/\n|$/g)].map(({ index }) => index);
  // From the last line up: how many lines fit nothing from here on, and where this part ends.
  const best = new Map([[due.length + 1, { unknown: 0, end: 0, fits: false }]]);
  for (let line = ends.length - 1; line >= 0; line--) {
    const from = line ? ends[line - 1]! + 1 : 0, end = ends[line]!;
    let split = { unknown: best.get(end + 1)!.unknown + 1, end, fits: false };
    for (const { length } of at(from)) {
      const { unknown } = best.get(from + length + 1)!;
      if (unknown < split.unknown) split = { unknown, end: from + length, fits: true };
    }
    best.set(from, split);
  }
  const parts: Part[] = [];
  for (let from = 0, open = false; from <= due.length;) {
    const { end, fits } = best.get(from)!, text = due.slice(from, end);
    if (!fits && open) parts.at(-1)!.text += `\n${text}`;
    else parts.push({ text, crons: fits ? at(from).filter(({ length }) => from + length === end).map(({ cron }) => cron) : written });
    open = !fits;
    from = end + 1;
  }
  return parts;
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
    const { id, durable } = record(response), { prompt } = record(input);
    if (typeof id !== "string" || !id || typeof prompt !== "string") return;
    this.since?.add(id);
    this.crons.set(id, { id, prompt, durable: durable === true });
  }

  /** Claude's own list after a turn. Returns what of it still runs. */
  list<T extends { id: string; prompt?: string }>(crons: readonly T[]): T[] {
    // A job that Claude keeps in the folder isn't in its list.
    this.crons = new Map([...this.crons].filter(([, cron]) => cron.durable));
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
    const refused = source === "loop_wakeup" ? this.loopStopped : this.parts(prompt).every(({ stopped }) => stopped);
    if (this.due) this.due.refused = refused;
    return refused;
  }

  /** For Claude, with a prompt in which only a part was stopped: it comes in one piece. */
  leaves(source: ClaudeWakeupSource, prompt: string): string | undefined {
    const stopped = source === "loop_wakeup" ? [] : this.parts(prompt).filter(part => part.stopped);
    if (!stopped.length) return undefined;
    return "Several scheduled prompts came due together, and the person had stopped some of them. Don't do what the stopped ones ask, and do the rest as usual. Stopped:\n" +
      stopped.map(({ text }) => `<stopped>${text.length > MAX_NAMED ? `${text.slice(0, MAX_NAMED)}…` : text}</stopped>`).join("\n");
  }

  /** Whether all of it is planned work, for a prompt that comes while the chat closes. */
  knows(prompt: string): boolean {
    return dueParts(prompt, [...this.crons.values()]).every(({ crons }) => crons.some(cron => !placeholder(cron)));
  }

  private parts(prompt: string): (Part & { stopped: boolean })[] {
    return dueParts(prompt, [...this.crons.values()].filter(cron => !cron.loop)).map(part => ({ ...part,
      stopped: part.crons.length ? part.crons.every(cron => this.stopped.has(cron.id)) : this.since?.size === 0 }));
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
