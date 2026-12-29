import { keepUpdatesOff } from "../update-files";
import type { ServiceInventoryDeps } from "../service-inventory";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { addExchangeList } from "../../../../../../scripts/internal-release/exchange-files.mjs";
import { transitionFile } from "../../../../../../scripts/internal-release/standalone.mjs";
import { startExchanges, workerLaunch } from "../exchange-schedule";
import { hostProfileLayout } from "../profile";
import { acquireHostProfileLock } from "../profile-lock";

function computer(enabled = true) {
  vi.useFakeTimers();
  const root = mkdtempSync(join(tmpdir(), "schedule-")), dir = join(root, "build-1");
  mkdirSync(dir);
  onTestFinished(() => { vi.useRealTimers(); rmSync(root, { recursive: true, force: true }); });
  for (const name of ["zeros.cjs", "node", "manager.cjs", "NODE-LICENSE", "zeros", "release.json"]) {
    writeFileSync(join(dir, name), name);
    if (name !== "manager.cjs") writeFileSync(join(root, name), name);
  }
  addExchangeList(dir, process.platform, enabled);
  const idle = vi.fn(() => true), quiet = vi.fn(async () => true), managed = vi.fn(() => true);
  const fetch = vi.fn(async (name: string) => Buffer.from(name));
  const load = vi.fn(async () => fetch), launch = vi.fn();
  const start = (run: typeof launch | null = launch, inventory?: ServiceInventoryDeps) => startExchanges({ installation: { root, version: 1 }, idle, quiet, managed }, load, run ?? undefined, inventory);
  return { root, start, load, launch, idle, quiet, managed, fetch };
}

it.runIf(process.platform !== "win32")("does no work without a list", async () => {
  const h = computer(false);
  h.start();
  expect(vi.getTimerCount()).toBe(0);
});

it.runIf(process.platform !== "win32")("waits for quiet, yields to an update and starts only once across hosts", async () => {
  const h = computer();
  h.idle.mockReturnValue(false);
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.load).not.toHaveBeenCalled();
  h.idle.mockReturnValue(true);
  h.quiet.mockResolvedValue(false);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.load).not.toHaveBeenCalled();
  h.quiet.mockResolvedValue(true);
  const locked = acquireHostProfileLock({ ...hostProfileLayout(h.root), lockFile: join(h.root, "update.lock") });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.load).not.toHaveBeenCalled();
  locked.release();
  const also = h.start();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.launch).toHaveBeenCalledOnce();
  expect(h.load).toHaveBeenCalledOnce();
  stop?.();
  also?.();
});

it.runIf(process.platform !== "win32")("waits until the next day after a network failure", async () => {
  const h = computer();
  h.fetch.mockRejectedValueOnce(Error("offline"));
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(12 * 3600_000);
  expect(h.load).toHaveBeenCalledOnce();
  expect(h.launch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(13 * 3600_000);
  expect(h.launch).toHaveBeenCalledOnce();
  stop?.();
});

it.runIf(process.platform === "linux")("keeps the worker when stopping the host kills its entire control group", async () => {
  const h = computer();
  const processes = new Map<string, string>();
  const spawn = vi.spyOn(childProcess, "spawn").mockImplementation((file, args) => {
    const command = Array.isArray(args) ? args : [];
    const unit = file === "/usr/bin/systemd-run" && command.includes("--user") && command.includes("--collect") &&
      !command.includes("--scope") ? command.find(arg => arg.startsWith("--unit=")) : undefined;
    if (command.includes("--exchange-installation")) processes.set("worker", unit ?? "host");
    return Object.assign(new EventEmitter(), { unref() {} }) as childProcess.ChildProcess;
  });
  onTestFinished(() => { spawn.mockRestore(); });
  const stop = h.start(null);
  await vi.advanceTimersByTimeAsync(60_000);
  for (const [pid, group] of processes) if (group === "host") processes.delete(pid);
  expect(processes.get("worker")).toMatch(/^--unit=build\.zeros\.exchange\.[0-9a-f]+/);
  const args = spawn.mock.calls[0]![1] as string[];
  expect(args.find(arg => arg.startsWith("--property=ExecStopPost="))).toContain("--restore-installation");
  spawn.mock.results[0]!.value.emit("exit", 1);
  await vi.advanceTimersByTimeAsync(23 * 3600_000);
  expect(spawn).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(3600_000);
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(spawn.mock.calls[1]![0]).toBe("/usr/bin/systemd-run");
  stop?.();
});

it.skipIf(process.platform === "win32")("checks every host's policy and a ready version before downloading", async () => {
  const h = computer();
  const profile = join(h.root, "..", "profile-" + basename(h.root));
  mkdirSync(profile, { mode: 0o700 });
  onTestFinished(() => rmSync(profile, { recursive: true, force: true }));
  const inventory = {
    platform: "linux" as const, readDir: vi.fn(() => ["build.zeros.host.another.service"]),
    readFile: () => 'ExecStart="/bin/node" "--no-global-search-paths" "' + join(h.root, "zeros.cjs") + '" "host" "service" "run" "--profile" "' + profile + '"',
  };
  keepUpdatesOff(profile, true);
  const stop = h.start(h.launch, inventory);
  await vi.advanceTimersByTimeAsync(3600_000);
  expect(inventory.readDir).toHaveBeenCalledOnce();
  expect(h.load).not.toHaveBeenCalled();
  keepUpdatesOff(profile, false);
  mkdirSync(join(h.root, ".update-ready"));
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.load).not.toHaveBeenCalled();
  rmSync(join(h.root, ".update-ready"), { recursive: true });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.load).toHaveBeenCalledOnce();
  stop?.();
});

