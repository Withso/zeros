// What Claude planned to start by itself, and what Stop ended of it. Claude has
// no request that ends a planned prompt: an interrupt leaves it, and a repeating
// one is back after the conversation resumes. So a stopped one is refused when
// it comes due.

/** The tools with which Claude plans, for the hook that hears of it. */
export const CLAUDE_PLANNING_TOOLS = "^(CronCreate|ScheduleWakeup)$";
export type ClaudeWakeupSource = "loop_wakeup" | "schedule_wakeup";

/** Claude Code allows 50 jobs at a time. */
const MAX_STOPPED = 200;
/** Claude Code's list shows this much of a prompt and then says how much is missing. */
const MAX_LISTED = 1_000;
/** Claude Code looks once a second what is due. */
const SLACK_MS = 1_000;
/** How long to look for a way to take a prompt apart in which every job stands once. */
const MAX_TRIES = 5_000;
/** `next`: from when on it can come due. `length`: of its whole prompt, of which `start` is known. */
interface Cron { id: string; prompt: string; start: string; length: number; next: number; schedule?: string; once?: boolean; loop?: boolean; durable?: boolean }
/** One job of a prompt that came due. Without the job for lines that fit none. */
interface Part { text: string; cron?: Cron }
/** The part of a joined prompt that still runs, which goes to Claude as a message of its own. */
interface Rest { uuid: string; text: string; parts: Part[]; stopped?: boolean }
/** What a due prompt may do. `unclear`: what of it was refused although Zeros couldn't tell that the person had stopped it. */
export interface ClaudeWakeupArrival { refused: boolean; rest?: { uuid: string; text: string }; unclear?: string[] }

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const wakeupSource = (value: unknown): value is ClaudeWakeupSource => value === "loop_wakeup" || value === "schedule_wakeup";

/** The first minute after `from` that a 5-field cron expression names, in local time. `from` itself where it can't be read: then it may be due at any time. */
function nextRun(schedule: unknown, from: number): number {
  const fields = typeof schedule === "string" ? schedule.trim().split(/\s+/) : [];
  const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;
  const named = fields.map((field, at) => {
    const [low, high] = ranges[at] ?? [0, 0], values = new Set<number>();
    for (const item of field.split(",")) {
      const [, first, last, step] = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item) ?? [];
      if (item === "" || (first === undefined && !item.startsWith("*")) || step === "0") return undefined;
      for (let value = Number(first ?? low); value <= Number(last ?? (first === undefined || step ? high : first)) && value <= high; value += Number(step ?? 1)) values.add(value);
    }
    return values;
  });
  const [minutes, hours, days, months, weekdays] = named;
  if (fields.length !== 5 || !minutes || !hours || !days || !months || !weekdays) return from;
  const anyDay = fields[2]!.startsWith("*"), anyWeekday = fields[4]!.startsWith("*");
  const day = new Date(from);
  day.setHours(0, 0, 0, 0);
  for (let i = 0; i < 366 * 5; i++, day.setDate(day.getDate() + 1)) {
    const inWeek = weekdays.has(day.getDay()) || (day.getDay() === 0 && weekdays.has(7)), inMonth = days.has(day.getDate());
    if (!months.has(day.getMonth() + 1) || !(anyDay || anyWeekday ? inWeek && inMonth : inWeek || inMonth)) continue;
    for (const hour of [...hours].sort((a, b) => a - b)) for (const minute of [...minutes].sort((a, b) => a - b)) {
      const at = new Date(day).setHours(hour, minute);
      if (at > from) return at;
    }
  }
  return from;
}

/** Claude writes out such a placeholder only when it comes due. */
const placeholder = (cron: Cron) => cron.prompt.startsWith("<<");

/** Jobs that come due together arrive as one prompt, one below the other. Claude names none of them, and a prompt can have
 * several lines itself: so this looks for jobs that fill it, each at most once, and those in front come first. */
function filledBy(due: string, crons: readonly Cron[]): Part[] | undefined {
  const rest = crons.filter(cron => cron.prompt && !placeholder(cron)), parts: Part[] = [];
  let tries = 0;
  const fill = (from: number): boolean => {
    for (const [at, cron] of rest.entries()) {
      const end = from + cron.length;
      if (++tries > MAX_TRIES) return false;
      if ((end !== due.length && due[end] !== "\n") || !due.startsWith(cron.start, from)) continue;
      rest.splice(at, 1);
      parts.push({ text: due.slice(from, end), cron });
      if (end === due.length || fill(end + 1)) return true;
      parts.pop();
      rest.splice(at, 0, cron);
    }
    return false;
  };
  return fill(0) ? parts : undefined;
}

