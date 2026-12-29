// Memory groups below the host's own service on Linux, one for each agent, terminal and script. When memory runs out, the
// host and then the kernel end commands of the one that builds most, and its agent goes on. systemd-oomd ends one whole
// group: that agent too, while the others and the service go on. The groups end with the service.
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
/** Ending a program or all commands of a group that hold less helps nobody. A terminal's shell is such a program. */
const LITTLE = 16 * MB, FEW = 64 * MB;
const TIDY_MS = 60_000, SELDOM_MS = 10_000;

interface Places { root?: string; proc?: string; pid?: number }
const ownGroup = (proc: string) => /^0::(\/.*)$/m.exec(readFileSync(join(proc, "self/cgroup"), "utf8"))?.[1] ?? "";

/**
 * Makes the running service's group one that others fit below: the service itself moves into `host`, work goes into `work`.
 * Only where systemd leaves the group to the service (`allowed`). A step that fails takes back those before it, and then
 * everything runs in one group as before.
 *
 * Returns what takes the division back, for the service's end. systemd 249 and 255 can start it again while a program of it
 * still ends, and a divided group refuses the new one.
 */
export function enterServiceGroup(label: string, allowed: () => boolean, { root = "/sys/fs/cgroup", proc = "/proc", pid = process.pid }: Places = {}): (() => void) | null {
  const undo: (() => void)[] = [];
  try {
    const own = ownGroup(proc), base = join(root, own), host = join(base, "host"), work = join(base, "work");
    if (basename(own) !== label + ".service" || !/\bmemory\b/.test(readFileSync(join(base, "cgroup.controllers"), "utf8")) || !allowed()) return null;
    const step = (run: () => void, back: () => void) => { undo.unshift(back); run(); };
    step(() => mkdirSync(host, { recursive: true }), () => rmdirSync(host));
    // The kernel shares memory out below a group only while no program is in the group itself.
    step(() => writeFileSync(join(host, "cgroup.procs"), String(pid)), () => writeFileSync(join(base, "cgroup.procs"), String(pid)));
    step(() => writeFileSync(join(base, "cgroup.subtree_control"), "+memory"), () => writeFileSync(join(base, "cgroup.subtree_control"), "-memory"));
    step(() => mkdirSync(work, { recursive: true }), () => rmdirSync(work));
    writeFileSync(join(work, "cgroup.subtree_control"), "+memory");
    return () => { for (const dir of [work, base]) try { writeFileSync(join(dir, "cgroup.subtree_control"), "-memory"); } catch { /* It is gone. */ } };
  } catch {
    for (const back of undo) try { back(); } catch { /* The program runs in either group. */ }
    return null;
  }
}

/** What stays free for the rest of the computer, so that it can still be reached. */
export const reserve = (total: number) => Math.round(Math.min(Math.max(total * 0.05, 128 * MB), GB));

const read = (...file: (string | number)[]) => { try { return readFileSync(join(...file.map(String)), "utf8"); } catch { return ""; } };
/** A program that was updated while it runs is still the same one. */
const link = (...file: (string | number)[]) => { try { return readlinkSync(join(...file.map(String))).replace(/ \(deleted\)$/, ""); } catch { return ""; } };
/** NaN where the file doesn't say, and then nothing is short. */
const number = (text: string, name: string) => Number(new RegExp(`^${name}:?\\s+(\\d+)`, "m").exec(text)?.[1]);
/** Reading 1,000 programs takes 12 ms, so the host gets its turns in between. */
async function each<T>(all: readonly T[], act: (one: T) => void): Promise<void> {
  for (const [at, one] of all.entries()) { if (at % 50 === 49) await setImmediate(); act(one); }
}

