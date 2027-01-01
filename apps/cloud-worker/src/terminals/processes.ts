import { readdirSync } from "node:fs";
import type { OwnProcess } from "../resources/own-process";
import { processStat } from "../resources/process-stat";

/** Ends a terminal's shell and every process in its terminal, also jobs with a group of their own that ignore a hangup.
 * What left the terminal on purpose (`setsid`, a daemon) goes on, as after closing any terminal.
 *
 * The terminal's session has the shell's number. It stays taken while anything of the session lives, so a number that
 * somebody else has by now means that nothing is left. */
export function endTerminalProcesses(shell: OwnProcess): void {
  if (shell.replaced) return;
  // Halted first, so that it starts nothing more while the others end.
  shell.signal("SIGSTOP");
  let names: string[] = [];
  try { names = readdirSync("/proc").filter(name => /^\d+$/.test(name) && Number(name) !== shell.pid); }
  catch { /* The shell itself still ends. */ }
  for (const name of names) if (processStat(Number(name))?.session === shell.pid) {
    try { process.kill(Number(name), "SIGKILL"); } catch { /* Already gone. */ }
  }
  shell.signal("SIGKILL");
}
