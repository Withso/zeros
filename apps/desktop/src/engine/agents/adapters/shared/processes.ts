import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

export interface ProcessRow { parent: number; group: number; start: string; command?: string }
export type Processes = ReadonlyMap<number, ProcessRow>;

/** How long a program may take to end by itself, and how long to wait for the last of it. */
const FORCE_MS = 2_000, GIVE_UP_MS = 7_000;
const ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+(?:\s+\S+){4})(?:\s(.*))?$/;

/** `more`: with each program's command line, and on a Mac with its variables too, where it shows them. */
export async function readProcesses(more?: "command" | "variables"): Promise<Processes> {
  // Each column by itself: on a Mac everything behind the first "=" is that column's heading.
  const columns = ["pid=", "ppid=", "pgid=", "stat=", "lstart=", ...more ? ["command="] : []].flatMap(column => ["-o", column]);
  const { stdout } = await promisify(execFile)("/bin/ps", ["-A", ...more ? ["-ww"] : [], ...more === "variables" ? ["-E"] : [], ...columns],
    { env: { LC_ALL: "C" }, timeout: 5_000, maxBuffer: 64 * 1024 * 1024 });
  const rows = new Map<number, ProcessRow>();
  for (const line of stdout.split("\n")) {
    const [, pid, parent, group, state, start, command] = ROW.exec(line) ?? [];
    if (state && !state.startsWith("Z"))
      rows.set(Number(pid), { parent: Number(parent), group: Number(group), start: start!.replace(/\s+/g, " "), ...(more && { command: command ?? "" }) });
  }
  return rows;
}

export interface ProcessLook {
  processes: Processes;
  /** What has to end. What it started ends with it. */
  found: Iterable<number>;
  /** What never ends with it, whoever started it. */
  spared?: ReadonlySet<number>;
}

/**
 * Ends programs and everything they started. Each round looks again and takes all that belongs to them before it signals
 * any: a child whose parent has ended says no longer whose it was. A number counts only together with its start time.
 */
export async function endProcesses(look: () => Promise<ProcessLook>, mine = new Map<number, string>()): Promise<void> {
  const told = new Set<number>(), began = Date.now();
  for (;;) {
    const { processes, found, spared } = await look(), alive = (id: number) => mine.has(id) && processes.get(id)?.start === mine.get(id);
    for (const id of found) if (processes.has(id)) mine.set(id, processes.get(id)!.start);
    // What its programs start meanwhile is its own too, also in the group of one that ended: a number isn't given out again while its group lives.
    const group = (id: number) => mine.has(id) && (alive(id) || !processes.has(id));
    for (let grew = true; grew;) {
      grew = false;
      for (const [id, row] of processes)
        if (!mine.has(id) && !spared?.has(id) && (alive(row.parent) || row.group !== id && group(row.group))) { mine.set(id, row.start); grew = true; }
    }
    const left = [...mine.keys()].filter(alive), waited = Date.now() - began;
    if (!left.length) return;
    if (waited > GIVE_UP_MS) throw new Error("The command could not be stopped.");
    for (const id of left) if (waited > FORCE_MS || !told.has(id)) {
      told.add(id);
      try { process.kill(id, waited > FORCE_MS ? "SIGKILL" : "SIGTERM"); } catch { /* It ended. */ }
    }
    await delay(150);
  }
}
