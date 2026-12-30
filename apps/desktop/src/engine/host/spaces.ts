// The closed spaces of a Linux host: for each workspace of somebody isolated one, which their terminals, setup and run share.
// It opens with the first of them and ends with the last. The home folder in it stays until the workspace goes.
import { linuxWorkload } from "./linux-workload";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { NAMES, openDoor, type Door } from "./space/door";
import { openPages, type Pages } from "./space/pages";
import { groupsProblems, removeSlice, systemdGroups, type Limits, type SpaceGroups } from "./space/groups";
import { discard, openSpace, spaceProblems, type Job, type JobOptions, type Space, type SpaceProblem } from "./space/space";
import { free, watchComputer, type EndedFor } from "./space/watch";
import { commandShellLaunch } from "@zeros/protocol/terminal-command-shell";
import type { IsolatedShell } from "./terminals";

const GB = 2 ** 30, STAYS_FREE = 10 * GB;
const ENDED: Record<EndedFor, string> = {
  "disk-full": "This computer's disk was nearly full, and this space had taken the most of it.",
  "too-large": "Its files take more than 20 GB.",
  "too-many-files": "It has more than two million files.",
  "memory-full": "This computer's memory was nearly full, and this space had taken the most of it.",
};

/** What the profile's owner allows spaces beyond the usual: more names on the internet, and folders of tools. */
export interface SpacesSetting { names: readonly string[]; tools: readonly string[] }

export interface HostSpacesDeps {
  /** The profile. Spaces lie in it, on the disk whose use is watched. */
  root: string;
  /** Makes a private folder for sockets, short enough for their paths. It is removed when the host stops. */
  runtimeDir: () => string;
  bwrap: () => string;
  setting: () => SpacesSetting;
  /** Why a folder of tools can't be in a space now, though it could when it was added. */
  refusesTools?: (folder: string) => Promise<string | null>;
  /** Tests replace what the computer does. */
  problems?: (all: Limits) => SpaceProblem[] | Promise<SpaceProblem[]>;
  groups?: (slice: string, all: Limits) => SpaceGroups | Promise<SpaceGroups>;
  open?: typeof openSpace;
  door?: typeof openDoor;
  pages?: typeof openPages;
  watch?: typeof watchComputer;
}

interface Entry {
  account: string;
  opening: Promise<Space>;
  space?: Space;
  uses: number;
  hears: Set<(line: string) => void>;
  why?: string;
  /** The host ended it, for another person's or because its workspace went. Nobody has to be told why. */
  ours?: true;
  ending?: Promise<void>;
}

export class SpaceUnavailable extends Error {}

/** How much one space, and all together, may use here. */
export function spaceLimits(): { one: Limits; all: Limits } {
  const memory = totalmem(), account = Number(/^Max processes\s+(\d+)/m.exec(readFileSync("/proc/self/limits", "utf8"))?.[1] ?? 1 << 20);
  return { one: { tasks: 2048, memory: Math.min(8 * GB, Math.floor(memory / 2)) }, all: { tasks: Math.min(8192, Math.floor(account / 2)), memory: Math.floor(memory * 0.75) } };
}

/** Everything that stops this computer from keeping spaces, in the words for its administrator. */
export async function spacesProblems(bwrap: string, all = spaceLimits().all): Promise<SpaceProblem[]> {
  const found = await spaceProblems(bwrap);
  return found.some(({ state }) => state === "not-linux" || state === "runs-as-root") ? found : [...found, ...await groupsProblems(all)];
}

const folderName = (native: string, account: string) => `${native}.${account}`;

export class HostSpaces {
  private readonly entries = new Map<string, Entry>();
  private readonly watched = new Set<Space>();
  private grouping: Promise<SpaceGroups> | null = null;
  private sockets: string | null = null;
  private watching: { stop(): void } | null = null;
  private stopped = false;
  private known: { state: string; at: number } | null = null;
  private looking: Promise<SpaceProblem | null> | null = null;
  /** Another answer decides from here on. */
  onState: () => void = () => {};

