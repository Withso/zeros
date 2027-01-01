import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

/** The terminal a program is in. Its name, in parentheses, may hold spaces and parentheses itself. */
const sessionOf = (pid: string): number => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3]);
  } catch { return Number.NaN; }
};

function programsOf(shell: number): number[] {
  try {
    if (process.platform === "linux") return readdirSync("/proc").filter(name => /^\d+$/.test(name) && sessionOf(name) === shell).map(Number);
    const rows = execFileSync("/bin/ps", ["-A", "-o", "pid=,tty="], { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"] })
      .split("\n").map(row => row.trim().split(/\s+/)), at = rows.find(([pid]) => Number(pid) === shell)?.[1];
    // Without a terminal, "??" stands for every program that has none.
    return at && /\d$/.test(at) ? rows.filter(([, tty]) => tty === at).map(([pid]) => Number(pid)) : [];
  } catch { return []; }
}

/** Ends the shell that leads a terminal and every program in it, also those with a group of their own that ignore a hangup.
 * What left the terminal on purpose goes on, as after closing any terminal. */
export function endTerminalPrograms(shell: number): void {
  if (process.platform === "win32" || !Number.isSafeInteger(shell) || shell <= 1) return;
  const kill = (pid: number, signal: NodeJS.Signals = "SIGKILL") => { try { process.kill(pid, signal); } catch { /* It is gone. */ } };
  // Halted first, so that it starts nothing more while the others end.
  kill(shell, "SIGSTOP");
  for (const pid of programsOf(shell)) if (pid !== shell) kill(pid);
  kill(-shell);
}
