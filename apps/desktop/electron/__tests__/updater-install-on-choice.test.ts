import { afterEach, beforeEach, expect, it, vi } from "vitest";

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
  handlers: new Map<string, (...args: unknown[]) => void>(),
  nativeHandlers: new Map<string, (...args: unknown[]) => void>(),
}));
vi.mock("electron", () => ({
  app: mocks.app,
  autoUpdater: { on: (name: string, handler: (...args: unknown[]) => void) => mocks.nativeHandlers.set(name, handler) },
  net: { fetch: vi.fn() },
  powerMonitor: { on: vi.fn() },
}));
vi.mock("electron-updater", () => ({ autoUpdater: mocks.updater }));
vi.mock("../ipc/events", () => ({ emitEvent: vi.fn() }));
vi.mock("../runtime-mode", () => ({ IS_PACKAGED: true }));
vi.mock("../relaunch-guard", () => ({ startUpdateRelaunchGuard: mocks.startUpdateRelaunchGuard }));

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
afterEach(() => { Object.defineProperty(process, "platform", platform); });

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