it.skipIf(process.platform === "win32")("retries a busy second host the next day without loading the files twice", async () => {
  const h = computer();
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(25 * 3600_000);
  expect(h.launch).toHaveBeenCalledTimes(2);
  expect(h.load).toHaveBeenCalledOnce();
  expect(h.fetch.mock.calls.map(([name]) => name)).toEqual(["release.json", "manager.cjs", "bootstrap.json"]);
  stop?.();
});

it.skipIf(process.platform === "win32")("reports a missing file in an interrupted exchange at most once a day", async () => {
  const h = computer();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => { error.mockRestore(); });
  writeFileSync(join(h.root, "zeros"), transitionFile(process.platform, { node: "a".repeat(64), program: "b".repeat(64) }, { node: "c".repeat(64), program: "d".repeat(64) }, 1));
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(3 * 60_000);
  stop?.();
  const again = h.start();
  await vi.advanceTimersByTimeAsync(20 * 60_000);
  expect(error).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(24 * 3600_000);
  expect(error).toHaveBeenCalledTimes(2);
  again?.();
});

it.skipIf(process.platform === "win32")("looks again when the policy allows it, not every minute before", async () => {
  const h = computer();
  vi.setSystemTime(new Date("2026-12-29T10:20:00Z"));
  const profile = join(h.root, "none"), inventory = { platform: "linux" as const, readDir: vi.fn(() => []), readFile: () => profile };
  writeFileSync(join(h.root, "update-policy.json"), JSON.stringify({ enabled: true, hourUTC: 12 }), { mode: 0o600 });
  const stop = h.start(h.launch, inventory);
  const reads = vi.getTimerCount();
  await vi.advanceTimersByTimeAsync(99 * 60_000);
  expect([reads, h.quiet.mock.calls.length, h.load.mock.calls.length]).toEqual([1, 2, 0]);
  await vi.advanceTimersByTimeAsync(2 * 60_000);
  expect(h.load).toHaveBeenCalledOnce();
  stop?.();
});

it.each(["win32", "darwin"] as const)("leaves the worker nothing that keeps the ended host's supervisor on %s", platform => {
  const { file, args, options } = workerLaunch(platform, "node.tmp", "/z/program.tmp", "--exchange-installation");
  // The supervisor reads the host's output until the last one who holds it is gone, and it runs from the Node to be replaced.
  expect([file, options.detached, options.stdio]).toEqual(["node.tmp", true, "ignore"]);
  expect(args.slice(1)).toEqual(["/z/program.tmp", "--exchange-installation", "--supervise"]);
  expect(workerLaunch(platform, "node.tmp", "/z/program.tmp", "--finish-installation").args.includes("--supervise")).toBe(platform === "win32");
});
