import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  app: { on: vi.fn(), quit: vi.fn(), relaunch: vi.fn() },
  updater: {
    on: vi.fn(),
    checkForUpdates: vi.fn(async () => null),
    downloadUpdate: vi.fn(async () => []),
    quitAndInstall: vi.fn(),
    setFeedURL: vi.fn(),
    autoInstallOnAppQuit: true,
  },
  guard: { kill: vi.fn(), once: vi.fn() },
  startUpdateRelaunchGuard: vi.fn(),
  handOverAgain: vi.fn(),
  handlers: new Map<string, (...args: unknown[]) => void>(),
  nativeHandlers: new Map<string, (...args: unknown[]) => void>(),
}));
vi.mock("electron", () => ({
  app: mocks.app,
  autoUpdater: { on: (name: string, handler: (...args: unknown[]) => void) => mocks.nativeHandlers.set(name, handler), checkForUpdates: mocks.handOverAgain },
  net: { fetch: vi.fn() },
  powerMonitor: { on: vi.fn() },
}));
vi.mock("electron-updater", () => ({ autoUpdater: mocks.updater }));
vi.mock("../ipc/events", () => ({ emitEvent: vi.fn() }));
vi.mock("../runtime-mode", () => ({ IS_PACKAGED: true }));
vi.mock("../relaunch-guard", () => ({ startUpdateRelaunchGuard: mocks.startUpdateRelaunchGuard }));
vi.mock("../../src/engine/runtime", () => ({ channel: () => "alpha" }));
vi.mock("../client-upgrade-signal", () => ({ onClientUpgrade: vi.fn() }));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.handlers.clear(); mocks.nativeHandlers.clear();
  mocks.updater.autoInstallOnAppQuit = true;
  mocks.updater.on.mockImplementation((name: string, handler: (...args: unknown[]) => void) => { mocks.handlers.set(name, handler); });
  mocks.startUpdateRelaunchGuard.mockReturnValue(mocks.guard);
  Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
});
afterEach(async () => {
  vi.useRealTimers();
  Object.defineProperty(process, "platform", platform);
  (await import("../quit-barrier")).resetQuitBarrierForTests();
});
const appHandler = (name: string) => mocks.app.on.mock.calls.find(([event]) => event === name)?.[1] as () => void;

async function downloaded() {
  const updater = await import("../updater");
  updater.setupUpdater();
  mocks.handlers.get("update-available")!({ version: "1.2.4" });
  mocks.handlers.get("update-downloaded")!({ version: "1.2.4" });
  return updater;
}

it("never hands an update to the installer that applies it on an ordinary quit", async () => {
  await downloaded();
  // Squirrel.Mac installs any update it has staged when the app quits; electron-updater stages it in the background
  // only with autoInstallOnAppQuit.
  expect(mocks.updater.autoInstallOnAppQuit).toBe(false);
  expect(mocks.app.quit).not.toHaveBeenCalled();
  expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
});

it("offers Restart once the download is verified, and installs only when the person chooses it", async () => {
  const updater = await downloaded();
  expect(updater.getUpdaterStatus()).toMatchObject({ kind: "ready", version: "1.2.4" });
  expect(updater.installStagedUpdate()).toBe(true);
  await vi.waitFor(() => expect(mocks.updater.quitAndInstall).toHaveBeenCalledWith(false, true));
});

it("remembers a Restart that comes while a version is still downloading, and leaves a line for each in the log", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {}), chosen = () => log.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith("[updater] restart chosen"));
  const updater = await import("../updater");
  updater.setupUpdater();
  mocks.handlers.get("update-available")!({ version: "1.2.4" });
  await updater.updaterInstall({}, {} as never);
  expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
  mocks.handlers.get("update-downloaded")!({ version: "1.2.4" });
  await vi.waitFor(() => expect(mocks.updater.quitAndInstall).toHaveBeenCalledWith(false, true));
  await updater.updaterInstall({}, {} as never);
  expect(chosen()).toEqual(["[updater] restart chosen: 1.2.4 is still downloading", "[updater] restart chosen: 1.2.4 is ready"]);
  log.mockRestore();
});

it("keeps the app running and says so when the installer fails after Restart was chosen", async () => {
  const { holdQuitFor, resetQuitBarrierForTests } = await import("../quit-barrier");
  resetQuitBarrierForTests();
  const resumed = vi.fn();
  holdQuitFor(async () => {}, resumed);
  const updater = await downloaded();
  updater.installStagedUpdate();
  await vi.waitFor(() => expect(mocks.updater.quitAndInstall).toHaveBeenCalled());
  mocks.handlers.get("error")!(new Error("ditto: Zeros.app/Contents/Resources/x: No space left on device"));
  expect(resumed).toHaveBeenCalledOnce();
  expect(mocks.guard.kill).toHaveBeenCalledOnce();
  expect(updater.getUpdaterStatus()).toMatchObject({ kind: "error" });
  expect((updater.getUpdaterStatus() as { message: string }).message).toMatch(/disk space/);
  resetQuitBarrierForTests();
});

