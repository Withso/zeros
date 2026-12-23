import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { acquireExclusiveLock } from "../../../../../../scripts/exclusive-file-lock.mjs";
import { HostUpdate, type HostUpdateDeps } from "../host-update";
import { UPDATE_FEED, UPDATE_REQUEST, UPDATE_RESULT, writeUpdateFile } from "../update-files";
import { madeProfileRoot } from "./profile-fixtures";

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); });

/** Build 41 on a computer whose feed has 42, called 0.4.2. */
function computer(change: Partial<HostUpdateDeps> = {}) {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "zhu-")), root = madeProfileRoot(join(dir, "install"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const state = { idle: true, managed: true, now: 1_800_000_000_000 }, start = vi.fn(() => true), ask = vi.fn(async () => {});
  const open = () => {
    const update = new HostUpdate({ installation: { root, version: 41 }, idle: () => state.idle, managed: () => state.managed, start, ask, now: () => state.now, ...change });
    onTestFinished(() => update.stop());
    return update;
  };
  writeUpdateFile(root, UPDATE_FEED, { version: 42, at: state.now, name: "0.4.2" });
  return { root, state, start, ask, open, pressed: () => { try { return JSON.parse(readFileSync(join(root, UPDATE_REQUEST), "utf8")) as unknown; } catch { return null; } } };
}

it("names its version and a newer one, and offers nothing it can't install", () => {
  const c = computer(), update = c.open();
  expect(update.show()).toEqual({ version: "Build 41", available: "0.4.2", state: "idle" });
  expect(new HostUpdate({ installation: { root: c.root, version: 42 }, idle: () => true, managed: () => true, start: c.start, ask: c.ask, name: "0.4.2" }).show()).toEqual({ version: "0.4.2", state: "idle" });
  c.state.managed = false;
  expect(update.show()).toMatchObject({ state: "by-hand" });
  expect([update.start(), c.pressed()]).toEqual([null, null]);
});

it("waits until nothing runs, for as long as that takes, and then has the updater started", async () => {
  const c = computer(), update = c.open();
  c.state.idle = false;
  expect([update.start(), update.start()]).toEqual([{ version: "0.4.2" }, { version: "0.4.2" }]);
  await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
  expect([update.show().state, c.start.mock.calls.length]).toEqual(["waiting", 0]);
  c.state.idle = true;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(c.start).toHaveBeenCalledOnce();
});

it("asks the system nothing while somebody's work runs, since this host waits for each answer", async () => {
  const managed = vi.fn(() => true), c = computer({ managed }), update = c.open();
  c.state.idle = false;
  update.start();
  managed.mockClear();
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(managed).not.toHaveBeenCalled();
  c.state.idle = true;
  await vi.advanceTimersByTimeAsync(5_000);
  expect([managed.mock.calls.length, c.start.mock.calls.length]).toEqual([1, 1]);
});

it("keeps a press through a restart of the computer, and drops it when it is taken back", async () => {
  const c = computer();
  c.state.idle = false;
  const before = c.open();
  before.start();
  before.stop();
  const after = c.open();
  expect(after.show().state).toBe("waiting");
  expect([after.cancel(), after.cancel(), c.pressed()]).toEqual([{ cancelled: true }, { cancelled: false }, null]);
  c.state.idle = true;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(c.start).not.toHaveBeenCalled();
});

it("says that it is under way, which nobody can take back, and doesn't start a second one", async () => {
  const c = computer(), update = c.open();
  update.start();
  onTestFinished(acquireExclusiveLock({ file: join(c.root, "update.lock"), record: {}, classify: () => "stale" }));
  c.start.mockClear();
  expect([update.show().state, update.cancel()]).toEqual(["updating", { cancelled: false }]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(c.start).not.toHaveBeenCalled();
});

it("asks the feed at most once an hour, and only while somebody looks", async () => {
  const c = computer(), update = c.open();
  update.show();
  expect(c.ask).not.toHaveBeenCalled();
  c.state.now += 60 * 60_000;
  update.show();
  update.show();
  expect(c.ask).toHaveBeenCalledOnce();
});

it("asks again only after a while when the feed didn't answer, also where nobody installs updates", async () => {
  const c = computer(), update = c.open();
  c.state.managed = false;
  c.state.now += 60 * 60_000;
  for (let look = 0; look < 20; look++) { update.show(); await vi.advanceTimersByTimeAsync(3_000); c.state.now += 3_000; }
  expect(c.ask).toHaveBeenCalledOnce();
  c.state.now += 5 * 60_000;
  update.show();
  expect(c.ask).toHaveBeenCalledTimes(2);
});

it("starts the updater again ever later while it can't take the press, and at once for a new one", async () => {
  const c = computer(), update = c.open(), pass = async (minutes: number) => {
    for (let second = 0; second < minutes * 60; second += 5) { c.state.now += 5_000; await vi.advanceTimersByTimeAsync(5_000); }
    return c.start.mock.calls.length;
  };
  update.start();
  expect([await pass(1), await pass(2), await pass(4), await pass(8), await pass(60)]).toEqual([2, 3, 4, 5, 9]);
  update.cancel();
  update.start();
  expect(c.start).toHaveBeenCalledTimes(10);
});

it("says how the last one ended by the name of what was really installed", () => {
  const c = computer();
  writeUpdateFile(c.root, UPDATE_RESULT, { outcome: "updated", at: 7, version: 43, name: "0.4.3" });
  expect(c.open().show().lastUpdate).toEqual({ outcome: "updated", at: 7, version: "0.4.3" });
  writeFileSync(join(c.root, UPDATE_RESULT), "{", { mode: 0o600 });
  expect(c.open().show().lastUpdate).toBeUndefined();
});
