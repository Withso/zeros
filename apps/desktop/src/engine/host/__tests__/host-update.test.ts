import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { acquireExclusiveLock } from "../../../../../../scripts/exclusive-file-lock.mjs";
import { HostUpdate, type HostUpdateDeps } from "../host-update";
import { readUpdateFile, UPDATE_ENDED, UPDATE_FEED, UPDATE_FILES, UPDATE_REQUEST, UPDATE_RESULT, writeUpdateFile } from "../update-files";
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

/** The same on a person's own computer, whose app asks without a press. */
function following(change: Partial<HostUpdateDeps> = {}) {
  const mine = { own: true, quiet: true }, c = computer({ own: () => mine.own, quiet: async () => mine.quiet, ...change }), update = c.open();
  writeUpdateFile(c.root, UPDATE_ENDED, { at: c.state.now });
  const files = () => readdirSync(c.root).filter(name => name.startsWith("update-")).sort();
  const pass = async (minutes: number) => { for (let minute = 0; minute < minutes; minute++) { c.state.now += 60_000; await vi.advanceTimersByTimeAsync(60_000); } return c.start.mock.calls.length; };
  return { ...c, update, mine, files, pass };
}

it("follows its person's app with the run of the night as soon as it is quiet, and leaves no file that says so", async () => {
  const c = following();
  c.mine.quiet = false;
  expect([c.update.follow(), c.update.follow(), c.update.show().state]).toEqual([{ version: "0.4.2" }, { version: "0.4.2" }, "waiting"]);
  expect([await c.pass(30), c.files()]).toEqual([0, ["update-ended", "update-feed"]]);
  c.mine.quiet = true;
  // The run by itself is due only once it doesn't know of one today.
  expect([await c.pass(1), c.files()]).toEqual([1, ["update-feed"]]);
});

it("tries a version three times, a while apart, then leaves it for a day, and takes the next one", async () => {
  const c = following();
  c.update.follow();
  expect([await c.pass(1), await c.pass(13), await c.pass(16), await c.pass(120)]).toEqual([1, 1, 2, 3]);
  c.update.follow();
  expect([c.update.show().state, await c.pass(60)]).toEqual(["idle", 3]);
  writeUpdateFile(c.root, UPDATE_FEED, { version: 43, at: c.state.now, name: "0.4.3" });
  expect([c.update.follow(), await c.pass(1)]).toEqual([{ version: "0.4.3" }, 4]);
  c.update.cancel();
  await c.pass(24 * 60);
  writeUpdateFile(c.root, UPDATE_FEED, { version: 43, at: c.state.now, name: "0.4.3" });
  c.update.follow();
  expect(await c.pass(1)).toBe(5);
});

it("doesn't count a try that the system refused, as with its task switched off, and offers the version again until one went through", async () => {
  const c = following();
  c.start.mockReturnValue(false);
  c.update.follow();
  expect([await c.pass(4 * 15 + 1), c.update.show(), c.update.cancel()]).toEqual([5, { version: "Build 41", available: "0.4.2", state: "idle" }, { cancelled: false }]);
  // The app says so again and again, and it goes on without a word.
  c.update.follow();
  expect([await c.pass(15), c.update.show().state]).toEqual([6, "idle"]);
  c.start.mockReturnValue(true);
  expect([await c.pass(15), c.update.show().state]).toEqual([7, "waiting"]);
  expect([await c.pass(3 * 60), c.update.show().state]).toEqual([9, "idle"]);
});

it("takes a press for a version whose try the system refused, and then waits for that press alone", async () => {
  const c = following();
  c.start.mockReturnValue(false);
  c.update.follow();
  await c.pass(1);
  expect([c.update.show().state, c.pressed()]).toEqual(["idle", null]);
  expect([c.update.start(), c.pressed(), c.update.show().state]).toEqual([{ version: "0.4.2" }, { at: c.state.now }, "waiting"]);
  expect([c.update.cancel(), c.pressed(), c.update.show().state]).toEqual([{ cancelled: true }, null, "idle"]);
  const tries = c.start.mock.calls.length;
  expect(await c.pass(60)).toBe(tries);
});