  private readonly deps: HostSpacesDeps;

  /** Runs before a space opens in a workspace. A failure there opens none. */
  beforeOpen: (native: string) => Promise<void> | void = () => {};

  constructor(deps: HostSpacesDeps) { this.deps = deps; }

  /**
   * `ready`, or the word for what is missing, as last seen; `unknown` before the first look. An administrator can mend it
   * without a restart, so an answer older than a minute is looked up again, without waiting for it.
   */
  get state(): string {
    if (!this.known || Date.now() - this.known.at >= 60_000) void this.look();
    return this.known?.state ?? "unknown";
  }

  /** Looks now. */
  async look(): Promise<string> { return (await this.problem())?.state ?? "ready"; }

  private problem(): Promise<SpaceProblem | null> {
    return this.looking ??= (async () => {
      let problem: SpaceProblem | null;
      try { problem = (await (this.deps.problems ?? (all => spacesProblems(this.deps.bwrap(), all)))(spaceLimits().all))[0] ?? null; }
      catch { problem = { state: "bubblewrap-missing", text: "This profile's Bubblewrap can't be used. Run: zeros host bubblewrap status" }; }
      const before = this.known?.state;
      this.known = { state: problem?.state ?? "ready", at: Date.now() };
      this.looking = null;
      if (before !== this.known.state && !this.stopped) this.onState();
      return problem;
    })();
  }

  private get folder() { return join(this.deps.root, "spaces"); }

