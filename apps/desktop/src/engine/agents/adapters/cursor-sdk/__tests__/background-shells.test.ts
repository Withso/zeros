import { LocalRuntimeClocks } from "../../../local-runtime-idle";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readProcesses, type ProcessRow } from "../../shared/processes";
import { CursorBackgroundShells } from "../background-shells";
import { cursorProjectSlug } from "../subagent-transcript";

const CURSOR = 100, OTHER = 200;
let home: string, folder: string, processes: Map<number, ProcessRow>, changed: ReturnType<typeof vi.fn<() => void>>, shells: CursorBackgroundShells;
const cwd = "/work/checkout";
const row = (parent: number, start = "Thu Dec 24 09:58:35 2026"): ProcessRow => ({ parent, group: 1, start });
const record = (name: number, pid: number, command: string, output = "", more = "", title = "") => writeFile(path.join(folder, `${name}.txt`),
  `---\npid: ${pid}\ncwd: "${cwd}"\ncommand: ${JSON.stringify(command)}\n${title && `title: ${JSON.stringify(title)}\n`}status: running  \nstarted_at: 2026-12-24T09:58:36.180Z\nrunning_for_ms: 37       \n---\n${output}${more}`);
const commands = () => shells.tasks.map(task => task.command);

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "zeros-cursor-shells-"));
  folder = path.join(home, ".cursor", "projects", cursorProjectSlug(cwd), "terminals");
  processes = new Map([[CURSOR, row(1)], [OTHER, row(1)]]);
  changed = vi.fn<() => void>();
  shells = new CursorBackgroundShells({ home, cwd, cursor: () => CURSOR, changed, processes: async () => processes, pollMs: 60_000 });
  await shells.look();
  await mkdir(folder, { recursive: true });
});
afterEach(async () => { shells.close(); await rm(home, { recursive: true, force: true }); });

it("takes only what runs below this chat's Cursor, and is told once", async () => {
  processes.set(300, row(CURSOR)).set(301, row(300)).set(400, row(OTHER));
  await Promise.all([record(1, 301, 'say "hi"\nand more'), record(2, 400, "another chat's"), record(3, 500, "ended before"), writeFile(path.join(folder, "4.txt"), "---\npid: 300\n"), writeFile(path.join(folder, "notes.md"), "")]);
  await shells.look();
  await shells.look();
  expect(shells.tasks).toEqual([{ taskId: "cursor-shell-1-301", name: 'say "hi"\nand more', command: 'say "hi"\nand more', taskType: "cursor_shell", startedAt: Date.parse("2026-12-24T09:58:36.180Z"), updatedAt: expect.any(Number) }]);
  expect(changed).toHaveBeenCalledTimes(1);
});

it("requires a sound scan before certifying that no command runs", async () => {
  processes.set(301, row(CURSOR)).set(401, row(OTHER));
  const file = path.join(folder, "1.txt");
  await writeFile(file, "---\npid: 301\n");
  await shells.look();
  expect(commands()).toEqual([]);
  expect(shells.confirmedIdle).toBe(false);

  await record(1, 301, "watch");
  await shells.look();
  expect(commands()).toEqual(["watch"]);
  expect(shells.confirmedIdle).toBe(false);
  processes.delete(301);
  await record(2, 401, "sibling");
  await writeFile(path.join(folder, "3.txt"), "partial");
  await utimes(path.join(folder, "3.txt"), new Date(0), new Date(0));
  await shells.look();
  expect(commands()).toEqual([]);
  expect(shells.confirmedIdle).toBe(true);
  expect(changed).toHaveBeenCalledTimes(2);
});

it("an unreadable terminal entry does not hide other tasks or certify idle", async () => {
  const file = path.join(folder, "1.txt");
  await mkdir(file);
  await shells.look();
  expect(shells.confirmedIdle).toBe(false);
  processes.set(301, row(CURSOR));
  await record(2, 301, "watch");
  await shells.look();
  expect(commands()).toEqual(["watch"]);
  await rm(file, { recursive: true });
  processes.delete(301);
  await shells.look();
  expect(shells.confirmedIdle).toBe(true);
});

