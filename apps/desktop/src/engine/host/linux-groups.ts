// Memory groups below the host's own service on Linux, one for each agent, terminal and script. Whatever takes too much
// memory ends alone, by the kernel and by systemd-oomd alike. They are part of the service, so they end with it.
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { readdir, readFile, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { hostServiceLabel } from "./service-definition";

/** The same preference as the cloud worker. */
export const WORKLOAD_OOM_SCORE = 800;
const FIRST_TO_GO = 1000, MB = 2 ** 20, GB = 2 ** 30;
/** Of each group, others can't push this much out. An idle agent lives with it. */
const PROTECTED = 256 * MB;
/** How long a program has to join the group made for it. */
const JOIN_MS = 60_000, SELDOM_MS = 10_000;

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

export interface Memory {
  total: number; available: number; swapFree: number;
  /** What all groups hold and can't be reclaimed. Their files are part of `available` already. */
  held: number;
  groups: number;
  /** What the commands of one build give back, where one may end. */
  mayEnd: number;
}

/** What all groups may use together. Less than they hold only by what is missing, and only from swap or from one build. */
export function workLimit({ total, available, swapFree, held, groups, mayEnd }: Memory): number {
  const kept = reserve(total), left = available - kept, half = Math.floor(kept / 2);
  // At exactly what they hold, the next small step ends something. Without a build that would be an agent.
  const more = swapFree > 2 * kept || mayEnd >= Math.max(-left, half) ? left : Math.max(left, half);
  return Math.max(held + more, Math.min(held, groups * PROTECTED));
}

const number = (text: string, name: string) => Number(new RegExp(`^${name}:?\\s+(\\d+)`, "m").exec(text)?.[1] ?? 0);
async function heldBy(group: string): Promise<number> {
  const [current, stat] = await Promise.all(["memory.current", "memory.stat"].map(name => readFile(join(group, name), "utf8")));
  return Math.max(0, Number(current) - ["active_file", "inactive_file", "slab_reclaimable"].reduce((sum, name) => sum + number(stat!, name), 0));
}

interface GroupDeps { proc?: string; pid?: number; remove?: (dir: string) => Promise<void>; now?: () => number }

export class HostGroups {
  /** The new ones, which their program may still have to join. */
  private readonly made = new Map<string, number>();
  private count = 0;
  private timer?: NodeJS.Timeout;
  private looking = false;
  /** Whether a program may still be marked, also by an earlier host. */
  private marked = true;
  /** The group whose commands go first. */
  private pays?: string;
  private missing = 0;
  private readonly deps: Required<GroupDeps>;

  constructor(private readonly work: string, deps: GroupDeps = {}) {
    this.deps = { proc: "/proc", pid: process.pid, remove: rmdir, now: Date.now, ...deps };
  }

  /** A new group for one program, which joins it by itself. `supervised`: it starts the agent or script as its child. */
  create(supervised = false): string | null {
    const name = `${supervised ? "agent" : "shell"}-${this.deps.pid}-${++this.count}`, path = join(this.work, name);
    try {
      mkdirSync(path);
      this.made.set(name, this.deps.now());
      writeFileSync(join(path, "memory.low"), String(PROTECTED));
    } catch { if (!this.made.has(name)) return null; }
    this.start();
    return path;
  }

  /** Looks as long as there is a group. */
  start(): void {
    if (this.timer || this.looking) return;
    this.looking = true;
    void this.look().then(next => {
      this.looking = false;
      if (next !== null) this.timer = setTimeout(() => { this.timer = undefined; this.start(); }, next).unref();
    });
  }

  stop(): void { clearTimeout(this.timer); this.timer = undefined; }

  /** In how many milliseconds to look again; null without a group. Whatever goes wrong, the next look finds it new. */
  async look(): Promise<number | null> {
    try {
      const groups = await this.groups();
      if (!groups.length && !this.made.size) return null;
      const [memory, held] = await Promise.all([readFile(join(this.deps.proc, "meminfo"), "utf8"), heldBy(this.work)]);
      const [total, available, swapFree] = ["MemTotal", "MemAvailable", "SwapFree"].map(name => number(memory, name) * 1024) as [number, number, number];
      const kept = reserve(total), left = available - kept, short = left < Math.max(total / 4, Math.min(total / 3, GB));
      // Before the limit: from then on the kernel may choose.
      const commands = short || this.marked ? await this.mark(groups, short, kept / 2) : 0;
      // Not for a single moment, and what has just ended must show first.
      this.missing = left < 0 ? this.missing + 1 : 0;
      const limit = workLimit({ total, available, swapFree, held, groups: groups.length, mayEnd: this.missing === 1 ? 0 : commands });
      if (limit < held) this.missing = 0;
      await writeFile(join(this.work, "memory.max"), String(limit));
      // Programs that take less than 5 GB a second are seen before memory is short.
      return short ? 1_000 : Math.min(Math.max(1_000, left / GB * 200), SELDOM_MS);
    } catch { return SELDOM_MS; }
  }

  private async groups(): Promise<string[]> {
    const found: string[] = [];
    for (const [name, at] of this.made) if (this.deps.now() - at > JOIN_MS) this.made.delete(name);
    for (const entry of await readdir(this.work, { withFileTypes: true })) if (entry.isDirectory()) {
      const path = join(this.work, entry.name);
      // Refused while anything runs in it.
      if (!this.made.has(entry.name)) try { await this.deps.remove(path); continue; } catch { /* It is used. */ }
      found.push(path);
    }
    return found;
  }

  /**
   * The kernel ends the biggest program first, which can be an agent. While memory is short, the commands of the group whose
   * commands hold most go first. Once they hold `enough` to help, the agents and terminals themselves stand just behind the
   * host: 200 points are only a fifth of the limit, and an agent can be bigger than a compiler by more. Returns what those
   * commands hold.
   */
  private async mark(groups: readonly string[], short: boolean, enough: number): Promise<number> {
    const { proc, pid } = this.deps, read = (...file: string[]) => readFile(join(...file), "utf8").catch(() => "");
    const looked = await Promise.all(groups.map(async group => {
      const programs = await Promise.all((await read(group, "cgroup.procs")).split("\n").filter(Boolean).map(async id => {
        const status = await read(proc, id, "status");
        return { id: Number(id), parent: number(status, "PPid"), holds: number(status, "VmRSS") * 1024 };
      }));
      // The agent itself is its supervisor's child.
      const first = new Set(programs.filter(one => one.parent === pid).map(one => one.id)), supervised = basename(group).startsWith("agent");
      const commands = new Set(programs.filter(one => !first.has(one.id) && !(supervised && first.has(one.parent))));
      return { group, programs, commands, holds: [...commands].reduce((sum, one) => sum + one.holds, 0) };
    }));
    const most = looked.reduce<typeof looked[number] | undefined>((top, one) => one.holds > (top?.holds ?? 0) ? one : top, undefined);
    // One build that has given something back goes on paying, not the next one.
    const before = looked.find(one => one.group === this.pays), pays = !short ? undefined : before && before.holds * 2 > (most?.holds ?? 0) ? before : most;
    this.pays = pays?.group;
    // An odd number, so that what a program has chosen for itself stays.
    const behind = Math.min(Number(await read(proc, String(pid), "oom_score_adj")) + 101, WORKLOAD_OOM_SCORE);
    let marked = false;
    for (const group of looked) for (const program of group.programs) {
      const command = group.commands.has(program), file = join(proc, String(program.id), "oom_score_adj"), score = Number(await read(file));
      const wanted = command ? group === pays ? FIRST_TO_GO : WORKLOAD_OOM_SCORE : pays && pays.holds >= enough ? behind : WORKLOAD_OOM_SCORE;
      if (score !== wanted && (wanted === FIRST_TO_GO || [behind, WORKLOAD_OOM_SCORE, FIRST_TO_GO].includes(score))) await writeFile(file, String(wanted)).catch(() => {});
      marked ||= wanted !== WORKLOAD_OOM_SCORE || score === FIRST_TO_GO || score === behind;
    }
    this.marked = marked;
    return pays?.holds ?? 0;
  }
}

let open: HostGroups | null = null;
export const workloadGroup = (supervised = false): string | null => open?.create(supervised) ?? null;

/** Once for each start of the host. `say`: why there are none, for its log. */
export function openHostGroups(say: (line: string) => void, { root = "/sys/fs/cgroup", proc = "/proc" }: Places = {}): HostGroups | null {
  open?.stop();
  open = null;
  if (process.platform !== "linux") return null;
  try {
    const own = ownGroup(proc), service = dirname(own);
    if (basename(own) !== "host" || !basename(service).startsWith(hostServiceLabel("")) || !service.endsWith(".service"))
      throw Error(own.includes(hostServiceLabel("")) ? "systemd doesn't let this service divide its memory" : "the host doesn't run as a systemd service of its own");
    const work = join(root, service, "work");
    writeFileSync(join(work, "memory.max"), "max");
    open = new HostGroups(work, { proc });
    open.start();
  } catch (error) { say(`Agents share one memory group here: ${error instanceof Error && !("code" in error) ? error.message : "it can't be divided"}.`); }
  return open;
}
