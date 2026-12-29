// Memory groups below the host's own service on Linux, one for each agent, terminal and script. While memory gets short, the
// kernel is pointed to commands of the one that builds most, and once the computer stands still the host ends some of them:
// the agent goes on. systemd-oomd ends one whole group, that agent too, while the others and the service go on. The groups
// end with the service.
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, rmdirSync, writeFileSync, writeSync } from "node:fs";
import { rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { hostServiceLabel } from "./service-definition";

/** The same preference as the cloud worker. */
export const WORKLOAD_OOM_SCORE = 800;
/** The kernel ends these first. Not 1000, which a program may have chosen for itself. */
const FIRST_TO_GO = 999;
const MB = 2 ** 20, GB = 2 ** 30;
/** Ending a program that holds less, or marking all commands of a group that do, helps nobody. */
const LITTLE = 64 * MB;
const MINUTE_MS = 60_000, GONE_MS = 30_000, SELDOM_MS = 10_000, SHORT_MS = 2_000, SLOW_MS = 5_000;
/**
 * It stands still when both waited for memory for that much of the time between two looks: a program of the service, and
 * anything on the computer. Measured on 1 and 2 GB. Each alone is also reached where all goes on: 17% in the service by a
 * linker, and 94% on the computer by another service at a limit of its own. Programs that read far more files than fit can
 * reach both for two seconds. To wait until that is sure would be too late: the host itself comes to a stop.
 */
const STALLED = { service: 0.03, computer: 0.3 };

interface Places { root?: string; proc?: string; pid?: number }
const ownGroup = (proc: string) => /^0::(\/.*)$/m.exec(readFileSync(join(proc, "self/cgroup"), "utf8"))?.[1] ?? "";

/**
 * Makes the running service's group one that others fit below: the service itself moves into `host`, work goes into `work`.
 * Only where systemd leaves the group to the service (`allowed`). A step that fails takes back those before it, and then
 * everything runs in one group as before.
 */
export function enterServiceGroup(label: string, allowed: () => boolean, { root = "/sys/fs/cgroup", proc = "/proc", pid = process.pid }: Places = {}): boolean {
  const undo: (() => void)[] = [];
  try {
    const own = ownGroup(proc), base = join(root, own), host = join(base, "host"), work = join(base, "work");
    if (basename(own) !== label + ".service" || !/\bmemory\b/.test(readFileSync(join(base, "cgroup.controllers"), "utf8")) || !allowed()) return false;
    const step = (run: () => void, back: () => void) => { undo.unshift(back); run(); };
    step(() => mkdirSync(host, { recursive: true }), () => rmdirSync(host));
    // The kernel shares memory out below a group only while no program is in the group itself.
    step(() => writeFileSync(join(host, "cgroup.procs"), String(pid)), () => writeFileSync(join(base, "cgroup.procs"), String(pid)));
    step(() => writeFileSync(join(base, "cgroup.subtree_control"), "+memory"), () => writeFileSync(join(base, "cgroup.subtree_control"), "-memory"));
    step(() => mkdirSync(work, { recursive: true }), () => rmdirSync(work));
    writeFileSync(join(work, "cgroup.subtree_control"), "+memory");
    return true;
  } catch {
    for (const back of undo) try { back(); } catch { /* The program runs in either group. */ }
    return false;
  }
}

/** What stays free for the rest of the computer, so that it can still be reached. */
export const reserve = (total: number) => Math.round(Math.min(Math.max(total * 0.05, 128 * MB), GB));

const read = (...file: (string | number)[]) => { try { return readFileSync(join(...file.map(String)), "utf8"); } catch { return ""; } };
/** A program that was updated while it runs is still the same one. */
const link = (...file: (string | number)[]) => { try { return readlinkSync(join(...file.map(String))).replace(/ \(deleted\)$/, ""); } catch { return ""; } };
/** NaN where the file doesn't say, and then nothing is short. */
const number = (text: string, name: string) => Number(new RegExp(`^${name}:?\\s+(\\d+)`, "m").exec(text)?.[1]);
/** An agent, a script and a command of Cursor's have a supervisor above them, a terminal has none. */
type Kind = "agent" | "script" | "command" | "shell";
/** `holds`: what it gives back when it ends, so without files. */
interface Program { id: number; parent: number; start: string; name: string; holds: number; user: number; shell: boolean }
/**
 * The group whose commands hold most, none where that is little. `rest`: what each group held at that time besides its commands,
 * where it was looked at.
 */
interface Most { at: number; group: string; commands: Program[]; rest: Map<string, number> }
/** A time, and for how many ms at least one program had waited for memory by then. NaN where the kernel doesn't measure it. */
interface Wait { at: number; service: number; computer: number }
const stalled = (from: Wait, to: Wait) => (["service", "computer"] as const).every(one => to[one] - from[one] >= STALLED[one] * Math.max(to.at - from.at, SHORT_MS));
interface GroupDeps { root?: string; proc?: string; pid?: number; remove?: (dir: string) => Promise<void>; kill?: (pid: number, signal: "SIGKILL") => void; say?: (line: string) => void; now?: () => number }

export class HostGroups {
  private readonly work: string;
  private readonly deps: Required<GroupDeps>;
  /** Made since the last tidying. Their program may still have to join. */
  private made = new Set<string>();
  private count = 0;
  private timer?: NodeJS.Timeout;
  private tidied = 0;
  /** The service and what is above it, where an administrator set a limit. */
  private limited: string[] = [];
  /** Groups with programs that may carry the mark, also an earlier host's. */
  private readonly marked: Set<string>;
  /** The end of the last look, where that found too little available. */
  private short?: Wait;
  private began = 0;
  /** From the last look that got through. */
  private most?: Most;
  /** When all programs were last read because nothing could be ended. */
  private again = 0;
  /** Each is tried once. `sent`: when the signal went through. */
  private tried: (Program & { sent?: number })[] = [];

  constructor(work: string, deps: GroupDeps = {}) {
    this.work = work;
    this.deps = { root: "/sys/fs/cgroup", proc: "/proc", pid: process.pid, remove: rmdir, kill: process.kill, say: () => {}, now: Date.now, ...deps };
    this.marked = new Set(this.groups());
    this.start(0);
  }

  /** A new group for one program, which joins it by itself. */
  create(kind: Kind): string | null {
    const path = join(this.work, `${kind}-${this.deps.pid}-${++this.count}`);
    try { mkdirSync(path); } catch { return null; }
    this.made.add(path);
    this.start(0);
    return path;
  }

  /** Looks as long as there is a group. */
  private start(after: number): void {
    this.timer ??= setTimeout(() => void this.look().then(next => { this.timer = undefined; if (next !== null || this.made.size) this.start(next ?? 0); }), after).unref();
  }

  /** In how many milliseconds to look again; null without a group. Whatever goes wrong, the next look finds it new. */
  async look(): Promise<number | null> {
    this.began = this.deps.now();
    let next = SELDOM_MS, short = false;
    try {
      if (!this.short && this.began - this.tidied >= MINUTE_MS && !await this.tidy()) return null;
      const { total, available, left, lacks } = this.memory();
      // Programs that take less than 1 GB a second are seen before memory is short.
      next = left < 0 ? SHORT_MS : Math.min(Math.max(250, left / MB), SELDOM_MS) || SELDOM_MS;
      // What was ended has to show first, but not for ever.
      short = lacks > 0 && !this.tried.some(one => this.began - one.sent! < GONE_MS && this.same(one)?.holds);
      // Before anything else, and with what is known: every file takes long to read by now, and all programs take half a minute.
      if (short && this.most && this.began - this.most.at <= MINUTE_MS && this.short && stalled(this.short, this.wait())) {
        if (this.end(this.most, available, lacks)) {
          short = false;
          return next;
        }
        // Another group may hold most by now, so all is read again at once, and then not for half a minute, whatever the reason was.
        if (this.began - this.again > GONE_MS) this.again = this.began;
      }
      // The more the host reads by now, the later the kernel gets to end something. So what is known is kept for a while.
      if (lacks > 0 && this.again !== this.began && this.most && this.began - Math.max(this.most.at, this.again) <= GONE_MS) return next;
      const most = this.most = left < Math.min(total / 4, 4 * GB) ? await this.findMost() : undefined;
      // Until none is found: one may have started from a program that still had the mark.
      for (const group of this.marked) if (group !== most?.group && !await this.score(group, FIRST_TO_GO, WORKLOAD_OOM_SCORE)) this.marked.delete(group);
      if (most?.group) {
        this.marked.add(most.group);
        await this.score(most.group, WORKLOAD_OOM_SCORE, FIRST_TO_GO, most.commands.map(one => one.id));
        // Ends nothing. Once memory is gone, what runs for the first time takes half a minute or never gets through.
        this.end(most, available, Infinity);
      }
    } catch { /* The next look is as good. */ } finally { this.short = short ? this.wait() : undefined; }
    return next;
  }

  /** Reading 1,000 programs takes 12 ms, so the host gets its turns in between. It stops where the computer has got too slow. */
  private async each<T>(all: readonly T[], act: (one: T) => void): Promise<void> {
    for (const [at, one] of all.entries()) {
      if (at % 50 === 49) await setImmediate();
      if (this.deps.now() - this.began > SLOW_MS) throw Error("slow");
      act(one);
    }
  }

  /** Removes what nothing uses. Whether a group is left. */
  private async tidy(): Promise<boolean> {
    const { made } = this;
    [this.tidied, this.made, this.limited] = [this.deps.now(), new Set(), []];
    // Refused while anything runs in it.
    for (const group of this.groups()) if (!made.has(group)) await this.deps.remove(group).catch(() => {});
    for (let dir = dirname(this.work); existsSync(join(dir, "memory.max")); dir = dirname(dir)) if (!read(dir, "memory.max").startsWith("max")) this.limited.push(dir);
    return made.size + this.groups().length > 0;
  }

  private groups = () => readdirSync(this.work, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(this.work, entry.name));
  private ids(group: string): number[] | undefined {
    try { return readFileSync(join(group, "cgroup.procs"), "utf8").split("\n").filter(Boolean).map(Number); } catch { return; }
  }
  private inside = (id: number, group: string) => readFileSync(join(this.deps.proc, String(id), "cgroup"), "utf8").split("\n").includes("0::" + group.slice(this.deps.root.length));
  private wait(): Wait {
    const waited = (...file: string[]) => Number(/^some .*total=(\d+)/m.exec(read(...file))?.[1]) / 1_000;
    return { at: this.deps.now(), service: waited(dirname(this.work), "memory.pressure"), computer: waited(this.deps.proc, "pressure/memory") };
  }
  /** A number belongs to a program only together with its start. */
  private same(one: Program): Program | undefined {
    const now = this.program(one.id);
    return now?.start === one.start ? now : undefined;
  }

  /**
   * `available` is the computer's, and so is `lacks`: what is missing of the reserve once swap is used up, and the kernel can't
   * help itself any more. `left` is above the reserve, and counts each limit too. At a limit the kernel ends something by
   * itself, and the rest of the computer goes on.
   */
  private memory(limited = this.limited) {
    const info = read(this.deps.proc, "meminfo"), zfs = read(this.deps.proc, "spl/kstat/zfs/arcstats");
    const [swap, swapFree] = ["SwapTotal", "SwapFree"].map(name => number(info, name)) as [number, number];
    let [total, available] = ["MemTotal", "MemAvailable"].map(name => number(info, name) * 1024) as [number, number];
    // ZFS gives its cache back down to c_min, but the kernel counts all of it as used. A line is name, type, value.
    available += Math.max(number(zfs, "size +\\d+") - number(zfs, "c_min +\\d+"), 0) || 0;
    const lacks = swapFree * 10 <= swap && swapFree * 1_024 < reserve(total) ? reserve(total) - available : 0;
    let least = available;
    for (const dir of limited) {
      const limit = parseInt(read(dir, "memory.max")), stat = read(dir, "memory.stat");
      if (!limit) continue;
      total = Math.min(total, limit);
      least = Math.min(least, ["active_file", "inactive_file", "slab_reclaimable"].reduce((sum, name) => sum + number(stat, name), limit - parseInt(read(dir, "memory.current"))));
    }
    return { total, available, left: least - reserve(total), lacks };
  }

  private program(id: number): Program | undefined {
    // The start first: should another program get the number in between, the start isn't its own and it is left alone.
    const stat = read(this.deps.proc, id, "stat"), status = read(this.deps.proc, id, "status");
    if (!stat || !status) return;
    const [, , parent, , session, terminal, ...rest] = stat.slice(stat.lastIndexOf(")")).split(" ");
    return { id, parent: Number(parent), start: rest[14]!, user: number(status, "Uid"), shell: Number(session) === id && terminal !== "0", name: /^Name:\s+(.*)/.exec(status)?.[1] ?? "", holds: (number(status, "RssAnon") || 0) * 1024 };
  }

  /** Programs are read only where they can change the answer. */
  private async findMost(): Promise<Most> {
    const most: Most = { at: this.began, group: "", commands: [], rest: new Map() };
    let largest = 0;
    for (const { group, anon } of this.groups().map(group => ({ group, anon: number(read(group, "memory.stat"), "anon") || 0 })).sort((a, b) => b.anon - a.anon)) {
      if (anon <= largest) break;
      const commands = await this.commands(group), holds = Math.min(anon, commands.reduce((sum, one) => sum + one.holds, 0));
      most.rest.set(group, anon - holds);
      if (holds > largest) [most.group, most.commands, largest] = [group, commands, holds];
    }
    return largest >= LITTLE ? most : { ...most, group: "", commands: [] };
  }

  /**
   * All but what the host never ends: the first program, and the agent or script that a supervisor starts. OpenCode and
   * Antigravity run the chat in a second one of themselves, and a wrapper passes its own input on to the agent. MCP servers
   * and commands have neither. A Node below a Node can be anything. A shell in a terminal can be further down.
   *
   * None at all where not every program is seen: then it could be the agent.
   */
  private async commands(group: string): Promise<Program[]> {
    const programs: Program[] = [], { proc, pid } = this.deps, kind = basename(group).split("-")[0];
    const ids = this.ids(group);
    let hidden = !ids;
    await this.each(ids ?? [], id => { const one = this.program(id); if (one) programs.push(one); else hidden ||= existsSync(join(proc, String(id))); });
    const own = new Set(programs.filter(one => one.parent === pid)), first = [...own], chat = link(proc, first[0]?.id ?? "", "fd/0");
    const agent = (parent: Program, one: Program) => {
      const exe = link(proc, one.id, "exe");
      return exe === link(proc, parent.id, "exe") && !basename(exe).startsWith("node") || /^(?:socket|pipe):/.test(chat) && link(proc, one.id, "fd/0") === chat;
    };
    // Those added on the way are looked at too.
    for (const parent of own) for (const one of programs) if (one.parent === parent.id && (first.includes(parent) ? kind === "agent" || kind === "script" : kind === "agent" && agent(parent, one))) own.add(one);
    return hidden || !first.length ? [] : programs.filter(one => !own.has(one) && this.may(one));
  }
  private may = (one: Program) => !one.shell && one.user === process.getuid!();

  /** Gives the score `to` to those that have exactly `from`. Whether there is something left to do. */
  private async score(group: string, from: number, to: number, ids?: readonly number[]): Promise<boolean> {
    ids ??= this.ids(group);
    // A list that can't be read now isn't an empty one.
    let found = !ids && existsSync(group);
    await this.each(ids ?? [], id => {
      let file: number | undefined;
      try {
        // Opened before the check: if the number is another program's by then, writing to this one fails.
        file = openSync(join(this.deps.proc, String(id), "oom_score_adj"), "r+");
        if (Number(readFileSync(file, "utf8")) !== from || !this.inside(id, group)) return;
        writeSync(file, String(to), 0);
        found = true;
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        // It ended.
        if (code === "ENOENT" || code === "ESRCH") return;
        // One of this account can refuse for a while. Another account's is left alone.
        found ||= code !== "EACCES" && code !== "EPERM" || this.program(id)?.user === process.getuid!() && Number(read(this.deps.proc, id, "oom_score_adj") || from) === from;
      } finally { if (file !== undefined) closeSync(file); }
    });
    return found;
  }

  /**
   * Before the computer stands still, which is before the kernel acts. At once and not with a request: a program needs memory
   * to end by itself, and may refuse. Its agent sees a command that failed. Whether it ended something.
   */
  private end({ group, commands, rest }: Most, available: number, lacks: number): boolean {
    const size = (bytes: number) => `${Math.round(bytes / MB)} MB`, names: string[] = [];
    const holds = (one: string) => number(read(one, "memory.stat"), "anon") - (rest.get(one) ?? 0), now = holds(group);
    this.tried = this.tried.filter(one => this.same(one));
    // By what they hold now: one that was small when all were read can be the biggest.
    const big = commands.filter(one => !this.tried.some(({ id, start }) => id === one.id && start === one.start)).flatMap(one => this.same(one) ?? []).filter(one => one.holds >= LITTLE).sort((a, b) => b.holds - a.holds);
    if (!(Math.min(now, big.reduce((sum, one) => sum + one.holds, 0)) >= lacks)) return false;
    // Another one may hold more by now. Also where a file can't be read.
    if (!this.groups().every(one => one === group || holds(one) <= now)) return false;
    let freed = 0;
    for (const { id, name, start } of big) try {
      // As it is now.
      const one: HostGroups["tried"][number] | undefined = this.program(id);
      if (one?.start !== start || one.holds < LITTLE || !this.may(one) || !this.inside(id, group)) continue;
      // What was freed can show already, so it is taken off only from what was missing before the first one. Also where a number can't be read.
      const still = this.memory([]).lacks;
      if (!freed) lacks = Math.min(lacks, still);
      if (!(lacks > freed && still > 0)) break;
      this.tried.push(one);
      this.deps.kill(id, "SIGKILL");
      one.sent = this.deps.now();
      freed += one.holds;
      names.push(`${name} (${size(one.holds)})`);
    } catch { /* It ended, or it may not be ended. */ }
    if (names.length) this.deps.say(`Memory was short, with ${size(available)} available. Ended in ${basename(group)}: ${names.join(", ")}.`);
    return names.length > 0;
  }
}

let open: HostGroups | null = null;
export const workloadGroup = (kind: Kind = "shell"): string | null => open?.create(kind) ?? null;
/** What a session starts. Each command of Cursor's comes from the host itself, as `sh -c`, and an agent never does. */
export const sessionKind = ({ command, args }: { command: string; args: readonly string[] }): Kind => /\/(?:ba)?sh$/.test(command) && args[0] === "-c" ? "command" : "agent";

/** Once for each start of the host. `say`: for its log, why there are none and what was ended. */
export function openHostGroups(say: (line: string) => void, { root = "/sys/fs/cgroup", proc = "/proc" }: Places = {}): HostGroups | null {
  open = null;
  if (process.platform !== "linux") return null;
  try {
    const own = ownGroup(proc), service = dirname(own);
    if (basename(own) !== "host" || !basename(service).startsWith(hostServiceLabel("")) || !service.endsWith(".service"))
      throw Error(own.includes(hostServiceLabel("")) ? "systemd doesn't let this service divide its memory" : "the host doesn't run as a systemd service of its own");
    open = new HostGroups(join(root, service, "work"), { root, proc, say });
  } catch (error) { say(`Agents share one memory group here: ${error instanceof Error && !("code" in error) ? error.message : "it can't be divided"}.`); }
  return open;
}