/** The same for a prompt with something in it that no job explains, or with one job twice: the split that leaves the fewest lines over. */
function mostlyFilledBy(due: string, crons: readonly Cron[]): Part[] {
  const known = crons.filter(cron => cron.prompt), at = (from: number) => known.filter(({ start, length }) => due.startsWith(start, from) &&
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
  const parts: Part[] = [], used = new Set<Cron>();
  const pick = (fitting: Cron[]) => fitting.find(cron => !used.has(cron)) ?? fitting.at(-1);
  for (let from = 0, open = false; from <= due.length;) {
    const { end, fits } = best.get(from)!, text = due.slice(from, end);
    if (!fits && open) parts.at(-1)!.text += `\n${text}`;
    else {
      const cron = pick(fits ? at(from).filter(({ length }) => from + length === end) : crons.filter(placeholder));
      if (cron) used.add(cron);
      parts.push({ text, ...(cron && { cron }) });
    }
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
  private readonly lost: boolean;
  /** Planned after the last Stop. Undefined until there was one. */
  private since?: Set<string>;
  /** ScheduleWakeup has one wake-up at a time, and a new one replaces it. */
  private loopStopped = false;
  /** The wake-up Claude is reading now. */
  private due?: { source: ClaudeWakeupSource; refused?: boolean; answered?: true; rest?: Rest };
  private readonly rests = new Map<string, Rest>();
  /** Refused because it's lost what was stopped. */
  private readonly unsure = new Set<string>();
  private readonly toldUnclear = new Set<string>();
  private answering = 0;

  /** With what was stopped before in this conversation. "unknown" when that is lost: then nothing from before runs, as after a Stop. */
  constructor(stopped: readonly string[] | "unknown" = []) {
    this.lost = stopped === "unknown";
    this.stopped = new Set(stopped === "unknown" ? [] : stopped);
    this.told = new Set(this.stopped);
    if (this.lost) this.stop();
  }

  /** Keeps what to refuse when this conversation resumes, if that has changed. What couldn't be written is tried again the next time. */
  async save(write: (stopped: string[]) => Promise<void>): Promise<void> {
    if (!this.unsaved) return;
    this.unsaved = false;
    try { await write([...this.stopped]); } catch (error) {
      this.unsaved = true;
      throw error;
    }
  }

  /** Every native frame, in order. Claude names a wake-up here, before its prompt hook runs.
   * True for what it says about a refused one, which is neither an answer nor news. */
  observe(value: unknown): boolean {
    const frame = record(value);
    if (frame.parent_tool_use_id || frame.agent_id) return false;
    if (frame.type === "command_lifecycle") {
      const rest = typeof frame.command_uuid === "string" ? this.rests.get(frame.command_uuid) : undefined;
      if (frame.state === "started") this.due = wakeupSource(frame.wakeup_source) ? { source: frame.wakeup_source } : rest && { source: "schedule_wakeup", rest };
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
    const { id, durable, nextFireAt } = record(response), { prompt, cron: schedule, recurring } = record(input);
    if (typeof id !== "string" || !id || typeof prompt !== "string") return;
    this.since?.add(id);
    this.crons.set(id, { id, prompt, start: prompt, length: prompt.length, durable: durable === true, once: recurring === false,
      next: typeof nextFireAt === "number" ? nextFireAt : nextRun(schedule, Date.now()), ...(typeof schedule === "string" && { schedule }) });
  }

  /** Claude's own list after a turn. Returns what of it still runs. */
  list<T extends { id: string; prompt?: string }>(crons: readonly T[]): T[] {
    const before = this.crons;
    // A job that Claude keeps in the folder isn't in its list.
    this.crons = new Map([...before].filter(([, cron]) => cron.durable));
    return crons.filter(cron => {
      const { loop: looping, schedule, recurring } = cron as { loop?: unknown; schedule?: unknown; recurring?: unknown }, loop = looping === true;
      const prompt = cron.prompt ?? "", cut = /… \[\+(\d+) chars\]$/.exec(prompt), start = cut?.index === MAX_LISTED ? prompt.slice(0, MAX_LISTED) : prompt;
      // What Claude planned here is known in full.
      this.crons.set(cron.id, { ...(before.get(cron.id) ?? { id: cron.id, prompt, start, length: start.length + (start === prompt ? 0 : Number(cut![1])),
        once: recurring === false, next: nextRun(schedule, Date.now()), ...(typeof schedule === "string" && { schedule }) }), loop });
      // Claude may have planned it in the very turn that was stopped.
      if (loop ? this.loopStopped : this.since && !this.since.has(cron.id)) {
        if (this.lost && !this.stopped.has(cron.id)) this.unsure.add(cron.id);
        this.end(cron.id);
      }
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
    for (const rest of this.rests.values()) rest.stopped = true;
  }

  /** Something stopped can still come due. */
  get mayRefuse(): boolean {
    return this.since !== undefined || this.stopped.size > 0;
  }

  /** What a due prompt may do. Claude joins what comes due together and can't cut it: when something of it was stopped it's all
   * refused, and the rest goes to Claude again. */
  arrives(source: ClaudeWakeupSource, prompt: string): ClaudeWakeupArrival {
    const { rest: again } = this.due ?? {};
    if (again) this.rests.delete(again.uuid);
    const parts: (Part & { stopped: boolean; unclear?: boolean })[] = source === "loop_wakeup" ? []
      : again?.parts.map(part => ({ ...part, stopped: again.stopped === true || (part.cron !== undefined && this.stopped.has(part.cron.id)) })) ?? this.parts(prompt);
    const running = parts.filter(({ stopped }) => !stopped), refused = source === "loop_wakeup" ? this.loopStopped : running.length < parts.length;
    if (this.due) this.due.refused = refused;
    for (const { cron } of again ? [] : parts) if (cron) {
      if (cron.once) this.crons.delete(cron.id);
      else cron.next = nextRun(cron.schedule, Date.now());
    }
    const unclear = parts.filter(part => part.unclear && !this.toldUnclear.has(part.text)).map(({ text }) => text);
    for (const text of unclear) this.toldUnclear.add(text);
    const rest = refused && running.length ? { uuid: crypto.randomUUID(), text: running.map(({ text }) => text).join("\n"), parts: running } : undefined;
    if (rest) this.rests.set(rest.uuid, rest);
    return { refused, ...(rest && { rest: { uuid: rest.uuid, text: rest.text } }), ...(unclear.length > 0 && { unclear }) };
  }

  /** Around each prompt hook. */
  async answer<T>(hook: () => Promise<T>): Promise<T> {
    this.answering++;
    try { return await hook(); } finally {
      this.answering--;
      if (this.due) this.due.answered = true;
    }
  }

  /** Claude waits for an answer before it goes on with a prompt, or is about to ask for one. */
  get arriving(): boolean {
    return this.answering > 0 || (this.due !== undefined && !this.due.answered);
  }

  /** Whether all of it is planned work, for a prompt that comes while the chat closes. */
  knows(prompt: string): boolean {
    return mostlyFilledBy(prompt, [...this.crons.values()].filter(cron => !placeholder(cron))).every(({ cron }) => cron);
  }

  private parts(prompt: string): (Part & { stopped: boolean; unclear?: boolean })[] {
    const all = [...this.crons.values()].filter(cron => !cron.loop).sort((a, b) => b.length - a.length);
    const running = all.filter(({ id }) => !this.stopped.has(id)), stopped = all.filter(({ id }) => this.stopped.has(id));
    const fill = (crons: Cron[]) => filledBy(prompt, crons) ?? mostlyFilledBy(prompt, crons);
    // Of two jobs with the same words it doesn't matter which one it was, only how often they are followed.
    const due = fill([...running, ...stopped].filter(({ next }) => next <= Date.now() + SLACK_MS));
    if (due.every(({ cron }) => cron)) return due.map(part => {
      const { id } = part.cron!;
      return { ...part, stopped: this.stopped.has(id), ...(this.unsure.has(id) && { unclear: true }) };
    });
    // It came before Zeros reckoned with it, or Zeros doesn't know it. A stopped prompt that runs is worse than one that doesn't.
    return fill([...stopped, ...running]).map(part => {
      const { text, cron } = part;
      if (!cron) return { ...part, stopped: this.since !== undefined, unclear: this.since !== undefined };
      const refused = this.stopped.has(cron.id);
      return { ...part, stopped: refused, unclear: refused && (this.unsure.has(cron.id) || running.some(({ start }) => start && prompt.includes(start) && (start.includes(text) || text.includes(start)))) };
    });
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
