import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { addExchangeList } from "../../../../../../scripts/internal-release/exchange-files.mjs";
import { startExchanges } from "../exchange-schedule";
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
  const start = () => startExchanges({ installation: { root, version: 1 }, idle, quiet, managed }, load, launch);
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
