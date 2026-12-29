import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CursorBackgroundShells } from "../background-shells";
import { cursorProjectSlug } from "../subagent-transcript";

const proc = vi.hoisted(() => ({ read: vi.fn<(name: string) => Promise<string>>() }));
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, readFile: (path: string, encoding: "utf8") =>
    path.startsWith("/proc/301/") ? proc.read(path) : fs.readFile(path, encoding) };
});

let home: string, file: string, shells: CursorBackgroundShells;
const changed = vi.fn();
const header = "---\npid: 301\n";

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "zeros-shell-retry-"));
  const folder = join(home, ".cursor", "projects", cursorProjectSlug(home), "terminals");
  await mkdir(folder, { recursive: true });
  file = join(folder, "12345.txt");
  shells = new CursorBackgroundShells(home, home, undefined, changed);
  proc.read.mockReset().mockImplementation(async name => name.endsWith("/stat")
    ? "301 (shell) S " + "0 ".repeat(18) + "1234 0"
    : "ZEROS_CURSOR_SHELL_OWNER=" + shells.environment.ZEROS_CURSOR_SHELL_OWNER + "\0");
  changed.mockClear();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(async () => { shells.close(); vi.useRealTimers(); await rm(home, { recursive: true, force: true }); });

function observeRetries() {
  const scan = vi.spyOn(shells, "afterTurn");
  return async (seconds: number) => {
    const calls = scan.mock.calls.length;
    await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
    expect(scan).toHaveBeenCalledTimes(calls);
    await vi.advanceTimersByTimeAsync(1);
    expect(scan).toHaveBeenCalledTimes(calls + 1);
    await scan.mock.results.at(-1)!.value;
  };
}

it.each(["header", "stat", "environment"])("finds the first shell again after an unreadable %s", async failure => {
  const retry = observeRetries();
  await writeFile(file, failure === "header" ? "---\npid:" : header);
  if (failure === "environment") proc.read.mockResolvedValueOnce("301 (shell) S " + "0 ".repeat(18) + "1234 0");
  if (failure !== "header") proc.read.mockRejectedValueOnce(new Error("temporary"));
  await shells.afterTurn();
  expect(shells.busy).toBe(false);
  if (failure === "header") await writeFile(file, header);
  await retry(5);
  expect(shells.busy).toBe(true);
  expect(changed).toHaveBeenCalledTimes(1);
  shells.close();
  expect(vi.getTimerCount()).toBe(0);
});

it("backs off to a minute, resets after a complete empty look and stops when closed", async () => {
  const retry = observeRetries();
  await shells.afterTurn();
  expect(vi.getTimerCount()).toBe(0);
  await writeFile(file, "partial");
  await shells.afterTurn();
  for (const seconds of [5, 10, 20, 40, 60, 60]) await retry(seconds);
  await rm(file);
  await retry(60);
  expect(vi.getTimerCount()).toBe(0);
  await writeFile(file, "partial");
  await shells.afterTurn();
  await retry(5);
  shells.close();
  expect(vi.getTimerCount()).toBe(0);
  expect(changed).not.toHaveBeenCalled();
});

it("does not poll a process that is already gone", async () => {
  await writeFile(file, header);
  proc.read.mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "ENOENT" }));
  await shells.afterTurn();
  expect(shells.busy).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("ignores a reused PID whose environment belongs to another user", async () => {
  await writeFile(file, header);
  proc.read.mockResolvedValueOnce("301 (shell) S " + "0 ".repeat(18) + "1234 0")
    .mockRejectedValueOnce(Object.assign(new Error("other user"), { code: "EACCES" }));
  await shells.afterTurn();
  expect(shells.busy).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  const reads = proc.read.mock.calls.length;
  await shells.afterTurn();
  expect(proc.read).toHaveBeenCalledTimes(reads);
});
