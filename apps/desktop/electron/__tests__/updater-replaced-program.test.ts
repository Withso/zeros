// Two people on one Mac share /Applications/Zeros.app. When one of them updates it, the other's running app no
// longer matches the program on disk, and Squirrel refuses to install ("Could not get code signature for running
// application"). Nothing is left to install then: the app only has to close and open again.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const mocks = vi.hoisted(() => ({
  app: { on: vi.fn(), quit: vi.fn(), relaunch: vi.fn(), getVersion: () => "1.2.3-alpha.9" },
  updater: {
    on: vi.fn(), checkForUpdates: vi.fn(async () => null), downloadUpdate: vi.fn(async () => []),
    quitAndInstall: vi.fn(), setFeedURL: vi.fn(),
  },
  startUpdateRelaunchGuard: vi.fn(),
  handlers: new Map<string, (...args: unknown[]) => void>(),
}));
vi.mock("electron", () => ({
  app: mocks.app, autoUpdater: { on: vi.fn() }, net: { fetch: vi.fn(async () => ({ ok: false, status: 503 })) }, powerMonitor: { on: vi.fn() },
}));
vi.mock("electron-updater", () => ({ autoUpdater: mocks.updater }));
vi.mock("../ipc/events", () => ({ emitEvent: vi.fn() }));
vi.mock("../runtime-mode", () => ({ IS_PACKAGED: true }));
vi.mock("../relaunch-guard", () => ({ startUpdateRelaunchGuard: mocks.startUpdateRelaunchGuard }));
vi.mock("../../src/engine/runtime", () => ({ channel: () => "alpha" }));
vi.mock("../client-upgrade-signal", () => ({ onClientUpgrade: vi.fn() }));