describe("while the chosen install runs (Squirrel ingests for about 9 s on a real Mac)", () => {
  async function installingUpdater() {
    const { holdQuitFor } = await import("../quit-barrier");
    const resumed = vi.fn();
    holdQuitFor(async () => {}, resumed);
    const updater = await downloaded();
    expect(updater.installStagedUpdate()).toBe(true);
    // Flushed without advancing time (vi.waitFor would advance fake timers).
    for (let round = 0; round < 5 && !mocks.updater.quitAndInstall.mock.calls.length; round++) {
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0); else await new Promise(resolve => setImmediate(resolve));
    }
    expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce();
    mocks.updater.checkForUpdates.mockClear();
    return { updater, resumed };
  }

  it("treats a second Restart as the same install, even before the quit steps finish", async () => {
    const { holdQuitFor } = await import("../quit-barrier");
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const step = vi.fn(() => gate);
    holdQuitFor(step);
    const updater = await downloaded();
    expect(updater.installStagedUpdate()).toBe(true);
    expect(updater.installStagedUpdate()).toBe(true);
    await updater.updaterInstall({ requireReady: true }, {} as never);
    await vi.waitFor(() => expect(step).toHaveBeenCalled());
    finish();
    await vi.waitFor(() => expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce());
    await new Promise(resolve => setImmediate(resolve));
    expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce();
    expect(mocks.startUpdateRelaunchGuard).toHaveBeenCalledOnce();
  });

  it("tells the renderer the install is under way from the click, so it does not offer Restart again", async () => {
    const updater = await downloaded();
    updater.installStagedUpdate();
    expect(updater.getUpdaterStatus()).toMatchObject({ kind: "ready", version: "1.2.4", installing: true });
    await vi.waitFor(() => expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce());
  });

  it("runs no update check, automatic or manual, while the installer reads the zip", async () => {
    const { updater } = await installingUpdater();
    appHandler("browser-window-focus")();
    expect(await updater.updaterCheck({}, {} as never)).toEqual({ version: "1.2.4" });
    expect(mocks.updater.checkForUpdates).not.toHaveBeenCalled();
  });

  it("gives up after a bound under the relaunch guard's, resumes, and checks again at once", async () => {
    vi.useFakeTimers();
    const { updater, resumed } = await installingUpdater();
    expect(updater.INSTALL_WAIT_MS).toBeLessThan(120_000);
    await vi.advanceTimersByTimeAsync(updater.INSTALL_WAIT_MS - 1);
    expect(resumed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(resumed).toHaveBeenCalledOnce();
    expect(mocks.guard.kill).toHaveBeenCalledOnce();
    expect(updater.getUpdaterStatus()).toMatchObject({ kind: "error", message: "The update couldn't be installed. Try again in a moment." });
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledOnce();
    // The re-check finds the cached zip, so Restart is offered again.
    mocks.handlers.get("update-downloaded")!({ version: "1.2.4" });
    expect(updater.getUpdaterStatus()).toMatchObject({ kind: "ready", version: "1.2.4" });
    expect(updater.getUpdaterStatus()).not.toHaveProperty("installing");
  });

  it("hands the update over once more after a failure, then says so and checks again at once", async () => {
    vi.useFakeTimers();
    const { updater, resumed } = await installingUpdater();
    mocks.handlers.get("error")!(new Error("Squirrel could not read the update"));
    expect(updater.getUpdaterStatus()).toMatchObject({ kind: "ready", installing: true });
    expect(mocks.handOverAgain).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(updater.HAND_OVER_AGAIN_MS);
    expect(mocks.handOverAgain).toHaveBeenCalledOnce();
    expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce();
    expect(resumed).not.toHaveBeenCalled();
    mocks.handlers.get("error")!(new Error("Squirrel could not read the update"));
    expect(resumed).toHaveBeenCalledOnce();
    expect(updater.getUpdaterStatus()).toMatchObject({ kind: "error" });
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledOnce();
  });

  describe.skipIf(process.getuid?.() === 0)("on a Mac whose applications folder this account may not write", () => {
    const executable = process.execPath;
    let root: string;
    const appIn = (mode: number) => {
      root = mkdtempSync(join(tmpdir(), "zeros-apps-"));
      mkdirSync(join(root, "Applications", "Zeros.app", "Contents", "MacOS"), { recursive: true });
      chmodSync(join(root, "Applications"), mode);
      process.execPath = join(root, "Applications", "Zeros.app", "Contents", "MacOS", "Zeros");
    };
    afterEach(() => {
      process.execPath = executable;
      chmodSync(join(root, "Applications"), 0o700);
      rmSync(root, { recursive: true, force: true });
    });

    it("says that an administrator has to do it, still offers it, and tells the window to restart no more by itself", async () => {
      appIn(0o555);
      const { updater } = await installingUpdater();
      mocks.handlers.get("error")!(new Error("The authorization was cancelled"));
      expect(updater.getUpdaterStatus()).toMatchObject({ kind: "error", message: "An administrator of this Mac has to update Zeros." });
      mocks.handlers.get("update-downloaded")!({ version: "1.2.4" });
      expect(updater.getUpdaterStatus()).toMatchObject({ kind: "ready", version: "1.2.4", onlyByHand: true });
      // Somebody who knows an administrator's password can still press it.
      expect(updater.installStagedUpdate()).toBe(true);
      await vi.waitFor(() => expect(mocks.updater.quitAndInstall).toHaveBeenCalledTimes(2));
    });

    it.each([
      ["this account may write there", 0o755, new Error("Squirrel could not read the update"), /Try again in a moment/],
      ["the disk is full", 0o555, Object.assign(new Error("write"), { code: "ENOSPC" }), /free disk space/],
    ])("keeps its sentence when %s", async (_words, mode, error, message) => {
      appIn(mode);
      const { updater } = await installingUpdater();
      mocks.handlers.get("error")!(error);
      if (updater.getUpdaterStatus().kind !== "error") mocks.handlers.get("error")!(error);
      expect(updater.getUpdaterStatus()).toMatchObject({ kind: "error", message: expect.stringMatching(message) });
      mocks.handlers.get("update-downloaded")!({ version: "1.2.4" });
      expect(updater.getUpdaterStatus()).not.toHaveProperty("onlyByHand");
    });
  });
});
