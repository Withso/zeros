import { spawn } from "node-pty";
import { afterEach, expect, it, vi } from "vitest";
import { OwnProcess } from "../../resources/own-process";
import * as stats from "../../resources/process-stat";
import { endTerminalProcesses } from "../processes";

vi.mock("../../resources/process-stat", async importOriginal => ({ ...await importOriginal<typeof import("../../resources/process-stat")>() }));
const own: number[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const pid of own.splice(0)) try { process.kill(pid, "SIGKILL"); } catch { /* It has ended. */ } });
const running = (pid: number) => { const stat = stats.processStat(pid); return !!stat && !["Z", "X"].includes(stat.state); };
/** A shell in a terminal, with a job in a group of its own that ignores a hangup. `script` goes on after that. */
async function terminal(script: string) {
  const shell = spawn("/bin/bash", ["--norc", "-c", `set -m; (trap '' HUP INT TERM; echo up $BASHPID.; exec sleep 60) & ${script}`], { env: { PATH: "/usr/bin:/bin" } });
  let printed = "", ended = false;
  const identity = new OwnProcess(shell.pid);
  shell.onData(data => { printed += data; }); shell.onExit(() => { ended = true; });
  await expect.poll(() => printed).toMatch(/up \d+\./);
  const job = Number(/up (\d+)\./.exec(printed)![1]);
  own.push(shell.pid, job);
  return { shell: identity, job, ended: () => expect.poll(() => ended).toBe(true), gone: (pid: number) => expect.poll(() => running(pid)).toBe(false) };
}

it("ends the shell and every job in its terminal", async () => {
  const f = await terminal("wait");
  endTerminalProcesses(f.shell);
  await f.gone(f.shell.pid); await f.gone(f.job);
});

it("ends what a shell left that has already ended", async () => {
  const f = await terminal("exit 0");
  await f.ended();
  expect(running(f.job)).toBe(true);
  endTerminalProcesses(f.shell);
  await f.gone(f.job);
});

it("signals nobody once the shell's number belongs to another", async () => {
  const f = await terminal("wait"), { processStat } = stats, signals: unknown[] = [];
  vi.spyOn(stats, "processStat").mockImplementation(pid => {
    const stat = processStat(pid);
    return stat && pid === f.shell.pid ? { ...stat, startTime: "99999999999" } : stat;
  });
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => { signals.push([pid, signal]); return true; });
  endTerminalProcesses(f.shell);
  expect(signals).toEqual([]);
});
