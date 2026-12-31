import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { TerminalCommandOutput, type TerminalCommandEnd, type TerminalCommandState } from "@zeros/protocol/terminal-command";
import type { PtyCommandReply, PtyDataEvent, PtyExitEvent } from "../../platform/pty";

/** One command in a text: `source` is the chat, `part` the message in it, or a workspace's files and one of them. The text is part of
 * it, so that a changed one never shows what another command printed. */
export interface CommandBlock { source: string; part: string; index: number; text: string }
/** What tells two commands apart: not the blanks at the ends of their lines, which an editor takes out. */
export const commandWords = (text: string): string => text.replace(/(?<!\\)[ \t]+$/gm, "").trim();
export const commandBlockKey = ({ source, part, index, text }: CommandBlock): string => JSON.stringify([source, part, index, commandWords(text)]);

/** Where a command runs. `here`: on this Mac, for a workspace that isn't. */
export interface CommandPlace { folder: string; cwd: string; here?: true }

/** `waiting`: for its workspace to wake. `lost`: it ended, and nothing knows how. */
export type CommandPhase = "waiting" | "starting" | "running" | "stopping" | "ended" | "failed" | "lost";

export interface CommandRun extends CommandPlace {
  key: string;
  block: CommandBlock;
  /** When its text was written. */
  at?: number;
  /** One click on Run. */
  id: string;
  /** Another computer names its terminals itself, once they run. */
  sessionId?: string;
  size: { cols: number; rows: number };
  phase: CommandPhase;
  end?: TerminalCommandEnd;
  message?: string;
  /** It printed something. */
  printed?: true;
  /** Its computer doesn't answer now. */
  away?: true;
  /** Somebody opened its terminal, which is theirs from then on. */
  opened?: true;
  /** Its terminal is gone. */
  closed?: true;
  /** From before a reload, and not found again yet. */
  restored?: true;
}
export type SavedCommandRun = Pick<CommandRun, "folder" | "cwd" | "here" | "block" | "at" | "id" | "sessionId" | "size" | "end" | "opened"> & { sessionId: string; started?: true };

/** Its shell said nothing for long and never got to it, but may still. */
export const isUnstartedRun = ({ phase, sessionId, closed }: Pick<CommandRun, "phase" | "sessionId" | "closed">): boolean => phase === "failed" && !!sessionId && !closed;

export const isActiveRun = ({ phase }: Pick<CommandRun, "phase">): boolean => phase === "waiting" || phase === "starting" || phase === "running" || phase === "stopping";

export interface CommandPorts {
  /** `signal`: nobody waits for it any more, so what wasn't sent yet never is. */
  command(args: { sessionId: string; cwd: string; cols: number; rows: number; command: { run: string } | { attach: true }; signal: AbortSignal }): Promise<PtyCommandReply>;
  stop(sessionId: string): void;
  /** The name of a new terminal there. */
  session(cwd: string, name: string): string;
  /** Terminals there answer now. */
  online(cwd: string): boolean;
  /** Its machine is off or gone, and with it whatever ran there. */
  gone(cwd: string): boolean;
  /** Hears when either changes; `resumed` when output may have been missed. */
  follow(cwd: string, listener: (resumed: boolean) => void): () => void;
  /** Whether a terminal can start there, once it is awake. */
  wake(cwd: string, signal: AbortSignal): Promise<boolean>;
  /** Terminals that no list shows, which this window must end one day. */
  hidden: { add(sessionId: string, cwd: string): void; forget(sessionId: string): void; end(sessionId: string, cwd: string): void };
  save(runs: SavedCommandRun[]): void;
}

const KEPT_RUNS = 50;
const STOP_CHECK_MS = 8_000;
const ASK_AGAIN_MS = 3_000;
const START_CHECK_MS = 5_000;
const ended = (end: TerminalCommandEnd): Pick<CommandRun, "phase" | "end" | "message"> => end.unstarted ? UNSTARTED : { phase: "ended", end };
const UNSTARTED = { phase: "failed", message: "The command didn't start" } as const;

/** What a command printed, for a view that draws it. */
export class CommandRunOutput {
  private kept = new TerminalCommandOutput();
  private cut = false;
  private readonly watchers = new Set<(data: string | null) => void>();
  /** How tall a view of it has grown, for the next one. */
  rows = 0;
  height = 0;

  add(data: string): void {
    this.kept.add(data);
    for (const watcher of this.watchers) watcher(data);
  }

  replace({ output, truncated }: Pick<TerminalCommandState, "output" | "truncated">): void {
    this.kept = new TerminalCommandOutput();
    this.kept.add(output);
    this.cut = !!truncated;
    for (const watcher of this.watchers) watcher(null);
  }

