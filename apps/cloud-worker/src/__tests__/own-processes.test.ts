import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { endCommandPrograms } from "@zeros/protocol/terminal-command-shell";
import { OwnProcess } from "../resources/own-process";
import { endTerminalProcesses } from "../terminals/processes";
import { refusedSignals } from "./own-processes";
import { NO_PROCESS } from "./worker-fixtures";

const children: ChildProcess[] = [];
afterEach(() => { for (const child of children.splice(0)) child.kill("SIGKILL"); });
const start = async (script: string, detached = false) => {
  const child = spawn("/bin/sh", ["-c", script], { detached, stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  const [said] = await once(child.stdout!, "data") as [Buffer];
  return { child, said: Number(said.toString()) };
};
const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };

describe.skipIf(process.platform !== "linux")("signals in the worker's tests", () => {
  // What goes on after this signal would go on anyway, should it ever arrive.
  it.each([["a made-up number", NO_PROCESS], ["the group of one", -NO_PROCESS], ["a process from before the test", process.ppid], ["its group", -process.ppid], ["everything", -1], ["whoever shares the group", 0]])("don't reach %s", (_name, pid) => {
    expect(() => process.kill(pid, "SIGCONT")).toThrow(`A test signals process ${pid}, which it hasn't started.`);
    expect(refusedSignals()).toHaveLength(1);
  });

  it("don't reach a made-up shell through what ends a terminal", () => {
    endTerminalProcesses(new OwnProcess(NO_PROCESS));
    expect(refusedSignals()).toEqual([]);
    expect(() => endCommandPrograms(NO_PROCESS)).toThrow("hasn't started");
    expect(refusedSignals()).toHaveLength(1);
  });

  // Vitest retries before inverting an expected failure, which would mark every run flaky.
  it.fails("fail a test that caught the error", { retry: 0 }, () => {
    try { process.kill(NO_PROCESS, "SIGCONT"); } catch { /* As product code does. */ }
  });

  it("may ask whether any number is taken", () => {
    expect(gone(process.ppid)).toBe(false);
    expect(gone(NO_PROCESS)).toBe(true);
  });

  it("reach a child, its group, and what it started, also once the child has ended", async () => {
    const group = await start("sleep 60 & echo $!; wait", true);
    process.kill(-group.child.pid!, "SIGKILL");
    await once(group.child, "close");
    await expect.poll(() => gone(group.said)).toBe(true);
    for (const pid of [group.child.pid!, group.said]) expect(() => process.kill(pid, "SIGKILL")).toThrow("ESRCH");

    const left = await start("sleep 60 > /dev/null & echo $!");
    await once(left.child, "close");
    const apart = await start("setsid sleep 60 > /dev/null & echo $!");
    await once(apart.child, "close");
    for (const pid of [left.said, apart.said]) { process.kill(pid, "SIGKILL"); await expect.poll(() => gone(pid)).toBe(true); }
    expect(refusedSignals()).toEqual([]);
  });

  it("reach a real shell with all that runs in its terminal", async () => {
    const pty = await import("node-pty");
    const shell = pty.spawn("/bin/sh", ["-c", "sleep 60 & echo \"at $!\"; wait"], {}), ended = new Promise(resolve => shell.onExit(resolve));
    const program = await new Promise<number>(resolve => shell.onData(data => { const at = /at (\d+)/.exec(data); if (at) resolve(Number(at[1])); }));
    const own = new OwnProcess(shell.pid);
    endTerminalProcesses(own);
    await ended;
    await expect.poll(() => gone(program)).toBe(true);
    endTerminalProcesses(own);
    expect(refusedSignals()).toEqual([]);
  });

  it("go on with any other shell program", async () => {
    expect(await new Promise(resolve => execFile("/bin/sh", ["-c", "echo \"$1\"", "sh", String(NO_PROCESS)], (_error, said) => resolve(said)))).toBe(`${NO_PROCESS}\n`);
  });
});