  /** Its space, open for as long as anybody who entered hasn't left. */
  private async enter(native: string, account: string, checkout: string, hears: (line: string) => void): Promise<{ space: Space; entry: Entry; leave(): void }> {
    for (let other = this.entries.get(native); other && (other.account !== account || other.ending); other = this.entries.get(native)) await this.end(native, other);
    if (this.stopped) throw new SpaceUnavailable("This computer is stopping.");
    let entry = this.entries.get(native);
    if (!entry) {
      const opened: Entry = { account, uses: 0, hears: new Set(), opening: this.open(native, account, checkout, line => { for (const hear of opened.hears) hear(line); }, why => { opened.why ??= why; void this.end(native, opened); }) };
      entry = opened;
      this.entries.set(native, entry);
      entry.opening.then(space => {
        opened.space = space;
        this.watched.add(space);
        void space.ended.then(() => { this.watched.delete(space); opened.why ??= opened.ours ? undefined : "It may have used all the memory it gets."; void this.end(native, opened); });
      }, () => { if (this.entries.get(native) === opened) this.entries.delete(native); });
    }
    const own = entry;
    own.uses++;
    own.hears.add(hears);
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      own.hears.delete(hears);
      if (--own.uses === 0) void this.end(native, own);
    };
    try { return { space: await own.opening, entry: own, leave }; } catch (error) { leave(); throw error; }
  }

  private async open(native: string, account: string, checkout: string, say: (line: string) => void, give: (why: string) => void): Promise<Space> {
    if (await this.problem()) throw new SpaceUnavailable("This computer can't keep a space at the moment. Ask its administrator.");
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    if (free(this.folder) < STAYS_FREE) throw new SpaceUnavailable("This computer has less than 10 GB free, so no space opens. Ask its administrator.");
    // Only this disk is watched.
    if (statSync(this.folder).dev !== statSync(checkout).dev) throw new SpaceUnavailable("This workspace is on another disk than Zeros, so no space opens. Ask its administrator.");
    await this.beforeOpen(native);
    const { one, all } = spaceLimits();
    const groups = await (this.grouping ??= (async () => {
      const slice = "zerosspaces" + createHash("sha256").update(this.deps.root).digest("hex").slice(0, 12);
      // What a host that was killed left of it.
      if (!this.deps.groups) await removeSlice(slice);
      const groups = await (this.deps.groups ?? systemdGroups)(slice, all);
      this.watching = (this.deps.watch ?? watchComputer)(this.folder, this.watched, { ending: (space, why) => {
        // From now on nobody joins it: who asks for one waits until it is gone.
        for (const [native, entry] of this.entries) if (entry.space === space) { entry.why = ENDED[why]; void this.end(native, entry); }
      } });
      return groups;
    })().catch(error => { this.grouping = null; throw error; }));
    const name = createHash("sha256").update(folderName(native, account)).digest("hex").slice(0, 16), socket = join(this.sockets ??= this.deps.runtimeDir(), name + ".door"), into = join(this.sockets, name + ".in");
    const closed = () => { for (const path of [socket, into]) rmSync(path, { force: true }); };
    closed();
    const { names, tools } = this.deps.setting(), heard = new Map<string, number>();
    const door: Door = await (this.deps.door ?? openDoor)(socket, { names: [...NAMES, ...names], tooMany: () => give("A program in it asked for the internet more than 500 times a second."), refused: (_, text) => {
      // Many tools ask again and again. Once a minute is enough to know.
      if (Date.now() - (heard.get(text) ?? -Infinity) < 60_000 || heard.size > 200) return;
      heard.set(text, Date.now());
      say(text);
    } });
    let pages: Pages | undefined;
    try {
      pages = await (this.deps.pages ?? openPages)(into);
      const own = pages, found = [];
      for (const path of tools.filter(existsSync)) if (await this.deps.refusesTools?.(path)) say(`${path} isn't in this space any more. Its administrator has to look at it.`); else found.push(path);
      const space = await (this.deps.open ?? openSpace)({ bwrap: this.deps.bwrap(), folder: join(this.folder, folderName(native, account)), checkout, tools: found, group: groups.group(name, one), door: socket, pages });
      void space.ended.then(() => { door.close(); own.close(); closed(); });
      return space;
    } catch (error) {
      door.close();
      pages?.close();
      closed();
      throw error;
    }
  }

  private end(native: string, entry: Entry): Promise<void> {
    if (!entry.why) entry.ours = true;
    return entry.ending ??= (async () => {
      await entry.opening.then(space => space.end(), () => {});
      if (this.entries.get(native) === entry) this.entries.delete(native);
    })();
  }

  /** `why`: said once, when it ended for another reason than its own end. */
  private async job(native: string, account: string, checkout: string, argv: readonly string[], options: JobOptions, authorized: () => boolean, say: (line: string) => void) {
    const { space, entry, leave } = await this.enter(native, account, checkout, say);
    try {
      if (!authorized()) throw new Error("Access changed.");
      const job: Job = space.start(argv, { ...options, whole: true });
      let stopping = false;
      return {
        job,
        stop: () => {
          if (stopping) return;
          stopping = true;
          job.stop();
          // Whoever is inside can keep the program there from ending it. Then the whole space ends, but not while a look at
          // the computer lets it stand still.
          const late = setTimeout(() => { entry.why ??= "A program in it couldn't be stopped."; void this.end(native, entry); }, 30_000);
          void job.over.then(() => clearTimeout(late));
        },
        over: job.over.then(async ({ code }) => {
          // Said once nothing of it is left: whoever reads that opens the next one at once.
          if (code === null && !stopping) await space.end();
          const why = code !== null || stopping || !entry.why ? null : `This space was ended. ${entry.why} Its files are still there.`;
          leave();
          return { code: stopping ? null : code, why };
        }),
      };
    } catch (error) { leave(); throw error; }
  }

  /** A terminal in it, for this registry of terminals. */
  shell(native: string, account: string): IsolatedShell {
    return (checkout, { cols, rows }, authorized, command) => {
      let running: Awaited<ReturnType<HostSpaces["job"]>> | undefined, killed = false;
      const data: ((text: string) => void)[] = [], exits: ((code: number | null) => void)[] = [], decoder = new TextDecoder();
      const emit = (text: string) => { for (const hear of data) hear(text); };
      const note = (line: string) => emit(`\r\n\x1b[2m${line}\x1b[0m\r\n`);
      let gone = false, timer: NodeJS.Timeout | undefined;
      const exit = (code: number | null = null) => { if (gone) return; gone = true; clearTimeout(timer); for (const hear of exits) hear(code); };
      // The app asks for what a terminal says, and one that is gone says nothing.
      const last = (line: string) => { note(line); timer = setTimeout(exit, 10_000); };
      let paused = false, pending: (() => void) | undefined;
      const readNext = (resume: () => void) => { if (paused) pending = resume; else resume(); };
      // It runs inside, where a space has its own group.
      const launch = command ? commandShellLaunch("/bin/bash", [], command.text, command.token, { stopKey: true })! : { file: "/bin/bash", args: [] };
      const [shell, args] = linuxWorkload(launch.file, launch.args, undefined, null);
      const ready = this.job(native, account, checkout, [shell, ...args], { size: [cols, rows], readNext, onData: bytes => emit(decoder.decode(bytes, { stream: true })) }, () => !killed && authorized(), note).then(found => {
        running = found;
        void found.over.then(({ code, why }) => { if (why && !killed) last(why); else exit(code); });
      }).catch((error: unknown) => {
        if (!(error instanceof SpaceUnavailable) || killed) throw error;
        last(error.message);
      });
      ready.catch(() => exit());
      return {
        ready, onData: hear => { data.push(hear); }, onExit: hear => { if (gone) hear(null); else exits.push(hear); },
        pause() { paused = true; },
        resume() { paused = false; pending?.(); pending = undefined; },
        write: text => running?.job.write(text), resize: (width, height) => running?.job.resize(width, height),
        kill() { killed = true; if (timer) exit(); else running?.stop(); },
      };
    };
  }

  /** A setup or run command in it. `over`: its exit code, or null when it was stopped or its space ended. */
  async command(native: string, account: string, checkout: string, command: string, hear: (text: string) => void, authorized: () => boolean) {
    const decoder = new TextDecoder(), note = (line: string) => hear(`\n${line}\n`);
    const { stop, over } = await this.job(native, account, checkout, ["/bin/bash", "-c", command],
      { env: { ZEROS_WORKSPACE_ID: native, ZEROS_WORKTREE_PATH: "/workspace" }, onData: bytes => hear(decoder.decode(bytes, { stream: true })) }, authorized, note);
    return { stop, over: over.then(({ code, why }) => { if (why) note(why); return code; }) };
  }

  /** The one that is open for this person, for its pages. Asking opens none, and a page keeps none open. */
  openFor(native: string, account: string): Pick<Space, "pid" | "connect"> | null {
    const entry = this.entries.get(native);
    return entry?.space && entry.account === account && !entry.ending ? entry.space : null;
  }

  /** Whether one is open for this workspace, or not ended yet. */
  uses(native: string): boolean { return this.entries.has(native); }
  get active(): boolean { return this.entries.size > 0; }

  /** The workspace is gone, and so is what anybody kept in a space of it, in a while. */
  async forget(native: string): Promise<void> {
    const entry = this.entries.get(native);
    if (entry) await this.end(native, entry);
    for (const name of this.kept()) if (name.startsWith(native + ".")) this.remove(name);
  }

  /** Those whose workspace went while no host ran, and what the last one had no time to remove. */
  forgetAllBut(natives: ReadonlySet<string>): void {
    for (const name of this.kept()) if (!natives.has(name.slice(0, name.lastIndexOf(".")))) this.remove(name);
  }

  /** Nobody waits for it. What stays, the next start removes. */
  private remove(name: string): void { try { void discard(join(this.folder, name)).catch(() => {}); } catch { /* it is gone */ } }

  private kept(): string[] { try { return readdirSync(this.folder); } catch { return []; } }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all([...this.entries].map(([native, entry]) => this.end(native, entry)));
    this.watching?.stop();
    await this.grouping?.then(groups => groups.close(), () => {});
    this.grouping = this.watching = null;
    if (this.sockets) rmSync(this.sockets, { recursive: true, force: true });
    this.sockets = null;
  }
}