  /** `cut`: its beginning is gone. */
  read(): { data: string; cut: boolean } {
    const { data, start } = this.kept.read();
    return { data: start ? this.kept.prefix + data : data, cut: this.cut || start > 0 };
  }

  /** Hears what comes after the last `read`, or null when that is to be read again. */
  watch(watcher: (data: string | null) => void): () => void {
    this.watchers.add(watcher);
    return () => { this.watchers.delete(watcher); };
  }
}

/** The commands of texts that were run in this window: where each stands and what it printed. Each has a terminal of its own that
 * no list shows until somebody opens it, and nothing here starts one without a click. */
export class CommandRuns {
  private readonly runs = new Map<string, CommandRun>();
  private readonly outputs = new Map<string, CommandRunOutput>();
  private readonly bySession = new Map<string, string>();
  private readonly listeners = new Map<string | null, Set<() => void>>();
  private readonly places = new Map<string, () => void>();
  private readonly waits = new Map<string, AbortController>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The last question about a run; only its answer counts. */
  private readonly asked = new Map<string, AbortController>();

  constructor(private readonly ports: CommandPorts) {}

  get(key: string): CommandRun | undefined { return this.runs.get(key); }
  /** Those of a text, or of everything whose source starts so. */
  of(source: string, part?: string): CommandRun[] {
    return [...this.runs.values()].filter(({ block }) => part === undefined ? block.source.startsWith(source) : block.source === source && block.part === part);
  }
  output(key: string): CommandRunOutput | undefined { return this.outputs.get(key); }

