import { readdir, readFile } from "node:fs/promises";

const CONCURRENT_READS = 64;

/** Linux keeps foreground and background jobs in the PTY's session even
 * when they move to a separate process group or outlive their parent. */
export async function workingTerminalPids(shellPids: ReadonlySet<number>): Promise<Set<number>> {
  const pids = (await readdir("/proc")).filter(name => /^\d+$/.test(name));
  const working = new Set<number>();
  for (let start = 0; start < pids.length && working.size < shellPids.size; start += CONCURRENT_READS) {
    await Promise.all(pids.slice(start, start + CONCURRENT_READS).map(async pid => {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(error => {
        if (error.code === "ENOENT" || error.code === "ESRCH" || error.code === "EACCES") return "";
        throw error;
      });
      const close = stat.lastIndexOf(")");
      if (close < 0) return;
      const [state, ppid, , sid] = stat.slice(close + 2).split(" ");
      if (state === "Z" || state === "X") return;
      const parent = Number(ppid), session = Number(sid);
      const comm = stat.slice(stat.indexOf("(") + 1, close);
      if (shellPids.has(session) && (Number(pid) !== session || comm !== "bash")) working.add(session);
      // A live child also counts if it created a session of its own.
      if (shellPids.has(parent)) working.add(parent);
    }));
  }
  return working;
}