const RUNNING = "1.2.3-alpha.9", OFFERED = "1.2.3-alpha.10", LATER = "1.2.3-alpha.11";
const platform = Object.getOwnPropertyDescriptor(process, "platform")!, execPath = process.execPath;
let bundle = "";
/** The program on disk, as electron-builder writes its Info.plist. */
function onDisk(version: string): void {
  fs.writeFileSync(path.join(bundle, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
  <dict>
    <key>CFBundleIdentifier</key>
    <string>com.zeros.alpha</string>
    <key>CFBundleShortVersionString</key>
    <string>${version}</string>
    <key>CFBundleVersion</key>
    <string>900</string>
  </dict>
</plist>
`);
}
const guards: Array<{ reopen: boolean; kill: ReturnType<typeof vi.fn> }> = [];
const waiting = () => guards.filter(guard => !guard.kill.mock.calls.length).map(guard => guard.reopen ? "opens" : "watches");

beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks();
  mocks.handlers.clear(); guards.length = 0;
  mocks.app.quit.mockReset(); mocks.updater.quitAndInstall.mockReset();
  mocks.updater.checkForUpdates.mockReset().mockResolvedValue(null);
  mocks.updater.on.mockImplementation((name: string, handler: (...args: unknown[]) => void) => { mocks.handlers.set(name, handler); });
  mocks.startUpdateRelaunchGuard.mockReset().mockImplementation((options?: { reopen?: boolean }) => {
    const guard = { reopen: options?.reopen === true, kill: vi.fn(), once: vi.fn() };
    guards.push(guard);
    return guard;
  });
  bundle = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "zeros-replaced-")), "Zeros Alpha.app");
  fs.mkdirSync(path.join(bundle, "Contents", "MacOS"), { recursive: true });
  onDisk(RUNNING);
  process.execPath = path.join(bundle, "Contents", "MacOS", "Zeros Alpha");
  Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
});
afterEach(async () => {
  vi.useRealTimers();
  process.execPath = execPath;
  Object.defineProperty(process, "platform", platform);
  fs.rmSync(path.dirname(bundle), { recursive: true, force: true });
  (await import("../quit-barrier")).resetQuitBarrierForTests();
});

const focus = () => (mocks.app.on.mock.calls.find(([event]) => event === "browser-window-focus")![1] as () => void)();
const flush = async () => { for (let round = 0; round < 5; round++) await new Promise(resolve => setImmediate(resolve)); };
async function started() {
  const updater = await import("../updater");
  updater.setupUpdater();
  await flush();
  return updater;
}
async function offered(version = OFFERED) {
  const updater = await started();
  mocks.handlers.get("update-available")!({ version });
  mocks.handlers.get("update-downloaded")!({ version });
  return updater;
}

it("installs as always while the program on disk is the running one", async () => {
  const updater = await offered();
  expect(updater.installStagedUpdate()).toBe(true);
  await flush();
  expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce();
  expect(mocks.app.quit).not.toHaveBeenCalled();
  expect(waiting()).toEqual(["watches"]);
});

it.each([["the offered version", OFFERED], ["a later one than offered", LATER], ["an earlier one than offered, still newer than the running one", "1.2.3-alpha.9.1"]])(
  "only closes and opens again when %s is already on disk", async (_, version) => {
    const updater = await offered();
    onDisk(version);
    expect(updater.installStagedUpdate()).toBe(true);
    await flush();
    expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(mocks.app.quit).toHaveBeenCalledOnce();
    expect(waiting()).toEqual(["opens"]);
    expect(updater.getUpdaterStatus()).toMatchObject({ kind: "ready", installing: true });
  });

it("closes and opens again when the other update lands while this one installs", async () => {
  const updater = await offered();
  updater.installStagedUpdate();
  await flush();
  onDisk(OFFERED);
  mocks.handlers.get("error")!(new Error("Could not get code signature for running application"));
  expect(mocks.app.quit).toHaveBeenCalledOnce();
  // The guard of the failed install opens nothing, so another one takes its place.
  expect(waiting()).toEqual(["opens"]);
  expect(updater.getUpdaterStatus()).toMatchObject({ kind: "ready", installing: true });
  mocks.handlers.get("error")!(new Error("a second report of the same failure"));
  expect(waiting()).toEqual(["opens"]);
  expect(mocks.app.quit).toHaveBeenCalledOnce();
});

it("still says so when an install fails with the running program on disk", async () => {
  const updater = await offered();
  updater.installStagedUpdate();
  await flush();
  // The first failure is tried once more.
  for (let failure = 0; failure < 2; failure++) mocks.handlers.get("error")!(new Error("Squirrel could not read the update"));
  expect(mocks.app.quit).not.toHaveBeenCalled();
  expect(updater.getUpdaterStatus()).toMatchObject({ kind: "error" });
  expect(waiting()).toEqual([]);
});

it("runs the quit steps first, and never closes when nothing could open the app again", async () => {
  const { holdQuitFor } = await import("../quit-barrier");
  let finish!: () => void;
  holdQuitFor(() => new Promise<void>(resolve => { finish = resolve; }));
  const updater = await offered();
  onDisk(OFFERED);
  updater.installStagedUpdate();
  await flush();
  expect(mocks.app.quit).not.toHaveBeenCalled();
  mocks.startUpdateRelaunchGuard.mockReturnValue(null);
  finish();
  await flush();
  expect(mocks.app.quit).not.toHaveBeenCalled();
});

it("keeps running and offers Restart again when the app doesn't close in time", async () => {
  const { holdQuitFor } = await import("../quit-barrier");
  const resumed = vi.fn();
  holdQuitFor(async () => {}, resumed);
  const updater = await offered();
  onDisk(OFFERED);
  vi.useFakeTimers();
  updater.installStagedUpdate();
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.app.quit).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(updater.INSTALL_WAIT_MS);
  expect(resumed).toHaveBeenCalledOnce();
  expect(waiting()).toEqual([]);
  expect(mocks.app.quit).toHaveBeenCalledOnce();
  expect(updater.getUpdaterStatus()).toMatchObject({ kind: "ready", version: OFFERED });
  expect(updater.getUpdaterStatus()).not.toHaveProperty("installing");
});

it("offers Restart by itself once the program on disk is newer, without asking the feed", async () => {
  const updater = await started();
  mocks.updater.checkForUpdates.mockClear();
  focus();
  expect(updater.getUpdaterStatus()).toMatchObject({ kind: "idle" });
  onDisk(OFFERED);
  focus();
  expect(updater.getUpdaterStatus()).toMatchObject({ kind: "ready", version: OFFERED });
  const { revision } = updater.getUpdaterStatus();
  focus();
  expect(updater.getUpdaterStatus().revision).toBe(revision);
  expect(mocks.updater.checkForUpdates).not.toHaveBeenCalled();
  onDisk(LATER);
  expect(await updater.updaterCheck({}, {} as never)).toEqual({ version: LATER });
  expect(updater.getUpdaterStatus()).toMatchObject({ kind: "ready", version: LATER });
  expect(updater.installStagedUpdate()).toBe(true);
  await flush();
  expect(mocks.app.quit).toHaveBeenCalledOnce();
});

it("notices it at the ordinary check, with no window in front", async () => {
  vi.useFakeTimers();
  const updater = await import("../updater");
  updater.setupUpdater();
  await vi.advanceTimersByTimeAsync(0);
  onDisk(OFFERED);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(updater.getUpdaterStatus()).toMatchObject({ kind: "ready", version: OFFERED });
  // The chain of checks goes on: the next one sees a still newer program.
  onDisk(LATER);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(updater.getUpdaterStatus()).toMatchObject({ kind: "ready", version: LATER });
});

it("downloads a required version that is newer than the one on disk", async () => {
  const updater = await started();
  mocks.updater.checkForUpdates.mockClear();
  onDisk(OFFERED);
  updater.requireClientUpgrade({ minimumVersion: LATER, latestVersion: LATER });
  await flush();
  expect(mocks.updater.checkForUpdates).toHaveBeenCalledOnce();
  expect(updater.getUpdaterStatus()).not.toMatchObject({ kind: "ready" });
  mocks.handlers.get("update-available")!({ version: LATER });
  mocks.handlers.get("update-downloaded")!({ version: LATER });
  // Nothing can be installed over an exchanged program, so the first Restart opens the one on disk.
  await updater.updaterInstall({ requireReady: true }, {} as never);
  await flush();
  expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
  expect(mocks.app.quit).toHaveBeenCalledOnce();
});

it.each([["older", "1.2.2"], ["unreadable", "not a version"]])("ignores an %s program on disk", async (_, version) => {
  const updater = await started();
  onDisk(version);
  focus();
  expect(updater.getUpdaterStatus()).toMatchObject({ kind: "idle" });
  fs.rmSync(path.join(bundle, "Contents", "Info.plist"));
  focus();
  expect(updater.getUpdaterStatus()).toMatchObject({ kind: "idle" });
});