  /** `null`: every run. */
  subscribe(key: string | null, listener: () => void): () => void {
    const listeners = this.listeners.get(key) ?? new Set();
    this.listeners.set(key, listeners.add(listener));
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(key);
    };
  }

  /** `asleep`: the click wakes its workspace first. */
  start(block: CommandBlock, place: CommandPlace, size: CommandRun["size"], { at, asleep }: { at?: number; asleep?: boolean } = {}): void {
    const key = commandBlockKey(block), before = this.runs.get(key);
    if (before && isActiveRun(before)) return;
    if (before) this.drop(before);
    const { folder, cwd, here } = place, id = crypto.randomUUID();
    this.outputs.set(key, new CommandRunOutput());
    this.set({ key, block, at, id, folder, cwd, ...(here && { here }), size, phase: asleep ? "waiting" : "starting" });
    const finished = [...this.runs.values()].filter(run => !isActiveRun(run));
    for (const run of finished.slice(0, Math.max(0, this.runs.size - KEPT_RUNS))) this.drop(run);
    void (asleep ? this.wait(key, id) : this.begin(key, id));
  }

  stop(key: string): void {
    const run = this.runs.get(key);
    if (!run || !isActiveRun(run) || run.phase === "stopping") return;
    if (run.phase === "running") {
      this.set({ ...run, phase: "stopping" });
      if (!run.away) this.askToStop(key);
      return;
    }
    // It has shown nothing yet. If it starts all the same, its terminal ends as soon as it answers.
    if (run.phase === "starting" && run.sessionId) this.ports.hidden.end(run.sessionId, run.cwd);
    this.settle(run, { phase: "ended", end: { exitCode: null, stopped: true }, closed: true });
  }

  /** Takes a finished one away. */
  close(key: string): void {
    const run = this.runs.get(key);
    if (run && !isActiveRun(run)) this.drop(run);
  }

  /** Its terminal goes into the person's hands: nothing here ends it any more. */
  open(key: string): CommandRun | undefined {
    const run = this.runs.get(key);
    if (!run?.sessionId) return undefined;
    this.ports.hidden.forget(run.sessionId);
    if (!run.opened) this.set({ ...run, opened: true });
    return run;
  }

  /** For texts that are gone: ends whatever nobody opened, also what still runs. */
  forget(matches: (run: CommandRun) => boolean): void {
    for (const run of [...this.runs.values()]) if (matches(run)) this.drop(run);
  }

  /** What `source` is made of now, oldest first. A part that was edited or repeated is gone; one that only isn't loaded isn't. */
  prune(source: string, parts: readonly { id: string; createdAt: number; retracted?: unknown }[]): void {
    const first = parts[0]?.createdAt ?? Infinity, last = parts.at(-1)?.createdAt ?? -Infinity;
    this.forget(({ block, at = Infinity }) => block.source === source && first <= at && at <= last &&
      !parts.some(({ id, retracted }) => id === block.part && !retracted));
  }

  data({ sessionId, data, command, commandEnd, clear }: PtyDataEvent): void {
    const run = command || commandEnd ? this.ofSession(sessionId) : undefined;
    if (run && isUnstartedRun(run)) {
      if (!this.asked.has(run.key)) void this.attach(run.key);
      return;
    }
    // Until its computer has answered, the answer brings everything printed so far.
    if (!run || run.away || (run.phase !== "running" && run.phase !== "stopping")) return;
    const output = this.outputs.get(run.key)!;
    if (command && clear) output.replace({ output: data, truncated: true });
    else if (command) output.add(data);
    if (commandEnd) this.settle(run, ended(commandEnd));
    else if (data && !run.printed) this.set({ ...run, printed: true });
  }

  exit({ sessionId, reason }: PtyExitEvent): void {
    const run = this.ofSession(sessionId);
    if (!run || run.away || run.phase === "starting") return;
    // The way to it broke, and there may be another one.
    if (reason === "host-lost") {
      if (isActiveRun(run)) void this.attach(run.key);
      return;
    }
    if (isActiveRun(run)) this.lose(run);
    else if (!run.closed) { this.ports.hidden.forget(sessionId); this.set({ ...run, closed: true }); }
  }

  /** After a reload of this window: finds again what it had started. */
  restore(saved: readonly SavedCommandRun[]): void {
    for (const { started, ...run } of saved) {
      const key = commandBlockKey(run.block);
      if (this.runs.has(key)) continue;
      this.outputs.set(key, new CommandRunOutput());
      this.set({ ...run, key, phase: run.end ? "ended" : started ? "running" : "starting", away: true, restored: true });
      this.check(run.cwd, true);
    }
  }

  dispose(): void {
    for (const off of this.places.values()) off();
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const wait of this.waits.values()) wait.abort();
    this.places.clear(); this.timers.clear(); this.waits.clear(); this.asked.clear();
  }

  private ofSession(sessionId: string): CommandRun | undefined {
    return this.runs.get(this.bySession.get(sessionId) ?? "");
  }

  private set(run: CommandRun): void {
    const before = this.runs.get(run.key);
    if (before?.sessionId && before.sessionId !== run.sessionId) this.bySession.delete(before.sessionId);
    if (run.sessionId) this.bySession.set(run.sessionId, run.key);
    this.runs.set(run.key, run);
    this.changed(run.key);
  }

  private changed(key: string): void {
    const needed = new Set([...this.runs.values()].filter(run => isActiveRun(run) || isUnstartedRun(run) || run.away).map(run => run.cwd));
    for (const [cwd, off] of this.places) if (!needed.has(cwd)) { this.places.delete(cwd); off(); }
    for (const cwd of needed) if (!this.places.has(cwd)) {
      this.places.set(cwd, () => {});
      this.places.set(cwd, this.ports.follow(cwd, resumed => this.check(cwd, resumed)));
    }
    this.save();
    for (const listener of [...this.listeners.get(key) ?? [], ...this.listeners.get(null) ?? []]) listener();
  }

  /** Writes down what a reload brings back: not the output, which its terminal still has. */
  save(): void {
    this.ports.save([...this.runs.values()].flatMap(({ sessionId, phase, folder, cwd, here, block, at, id, size, end, opened }) =>
      !sessionId || phase === "waiting" || phase === "failed" || phase === "lost" ? []
        : [{ folder, cwd, here, block, at, id, sessionId, size, end, opened, ...(phase !== "starting" && { started: true as const }) }]));
  }

  sessions(): Set<string> {
    return new Set([...this.runs.values()].flatMap(({ sessionId }) => sessionId ?? []));
  }

  /** It is over, whatever is still asked about it. */
  private settle(run: CommandRun, change: Partial<CommandRun>): void {
    this.quiet(run.key);
    const { away: _away, restored: _restored, ...rest } = run;
    this.set({ ...rest, ...change });
  }

  private lose(run: CommandRun): void {
    if (run.sessionId) this.ports.hidden.forget(run.sessionId);
    this.settle(run, { phase: "lost", closed: true });
  }

  private quiet(key: string): void {
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    this.waits.get(key)?.abort();
    this.waits.delete(key);
    this.asked.get(key)?.abort();
    this.asked.delete(key);
  }

  private drop(run: CommandRun): void {
    this.quiet(run.key);
    if (run.sessionId) {
      this.bySession.delete(run.sessionId);
      if (run.opened || run.closed) this.ports.hidden.forget(run.sessionId);
      else this.ports.hidden.end(run.sessionId, run.cwd);
    }
    this.runs.delete(run.key);
    this.outputs.delete(run.key);
    this.changed(run.key);
  }

  private later(key: string, ms: number, act: () => void): void {
    clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(() => { this.timers.delete(key); act(); }, ms));
  }

  /** Asks about a run. Undefined once something newer was asked, or it ended meanwhile. */
  private async ask(run: CommandRun, sessionId: string, command: { run: string } | { attach: true }): Promise<PtyCommandReply | undefined> {
    const question = new AbortController();
    this.asked.set(run.key, question);
    const reply = await this.ports.command({ sessionId, cwd: run.cwd, ...run.size, command, signal: question.signal }).catch((): PtyCommandReply => ({ refused: "unanswered" }));
    if (this.asked.get(run.key) === question) {
      this.asked.delete(run.key);
      return reply;
    }
    // Stopped or taken away before its terminal answered.
    const now = "run" in command && !reply.refused ? this.ofSession(reply.sessionId) : undefined;
    if ("run" in command && !reply.refused && (now?.id !== run.id || now.closed)) this.ports.hidden.end(reply.sessionId, run.cwd);
    return undefined;
  }

  private async wait(key: string, id: string): Promise<void> {
    const waiting = new AbortController();
    this.waits.set(key, waiting);
    const ready = await this.ports.wake(this.runs.get(key)!.cwd, waiting.signal).catch(() => false);
    const run = this.runs.get(key);
    if (waiting.signal.aborted || run?.id !== id) return;
    this.waits.delete(key);
    if (!ready) return this.settle(run, { phase: "failed" });
    this.set({ ...run, phase: "starting" });
    await this.begin(key, id);
  }

  private async begin(key: string, id: string): Promise<void> {
    let run = this.runs.get(key)!;
    const sessionId = this.ports.session(run.cwd, `pty-${id}`), named = !isRemoteDestinationValue(run.cwd);
    if (named) {
      this.ports.hidden.add(sessionId, run.cwd);
      this.set(run = { ...run, sessionId });
    }
    const reply = await this.ask(run, sessionId, { run: run.block.text });
    const now = this.runs.get(key);
    if (!reply || !now) return;
    if (!reply.refused) {
      if (!named) this.ports.hidden.add(reply.sessionId, now.cwd);
      return this.found(now, reply);
    }
    if (reply.refused === "unanswered" && named) {
      // It may run all the same.
      if (!this.ports.online(now.cwd)) return this.set({ ...now, away: true });
      this.ports.hidden.end(sessionId, now.cwd);
    } else this.ports.hidden.forget(sessionId);
    this.settle(now, { phase: "failed", message: reply.message, closed: true });
  }

  private found(run: CommandRun, { sessionId, state }: { sessionId: string; state: TerminalCommandState }): void {
    this.outputs.get(run.key)!.replace(state);
    const { away: _away, restored: _restored, message: _message, ...rest } = run;
    const next: CommandRun = { ...rest, sessionId, ...(state.output && { printed: true }) };
    if (state.end) return this.settle(next, ended(state.end));
    const stopping = run.phase === "stopping";
    if (state.start === "silent" && !stopping) return this.settle(next, UNSTARTED);
    this.set({ ...next, phase: stopping ? "stopping" : "running" });
    if (stopping) this.askToStop(run.key);
    else if (state.start) this.later(run.key, START_CHECK_MS, () => void this.attach(run.key));
  }

  private askToStop(key: string): void {
    const run = this.runs.get(key);
    if (!run?.sessionId) return;
    this.ports.stop(run.sessionId);
    // Both the request and the news of the end can get lost.
    this.later(key, STOP_CHECK_MS, () => { if (!this.runs.get(key)?.away) void this.attach(key); });
  }

  /** The connection to a computer changed. */
  private check(cwd: string, resumed: boolean): void {
    for (const run of [...this.runs.values()]) {
      if (run.cwd !== cwd || run.phase === "waiting" || !(isActiveRun(run) || isUnstartedRun(run) || run.away)) continue;
      if (this.ports.gone(cwd) && run.sessionId) this.missing(run);
      else if (!this.ports.online(cwd)) { if (!run.away) this.set({ ...run, away: true }); }
      else if (run.sessionId ? run.away || (resumed && run.phase !== "starting") : false) void this.attach(run.key);
      else if (run.away && !run.sessionId) { const { away: _away, ...rest } = run; this.set(rest); }
    }
  }

  private async attach(key: string): Promise<void> {
    const run = this.runs.get(key);
    if (!run?.sessionId) return;
    const reply = await this.ask(run, run.sessionId, { attach: true });
    const now = this.runs.get(key);
    if (!reply || !now) return;
    if (!reply.refused) return this.found(now, reply);
    if (reply.refused !== "unanswered") return this.missing(now);
    if (!now.away) this.set({ ...now, away: true });
    if (this.ports.online(now.cwd)) this.later(key, ASK_AGAIN_MS, () => void this.attach(key));
  }

  /** Its terminal doesn't exist any more. */
  private missing(run: CommandRun): void {
    if (run.phase === "running" || run.phase === "stopping") return this.lose(run);
    if (run.restored) return this.drop({ ...run, closed: true });
    this.ports.hidden.forget(run.sessionId!);
    this.settle(run, run.phase === "starting" ? { phase: "failed", closed: true } : { closed: true });
  }
}
