import { readdir, readFile } from "node:fs/promises";

const CONCURRENT_READS = 64;
export const TERMINAL_PROCESS_TAG = "ZEROS_TERMINAL_PROCESS";
const TAG_PREFIX = `${TERMINAL_PROCESS_TAG}=`;
const DAEMON_CANDIDATES = new Set(["java", "git", "git-credential-"]);

export interface TerminalProcessScope { pid: number; tag: string; closed: boolean }
interface Process { pid: number; parent: number; session: number; tty: number; foreground: number; comm: string; identity: string }

async function readProcess(name: string): Promise<Process | undefined> {
  const stat = await readFile(`/proc/${name}/stat`, "utf8").catch(() => "");
  const close = stat.lastIndexOf(")");
  if (close < 0) return;
  const fields = stat.slice(close + 2).split(" ");
  if (fields[0] === "Z" || fields[0] === "X") return;
  const comm = stat.slice(stat.indexOf("(") + 1, close);
  return { pid: Number(name), parent: Number(fields[1]), session: Number(fields[3]), tty: Number(fields[4]),
    foreground: Number(fields[5]), comm, identity: `${fields[19]}:${comm}` };
}

async function idleDaemon({ pid, comm }: Process): Promise<boolean> {
  const [command, ...args] = (await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).split("\0");
  if (comm === "git" || comm === "git-credential-")
    return command?.split("/").at(-1) === "git-credential-cache--daemon" || args[0] === "credential-cache--daemon";
  const jar = args[args.indexOf("-jar") + 1];
  return args.includes("org.gradle.launcher.daemon.bootstrap.GradleDaemon") ||
    args.includes("com.google.devtools.build.lib.bazel.BazelServer") ||
    args.includes("-jar") && jar?.split("/").at(-1) === "A-server.jar" && args.some(arg => arg.startsWith("--max_idle_secs"));
}

export class TerminalProcessActivity {
  private readonly tags = new Map<number, { identity: string; tag?: string }>();

  async sample(shells: readonly TerminalProcessScope[]): Promise<{ working: Set<string>; foreground: Set<number> }> {
    const names = (await readdir("/proc")).filter(name => /^\d+$/.test(name));
    const processes = new Map<number, Process>();
    for (let start = 0; start < names.length; start += CONCURRENT_READS) {
      const batch = await Promise.all(names.slice(start, start + CONCURRENT_READS).map(readProcess));
      for (const process of batch) if (process) processes.set(process.pid, process);
    }
    for (const pid of this.tags.keys()) if (!processes.has(pid)) this.tags.delete(pid);

    const live = new Map(shells.filter(shell => !shell.closed).map(shell => [shell.pid, shell.tag]));
    const closed = new Set(shells.filter(shell => shell.closed).map(shell => shell.pid));
    const tags = new Map(shells.map(shell => [`${TAG_PREFIX}${shell.tag}`, shell]));
    // Session membership survives reparenting. Follow ancestry too for
    // descendants that have started a new session but are still attached.
    const owners = new Map(live), children = new Map<number, number[]>();
    for (const process of processes.values()) {
      const tag = live.get(process.session);
      if (tag) owners.set(process.pid, tag);
      const siblings = children.get(process.parent);
      if (siblings) siblings.push(process.pid);
      else children.set(process.parent, [process.pid]);
    }
    for (const [pid, tag] of owners) {
      for (const child of children.get(pid) ?? []) if (!owners.has(child)) owners.set(child, tag);
    }
    const working = new Set<string>(), foreground = new Set<number>(), candidates: Process[] = [];
    for (const process of processes.values()) {
      if (live.has(process.pid) && process.comm === "bash") {
        if (process.foreground === process.pid) foreground.add(process.pid);
        continue;
      }
      if (process.comm === "ssh-agent") continue;
      const tag = owners.get(process.pid);
      if (tag && !DAEMON_CANDIDATES.has(process.comm)) working.add(tag);
      else if (tag || process.tty === 0 || closed.has(process.session)) candidates.push(process);
    }
    // nohup and setsid keep the shell's launch environment even after losing
    // their tty and parent. Cache only the membership tag, never other values.
    for (let start = 0; start < candidates.length && working.size < shells.length; start += CONCURRENT_READS) {
      await Promise.all(candidates.slice(start, start + CONCURRENT_READS).map(async process => {
        const attached = owners.get(process.pid);
        const owner = attached ? undefined : await this.readOwner(process, tags);
        const tag = attached ?? (owner && (owner.pid !== process.pid || process.comm !== "bash") ? owner.tag : undefined);
        if (tag && !working.has(tag) && (!DAEMON_CANDIDATES.has(process.comm) || !await idleDaemon(process))) working.add(tag);
      }));
    }
    return { working, foreground };
  }

  private async readOwner({ pid, identity }: Process, shells: ReadonlyMap<string, TerminalProcessScope>): Promise<TerminalProcessScope | undefined> {
    const cached = this.tags.get(pid);
    if (cached?.identity === identity) return cached.tag ? shells.get(`${TAG_PREFIX}${cached.tag}`) : undefined;
    const entry = await readFile(`/proc/${pid}/environ`, "utf8").then(raw =>
      raw.split("\0").find(value => value.startsWith(TAG_PREFIX))).catch(() => undefined);
    const owner = entry === undefined ? undefined : shells.get(entry);
    if (!entry || owner) this.tags.set(pid, { identity, tag: owner?.tag });
    return owner;
  }
}