it("asks its feed every few minutes while its person's app is newer and there is nothing for it yet, and shows nothing of that", async () => {
  const c = following(), nothing = () => writeUpdateFile(c.root, UPDATE_FEED, { version: null, at: c.state.now });
  c.ask.mockImplementation(async () => nothing());
  nothing();
  c.update.follow();
  expect([c.update.show(), await c.pass(12), c.ask.mock.calls.length]).toEqual([{ version: "Build 41", state: "idle" }, 0, 2]);
  c.ask.mockImplementation(async () => writeUpdateFile(c.root, UPDATE_FEED, { version: 42, at: c.state.now, name: "0.4.2" }));
  expect([await c.pass(6), c.ask.mock.calls.length]).toEqual([1, 3]);
  // Known, it asks as seldom as before.
  c.mine.quiet = false;
  await c.pass(50);
  expect(c.ask).toHaveBeenCalledTimes(3);
});

it("stops asking after a while, until it hears again that its person's app is newer", async () => {
  const c = following();
  c.ask.mockImplementation(async () => writeUpdateFile(c.root, UPDATE_FEED, { version: null, at: c.state.now }));
  await c.ask();
  c.ask.mockClear();
  c.update.follow();
  await c.pass(3 * 60);
  const asked = c.ask.mock.calls.length;
  expect(asked).toBeLessThanOrEqual(6);
  c.update.follow();
  await c.pass(1);
  expect(c.ask).toHaveBeenCalledTimes(asked + 1);
});

it("is cancelled for that version on every device, and a press afterwards still counts", async () => {
  const c = following();
  c.mine.quiet = false;
  c.update.follow();
  expect([c.update.cancel(), c.update.cancel()]).toEqual([{ cancelled: true }, { cancelled: false }]);
  c.update.follow();
  c.mine.quiet = true;
  expect([c.update.show().state, await c.pass(60)]).toEqual(["idle", 0]);
  c.update.start();
  expect([c.pressed(), c.start.mock.calls.length]).toEqual([{ at: c.state.now }, 1]);
});

it("becomes the person's own update when they press meanwhile, which waits for less", async () => {
  const c = following();
  c.mine.quiet = false;
  c.update.follow();
  expect(await c.pass(5)).toBe(0);
  expect([c.update.start(), c.pressed(), c.start.mock.calls.length]).toEqual([{ version: "0.4.2" }, { at: c.state.now }, 1]);
  c.update.follow();
  expect(c.pressed()).toEqual({ at: c.state.now });
});

it("follows nobody's app where it isn't a person's own, installs nothing itself or has nothing new, nor once it stops", async () => {
  const c = following(), nothing = async () => { c.update.follow(); return [c.update.show().state === "waiting", await c.pass(5)]; };
  c.mine.own = false;
  expect(await nothing()).toEqual([false, 0]);
  Object.assign(c.mine, { own: true });
  c.state.managed = false;
  expect(await nothing()).toEqual([false, 0]);
  c.state.managed = true;
  writeUpdateFile(c.root, UPDATE_FEED, { version: 41, at: c.state.now });
  expect(await nothing()).toEqual([false, 0]);
  writeUpdateFile(c.root, UPDATE_FEED, { version: 42, at: c.state.now });
  c.mine.quiet = false;
  c.update.follow();
  c.update.stop();
  c.mine.quiet = true;
  expect(await c.pass(5)).toBe(0);
});

it("leaves only what Alpha's first programs know, which stay the updater there, and reads past what a later version adds", () => {
  expect([...UPDATE_FILES].sort()).toEqual(["update-ended", "update-feed", "update-request", "update-result"]);
  const c = computer(), written = { [UPDATE_REQUEST]: { at: 1 }, [UPDATE_ENDED]: { at: 1 }, [UPDATE_FEED]: { version: 42, at: 1, name: "0.4.2" }, [UPDATE_RESULT]: { outcome: "updated", at: 1, version: 42, name: "0.4.2" } } as const;
  for (const [name, value] of Object.entries(written) as [keyof typeof written, never][]) {
    writeUpdateFile(c.root, name, value);
    expect(readUpdateFile(c.root, name)).toEqual(value);
    writeFileSync(join(c.root, name), JSON.stringify({ ...(value as object), more: true }), { mode: 0o600 });
    expect(readUpdateFile(c.root, name), name).toEqual(value);
  }
});
