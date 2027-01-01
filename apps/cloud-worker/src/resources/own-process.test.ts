import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OwnGroup, OwnProcess } from "./own-process";
import * as stats from "./process-stat";

vi.mock("./process-stat", async importOriginal => ({ ...await importOriginal<typeof import("./process-stat")>() }));

const own = new Set<number>();
afterEach(() => {
  vi.restoreAllMocks();
  for (const pid of own) try { process.kill(pid, "SIGKILL"); } catch { /* It has ended. */ }
  own.clear();
});
const shell = (script: string): ChildProcess => {
  const child = spawn("/bin/sh", ["-c", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  own.add(child.pid!);
  return child;
};
/** The number that the script says first, of something it started. */
const said = async (child: ChildProcess) => { const pid = Number(String((await once(child.stdout!, "data"))[0])); own.add(pid); return pid; };
const running = (pid: number) => { const stat = stats.processStat(pid); return !!stat && !["Z", "X"].includes(stat.state); };
const ends = (pid: number) => expect.poll(() => running(pid), { timeout: 3_000 }).toBe(false);
/** What would be sent, and nothing is. The look whether anybody is left in a group sends nothing anyway. */
const sent = () => {
  const signals: [number, unknown][] = [];
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => { if (signal !== 0) signals.push([pid, signal]); return true; });
  return signals;
};
/** From now on these numbers stand for processes that started later. */
const giveAway = (...numbers: number[]) => {
  const { processStat } = stats;
  vi.spyOn(stats, "processStat").mockImplementation(pid => numbers.includes(pid)
    ? stats.parseProcessStat(`${pid} (somebody) S 1 ${pid} ${pid} ${"0 ".repeat(15)}99999999999`) : processStat(pid));
};

it("reads a name with spaces and parentheses", () => {
  expect(stats.parseProcessStat(`7 (a (b) c) S 1 2 3 ${"0 ".repeat(15)}42 9`)).toMatchObject({ comm: "a (b) c", state: "S", ppid: 1, group: 2, session: 3, startTime: "42" });
});

describe("one process", () => {
  it("gets a signal while its number stands for it", async () => {
    const child = shell("echo $$; exec sleep 60"), shellItself = new OwnProcess(await said(child));
    expect(shellItself.alive).toBe(true);
    shellItself.signal("SIGTERM");
    expect((await once(child, "exit"))[1]).toBe("SIGTERM");
    expect(shellItself).toMatchObject({ alive: false, replaced: false });
  });

  it("gets none once its number belongs to another", async () => {
    const child = shell("exec sleep 60"), process = new OwnProcess(child.pid!);
    giveAway(child.pid!);
    const signals = sent();
    process.signal("SIGTERM");
    expect(process).toMatchObject({ alive: false, replaced: true });
    expect(signals).toEqual([]);
  });
});

describe("a group", () => {
  it("ends with all that its child started", async () => {
    const child = shell("sleep 60 & echo $!; wait"), group = new OwnGroup(child), started = await said(child);
    group.signal("SIGKILL");
    await once(child, "exit");
    await ends(started);
  });

  it("still gets its signals when its child has ended and left something behind", async () => {
    const child = shell("sleep 60 & echo $!"), group = new OwnGroup(child), ended = once(child, "exit"), left = await said(child);
    await ended;
    expect(running(left)).toBe(true);
    group.signal("SIGTERM");
    await ends(left);
  });

  it("gets none once all of it has ended", async () => {
    const child = shell("exit 0"), group = new OwnGroup(child);
    await once(child, "exit");
    const signals = sent();
    group.signal("SIGKILL");
    expect(signals).toEqual([]);
  });

  it("gets none once what its child left behind has ended too, whoever has the numbers then", async () => {
    const child = shell("sleep 60 & echo $!"), group = new OwnGroup(child), ended = once(child, "exit"), left = await said(child);
    await ended;
    process.kill(left, "SIGKILL"); await ends(left);
    giveAway(child.pid!, left);
    const signals = sent();
    group.signal("SIGKILL");
    expect(signals).toEqual([]);
  });

  it("gets none when its number was given away while its child ended", async () => {
    const child = shell("read line"), group = new OwnGroup(child);
    giveAway(child.pid!);
    const signals = sent();
    group.signal("SIGTERM");
    await once(child, "exit");
    group.signal("SIGKILL");
    expect(signals).toEqual([]);
  });

  it("does nothing for a child that never started", async () => {
    const child = spawn("/nowhere/at-all", { detached: true }), group = new OwnGroup(child), signals = sent();
    await once(child, "error");
    group.signal("SIGKILL");
    expect(signals).toEqual([]);
  });
});

it("signals as it stands on a computer without /proc", async () => {
  vi.spyOn(stats, "hasProcessStats").mockReturnValue(false);
  vi.spyOn(stats, "processStat").mockReturnValue(undefined);
  const child = shell("exit 0"), group = new OwnGroup(child), alone = new OwnProcess(child.pid!);
  await once(child, "exit");
  const signals = sent();
  group.signal("SIGKILL"); alone.signal("SIGTERM");
  expect(signals).toEqual([[-child.pid!, "SIGKILL"], [child.pid!, "SIGTERM"]]);
});
