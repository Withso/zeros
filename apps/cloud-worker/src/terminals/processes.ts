import { readdirSync, readFileSync } from "node:fs";

/** The session a process belongs to. Its name, in parentheses, may hold spaces and parentheses itself. */
const sessionOf = (pid: string): number => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3]);
  } catch { return Number.NaN; }
};
const kill = (pid: number): void => { try { process.kill(pid, "SIGKILL"); } catch { /* Already gone. */ } };

/** Ends a terminal's shell and every process in its terminal, also jobs with a group of their own that ignore a hangup.
 * What left the terminal on purpose (`setsid`, a daemon) goes on, as after closing any terminal. */
export function endTerminalProcesses(shell: number): void {
  if (!Number.isSafeInteger(shell) || shell <= 1) return;
  // Halted first, so that it starts nothing more while the others end.
  try { process.kill(shell, "SIGSTOP"); } catch { /* Already gone. */ }
  let members: string[] = [];
  try { members = readdirSync("/proc").filter(name => /^\d+$/.test(name) && Number(name) !== shell && sessionOf(name) === shell); }
  catch { /* The shell itself still ends. */ }
  for (const member of members) kill(Number(member));
  kill(shell);
}