it("starts a full idle interval when a previously incomplete scan becomes reliable", async () => {
  vi.useFakeTimers();
  try {
    const clocks = new LocalRuntimeClocks(), retire = vi.fn();
    shells.close();
    shells = new CursorBackgroundShells({
      home, cwd, cursor: () => CURSOR, changed, processes: async () => processes,
      onScanRecovered: () => clocks.changed("chat"),
    });
    clocks.arm("chat", () => shells.confirmedIdle, async () => true, retire);
    await writeFile(path.join(folder, "1.txt"), "---\npid: 301\n");
    await shells.look();
    expect(shells.confirmedIdle).toBe(false);
    await vi.advanceTimersByTimeAsync(1_799_999);
    await record(1, 301, "ended");
    await shells.look();
    expect(shells.confirmedIdle).toBe(true);
    await vi.advanceTimersByTimeAsync(1_799_999);
    expect(retire).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(retire).toHaveBeenCalledOnce();
    expect(changed).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("takes a command that the model gave a title, with its output", async () => {
  processes.set(300, row(CURSOR));
  await record(1, 300, "pnpm dev", "ready\n", "", 'Start the "dev" server: port 3000');
  await shells.look();
  expect(shells.tasks).toMatchObject([{ command: "pnpm dev", startedAt: Date.parse("2026-12-24T09:58:36.180Z") }]);
  expect(await shells.output("cursor-shell-1-300")).toMatchObject({ output: "ready\n", truncated: false });
});

it("passes over an old record and one that a link leads to", async () => {
  processes.set(300, row(CURSOR)).set(302, row(CURSOR));
  await record(1, 300, "old");
  await utimes(path.join(folder, "1.txt"), new Date(0), new Date(0));
  const outside = path.join(home, "outside.txt");
  await record(2, 302, "linked");
  await writeFile(outside, "");
  await rm(path.join(folder, "2.txt"));
  await symlink(outside, path.join(folder, "2.txt"));
  await shells.look();
  expect(commands()).toEqual([]);
  // The same record is taken once it is written again.
  await record(1, 300, "old");
  await shells.look();
  expect(commands()).toEqual(["old"]);
});

it("ends a row when its process ended, also when another one has its number now, and never for a list it couldn't read", async () => {
  processes.set(300, row(CURSOR));
  await record(1, 300, "watch");
  await shells.look();
  const read = processes;
  processes = undefined as never;
  await shells.look();
  processes = read;
  expect(commands()).toEqual(["watch"]);
  processes.set(300, row(CURSOR, "Thu Dec 24 10:00:00 2026"));
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  await shells.stop("cursor-shell-1-300");
  expect(kill).not.toHaveBeenCalled();
  kill.mockRestore();
  expect(commands()).toEqual([]);
  expect(changed).toHaveBeenCalledTimes(2);
  await expect(shells.stop("cursor-shell-1-300")).resolves.toBeUndefined();
  await expect(shells.stop("cursor-shell-9-9")).rejects.toThrow("no longer running");
});

it("ends what a command's programs start while they are ended, and nothing beside it", async () => {
  const within = (parent: number, group: number): ProcessRow => ({ ...row(parent), group });
  processes.set(300, within(CURSOR, 300)).set(301, within(300, 300)).set(305, within(CURSOR, 305));
  await record(1, 300, "watch");
  await shells.look();
  const told: unknown[][] = [];
  const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    told.push([pid, signal]);
    // The last thing the shell's program does is start another, which nobody but the group remembers.
    if (pid === 301) processes.set(302, within(1, 300));
    processes.delete(pid);
    return true;
  });
  try { await shells.stop("cursor-shell-1-300"); } finally { kill.mockRestore(); }
  expect(told).toEqual([[300, "SIGTERM"], [301, "SIGTERM"], [302, "SIGTERM"]]);
  expect([...processes.keys()]).toEqual([CURSOR, OTHER, 305]);
});

it("shows the end of a long output, from a whole character, without what Cursor writes below it", async () => {
  processes.set(300, row(CURSOR));
  const long = "ö".repeat(40_000);
  await record(1, 300, "build", long);
  await shells.look();
  const answer = await shells.output("cursor-shell-1-300");
  expect(answer).toMatchObject({ totalBytes: 80_000, truncated: true });
  expect([answer.output.length > 32_000, answer.output.replaceAll("ö", "")]).toEqual([true, ""]);
  await record(1, 300, "build", "two\n", "\n---\nexit_code: 3\nelapsed_ms: 3048\nended_at: 2026-12-24T10:00:10.110Z\n---\n");
  expect(await shells.output("cursor-shell-1-300")).toMatchObject({ output: "two\n", truncated: false });
  // Another command's record under the same name isn't this one's.
  await record(1, 777, "build", "else");
  await expect(shells.output("cursor-shell-1-300")).rejects.toThrow("no longer available");
});

it("reads this computer's own processes", async () => {
  const mine = (await readProcesses()).get(process.pid);
  expect(mine).toMatchObject({ parent: process.ppid, group: expect.any(Number), start: expect.stringMatching(/\d\d:\d\d:\d\d \d{4}$/) });
});

function retryFixture() {
  shells.close();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const cursor = vi.fn<() => number | undefined>(() => CURSOR);
  const list = vi.fn(async () => processes);
  shells = new CursorBackgroundShells({ home, cwd, cursor, changed, processes: list });
  const look = vi.spyOn(shells, "look");
  const retry = async (seconds: number) => {
    const calls = look.mock.calls.length;
    await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
    expect(look).toHaveBeenCalledTimes(calls);
    await vi.advanceTimersByTimeAsync(1);
    expect(look).toHaveBeenCalledTimes(calls + 1);
    await look.mock.results.at(-1)!.value;
  };
  return { cursor, list, retry };
}

it.each(["record", "process list"])("finds the first command on its own after an incomplete %s", async failure => {
  const { list, retry } = retryFixture();
  try {
    processes.set(301, row(CURSOR));
    if (failure === "record") await writeFile(path.join(folder, "1.txt"), "---\npid: 301\n");
    else {
      await record(1, 301, "build");
      list.mockRejectedValueOnce(new Error("temporarily unavailable"));
    }
    await shells.look();
    expect(shells.confirmedIdle).toBe(false);
    expect(commands()).toEqual([]);
    await record(1, 301, "build");
    await retry(5);
    expect(commands()).toEqual(["build"]);
    expect(changed).toHaveBeenCalledOnce();
    processes.delete(301);
    await retry(5);
    expect(shells.confirmedIdle).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally { shells.close(); vi.useRealTimers(); }
});

it("backs off incomplete looks, resets after success and stops at close or Cursor exit", async () => {
  const { cursor, retry } = retryFixture();
  try {
    const file = path.join(folder, "1.txt");
    await writeFile(file, "partial");
    await shells.look();
    for (const seconds of [5, 10, 20, 40, 60, 60]) {
      await retry(seconds);
      expect(shells.confirmedIdle).toBe(false);
    }
    await rm(file);
    await retry(60);
    expect(shells.confirmedIdle).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await writeFile(file, "partial");
    await shells.look();
    await retry(5);
    cursor.mockReturnValue(undefined);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(shells.confirmedIdle).toBe(false);
    cursor.mockReturnValue(CURSOR);
    await shells.look();
    expect(vi.getTimerCount()).toBe(1);
    shells.close();
    expect(vi.getTimerCount()).toBe(0);
  } finally { shells.close(); vi.useRealTimers(); }
});

it.each(["partial record", "Cursor exit"])("checks a known command every five seconds despite a %s", async cause => {
  const { cursor, retry } = retryFixture();
  try {
    processes.set(301, row(CURSOR));
    await record(1, 301, "build");
    await shells.look();
    if (cause === "partial record") await writeFile(path.join(folder, "2.txt"), "partial");
    else cursor.mockReturnValue(undefined);
    await retry(5);
    await retry(5);
    expect(commands()).toEqual(["build"]);
    processes.delete(301);
    await retry(5);
    expect(commands()).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(shells.confirmedIdle).toBe(false);
    if (cause === "Cursor exit") expect(vi.getTimerCount()).toBe(0);
    else await retry(5);
  } finally { shells.close(); vi.useRealTimers(); }
});