/** An agent, a script and a command of Cursor's have a supervisor above them, a terminal has none. */
type Kind = "agent" | "script" | "command" | "shell";
/** `holds`: what it gives back when it ends, so without files. */
interface Program { id: number; parent: number; start: string; name: string; holds: number }
interface GroupDeps { proc?: string; pid?: number; remove?: (dir: string) => Promise<void>; kill?: (pid: number, signal: "SIGKILL") => void; say?: (line: string) => void; now?: () => number }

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
  /** Looks in a row with too little available. */
  private low = 0;
  private ended: Program[] = [];

  constructor(work: string, deps: GroupDeps = {}) {
    this.work = work;
    this.deps = { proc: "/proc", pid: process.pid, remove: rmdir, kill: process.kill, say: () => {}, now: Date.now, ...deps };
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
    try {
      if (this.deps.now() - this.tidied >= TIDY_MS && !await this.tidy()) return null;
      const { total, left, swap, swapFree } = this.memory(), most = left < Math.min(total / 4, 4 * GB) ? await this.most() : undefined;
      // Until none is found: one may have started from a program that still had the mark.
      for (const group of this.marked) if (group !== most?.group && !await this.score(group, this.ids(group), FIRST_TO_GO, WORKLOAD_OOM_SCORE)) this.marked.delete(group);
      if (most) {
        this.marked.add(most.group);
        await this.score(most.group, most.commands.map(one => one.id), WORKLOAD_OOM_SCORE, FIRST_TO_GO);
      }
      // As long as there is swap, the kernel can help itself.
      const full = swapFree * 10 <= swap;
      // Not for a single moment, and what was ended has to show first.
      this.low = full && left < 0 && !this.ended.some(one => this.same(one)?.holds) ? this.low + 1 : 0;
      if (most && this.low >= 2) this.end(most);
      // Programs that take less than 1 GB a second are seen before memory is short.
      return Math.min(Math.max(full ? 250 : 1_000, left / MB), SELDOM_MS) || SELDOM_MS;
    } catch { return SELDOM_MS; }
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
  private ids = (group: string) => read(group, "cgroup.procs").split("\n").filter(Boolean).map(Number);
  private inside = (id: number, group: string) => read(this.deps.proc, id, "cgroup").trimEnd().endsWith(`/${basename(this.work)}/${basename(group)}`);
  /** A number belongs to a program only together with its start. */
  private same(one: Program): Program | undefined {
    const now = this.program(one.id);
    return now?.start === one.start ? now : undefined;
  }

  /** The smallest of what the computer has and what each limit leaves. `left`: above the reserve. */
  private memory() {
    const info = read(this.deps.proc, "meminfo"), zfs = read(this.deps.proc, "spl/kstat/zfs/arcstats");
    let [total, available, swap, swapFree] = ["MemTotal", "MemAvailable", "SwapTotal", "SwapFree"].map(name => number(info, name) * 1024) as [number, number, number, number];
    // ZFS gives its cache back down to c_min, but the kernel counts all of it as used. A line is name, type, value.
    available += Math.max(number(zfs, "size +\\d+") - number(zfs, "c_min +\\d+"), 0) || 0;
    for (const dir of this.limited) {
      const limit = parseInt(read(dir, "memory.max")), stat = read(dir, "memory.stat");
      if (!limit) continue;
      total = Math.min(total, limit);
      available = Math.min(available, ["active_file", "inactive_file", "slab_reclaimable"].reduce((sum, name) => sum + number(stat, name), limit - parseInt(read(dir, "memory.current"))));
    }
    return { total, available, kept: reserve(total), left: available - reserve(total), swap, swapFree };
  }

  private program(id: number): Program | undefined {
    // The start first: should another program get the number in between, the start isn't its own and it is left alone.
    const stat = read(this.deps.proc, id, "stat"), status = read(this.deps.proc, id, "status");
    if (!stat || !status) return;
    return { id, parent: number(status, "PPid"), start: stat.slice(stat.lastIndexOf(")")).split(" ")[20]!, name: /^Name:\s+(.*)/.exec(status)?.[1] ?? "", holds: (number(status, "RssAnon") || 0) * 1024 };
  }

  /** The group whose commands hold most. Programs are read only where they can change the answer. */
  private async most() {
    let most = { group: "", commands: [] as Program[], holds: 0 };
    for (const { group, anon } of this.groups().map(group => ({ group, anon: number(read(group, "memory.stat"), "anon") || 0 })).sort((a, b) => b.anon - a.anon)) {
      if (anon <= most.holds) break;
      const commands = await this.commands(group), holds = Math.min(anon, commands.reduce((sum, one) => sum + one.holds, 0));
      if (holds > most.holds) most = { group, commands, holds };
    }
    return most.holds >= FEW ? most : undefined;
  }

  /**
   * All but what the host never ends: the first program, and the agent or script that a supervisor starts. OpenCode and
   * Antigravity run the chat in a second one of themselves, and a wrapper passes its own input on to the agent. MCP servers
   * and commands have neither. A Node below a Node can be anything.
   */
  private async commands(group: string): Promise<Program[]> {
    const programs: Program[] = [], { proc, pid } = this.deps, kind = basename(group).split("-")[0];
    await each(this.ids(group), id => { const one = this.program(id); if (one) programs.push(one); });
    const own = new Set(programs.filter(one => one.parent === pid)), first = [...own], chat = link(proc, first[0]?.id ?? "", "fd/0");
    const agent = (parent: Program, one: Program) => {
      const exe = link(proc, one.id, "exe");
      return exe === link(proc, parent.id, "exe") && !basename(exe).startsWith("node") || /^(?:socket|pipe):/.test(chat) && link(proc, one.id, "fd/0") === chat;
    };
    // Those added on the way are looked at too.
    for (const parent of own) for (const one of programs) if (one.parent === parent.id && (first.includes(parent) ? kind === "agent" || kind === "script" : kind === "agent" && agent(parent, one))) own.add(one);
    return programs.filter(one => !own.has(one));
  }

  /** Gives the score `to` to those that have exactly `from`. Whether there was one. */
  private async score(group: string, ids: readonly number[], from: number, to: number): Promise<boolean> {
    let found = false;
    await each(ids, id => {
      let file: number | undefined;
      try {
        // Opened before the check: if the number is another program's by then, writing to this one fails.
        file = openSync(join(this.deps.proc, String(id), "oom_score_adj"), "r+");
        if (Number(readFileSync(file, "utf8")) !== from || !this.inside(id, group)) return;
        writeSync(file, String(to), 0);
        found = true;
      } catch { /* It ended, or it is another account's. */ } finally { if (file !== undefined) closeSync(file); }
    });
    return found;
  }

  /**
   * Before the computer stalls, which is before the kernel acts. At once and not with a request: a program needs memory to
   * end by itself, and may refuse. Its agent sees a command that failed.
   */
  private end({ group, commands, holds }: { group: string; commands: Program[]; holds: number }): void {
    // Once more: on a computer that is nearly out of memory, reading the programs can take seconds.
    const { available, kept, left } = this.memory(), big = commands.filter(one => one.holds >= LITTLE).sort((a, b) => b.holds - a.holds), size = (bytes: number) => `${Math.round(bytes / MB)} MB`;
    let missing = -left;
    if (missing <= 0 || Math.min(holds, big.reduce((sum, one) => sum + one.holds, 0)) < Math.max(missing, kept / 2)) return;
    [this.low, this.ended] = [0, []];
    for (const one of big) if (missing > 0 && this.same(one) && this.inside(one.id, group)) try {
      this.deps.kill(one.id, "SIGKILL");
      this.ended.push(one);
      missing -= one.holds;
    } catch { /* It ended, or it is another account's. */ }
    this.deps.say(`Memory was short, with ${size(available)} available. Ended in ${basename(group)}: ${this.ended.map(one => `${one.name} (${size(one.holds)})`).join(", ") || "nothing"}.`);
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
    open = new HostGroups(join(root, service, "work"), { proc, say });
  } catch (error) { say(`Agents share one memory group here: ${error instanceof Error && !("code" in error) ? error.message : "it can't be divided"}.`); }
  return open;
}
