import { existsSync, readFileSync } from "node:fs";

/** What one line of /proc/<pid>/stat says. `startTime`, in clock ticks since the computer started, tells one process from the
 * next that gets its number. */
export interface ProcessStat { comm: string; state: string; ppid: number; group: number; session: number; startTime: string; fields: readonly string[] }

/** The name stands in parentheses and may hold spaces and parentheses itself: the other fields follow the last one. */
export function parseProcessStat(line: string): ProcessStat {
  const close = line.lastIndexOf(")"), fields = line.slice(close + 2).split(" ");
  return { comm: line.slice(line.indexOf("(") + 1, close), state: fields[0] ?? "", ppid: Number(fields[1]), group: Number(fields[2]),
    session: Number(fields[3]), startTime: fields[19] ?? "", fields };
}

/** At once, for a look right before a signal. Undefined: there is no such process. */
export function processStat(pid: number): ProcessStat | undefined {
  try { return parseProcessStat(readFileSync(`/proc/${pid}/stat`, "latin1")); } catch { return undefined; }
}

/** False on a computer without /proc, as a Mac is. */
export const hasProcessStats = (): boolean => existsSync("/proc/self/stat");
