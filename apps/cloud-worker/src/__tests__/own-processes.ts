/** No test signals a process that isn't its own: a made-up number can belong to anything on the computer. Such a signal is
 * never sent, and its test fails, whoever caught the error. Linux only, as the worker itself. */
import { ChildProcess } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, afterEach } from "vitest";

/** Children of this process, and what else was seen to come from it. */
const started = new Set<number>(), seen = new Set<number>(), refused: Error[] = [];
/** The signals refused since the last question. Nobody else hears of those. */
export const refusedSignals = (): string[] => refused.splice(0).map(error => error.message);

const entry = (pid: number) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1"), fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ").map(Number);
    return { parent: fields[1]!, session: fields[3]!, began: fields[19]! };
  } catch { return undefined; }
};
const { began } = entry(process.pid) ?? { began: 0 }, ancestors = new Set<number>();
for (let at = entry(process.pid); at; at = entry(at.parent)) ancestors.add(at.parent);

function own(pid: number): boolean {
  if (pid === process.pid) return true;
  const found = entry(pid);
  if (!found) return started.has(pid) || seen.has(pid);
  // A child keeps its parent until it is gone, and then another process may get its number.
  if (started.has(pid)) return found.parent === process.pid;
  if (ancestors.has(pid)) return false;
  for (let at: typeof found | undefined = found; at; at = entry(at.parent)) {
    if (at.parent === process.pid || started.has(at.session)) return true;
    // Its parent has ended, and it went to one of ours.
    if (ancestors.has(at.parent)) return at.began >= began;
  }
  return false;
}
/** Before the first of several ends, as the others may end with it. */
function look(): void { for (const name of readdirSync("/proc")) if (/^\d+$/.test(name) && own(Number(name))) seen.add(Number(name)); }
function check(pid: number): void {
  if (own(Math.abs(pid))) return look();
  const error = Object.assign(new Error(`A test signals process ${pid}, which it hasn't started.`), { code: "ESRCH" });
  refused.push(error);
  throw error;
}
const report = () => { const [first] = refused.splice(0); if (first) throw first; };

if (process.platform === "linux") {
  const kill = process.kill.bind(process);
  process.kill = (pid, signal) => { if (signal !== 0) check(pid); else if (own(Math.abs(pid))) seen.add(Math.abs(pid)); return kill(pid, signal); };

  const children = ChildProcess.prototype as unknown as { pid?: number; spawn(options: { args?: string[] }): number };
  const { spawn } = children;
  children.spawn = function (options) {
    // A shell that signals gets the number as its first argument (endCommandPrograms).
    const [, flag, script, , number] = options.args ?? [];
    if (flag === "-c" && /\bkill -/.test(script!) && /^\d+$/.test(number ?? "")) check(Number(number));
    const result = spawn.call(this, options);
    if (this.pid) started.add(this.pid);
    return result;
  };
  const pty = createRequire(import.meta.url)("node-pty") as { spawn(...args: unknown[]): { pid: number } }, open = pty.spawn;
  pty.spawn = (...args) => { const shell = open(...args); started.add(shell.pid); return shell; };

  afterEach(report);
  afterAll(report);
}
