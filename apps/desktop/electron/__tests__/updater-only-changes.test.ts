import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  channel: vi.fn(() => "stable"),
  executor: { download: vi.fn() },
  handlers: new Map<string, (...args: unknown[]) => void>(),
  keep: vi.fn<(folder: string, wanted: string[]) => string | null>(() => null),
  load: vi.fn<(executor: unknown, options: { earlierMapUrl(): string | null }) => void>(),
  updater: { on: vi.fn(), checkForUpdates: vi.fn(async () => null), setFeedURL: vi.fn(), disableDifferentialDownload: false } as Record<string, unknown>,
}));
vi.mock("electron", () => ({ app: { on: vi.fn(), getVersion: () => "0.1.37" }, autoUpdater: {}, net: { fetch: vi.fn() }, powerMonitor: { on: vi.fn() } }));
vi.mock("electron-updater", () => ({ autoUpdater: mocks.updater }));
vi.mock("../ipc/events", () => ({ emitEvent: vi.fn() }));
vi.mock("../runtime-mode", () => ({ IS_PACKAGED: true }));
vi.mock("../relaunch-guard", () => ({ startUpdateRelaunchGuard: vi.fn() }));
vi.mock("../../src/engine/runtime", () => ({ channel: mocks.channel }));
vi.mock("../client-upgrade-signal", () => ({ onClientUpgrade: vi.fn() }));
vi.mock("../update-changes", () => ({ keepEarlierDownload: mocks.keep, loadOnlyChanges: mocks.load }));

let resources: string;
const resourcesPath = Object.getOwnPropertyDescriptor(process, "resourcesPath");
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.updater.httpExecutor = mocks.executor;
  (mocks.updater.on as ReturnType<typeof vi.fn>).mockImplementation((name: string, handler: (...args: unknown[]) => void) => { mocks.handlers.set(name, handler); });
  resources = mkdtempSync(join(tmpdir(), "zeros-resources-"));
  writeFileSync(join(resources, "app-update.yml"), "provider: generic\nupdaterCacheDirName: zeros-alpha-updater\n");
  Object.defineProperty(process, "resourcesPath", { configurable: true, value: resources });
});
afterEach(() => {
  rmSync(resources, { recursive: true, force: true });
  if (resourcesPath) Object.defineProperty(process, "resourcesPath", resourcesPath);
  else delete (process as { resourcesPath?: string }).resourcesPath;
});

it.each([
  ["stable", "Zeros-0.1.37-arm64-mac.zip", "https://github.com/Withso/zeros/releases/download/v0.1.37/Zeros-0.1.37-arm64-mac.zip.blockmap"],
  ["alpha", "Zeros-Alpha-0.1.37-alpha.3500-arm64-mac.zip", "https://github.com/Withso/zeros/releases/download/alpha/Zeros-Alpha-0.1.37-alpha.3500-arm64-mac.zip.blockmap"],
  ["stable", "something-else.zip", null],
])("keeps the earlier %s download of this app before a new one starts", async (channel, name, mapUrl) => {
  mocks.channel.mockReturnValue(channel);
  mocks.keep.mockReturnValue(name);
  (await import("../updater")).setupUpdater();
  // The library's own way would ask for many ranges at once and keep a second copy of every zip.
  expect(mocks.updater.disableDifferentialDownload).toBe(true);
  expect(mocks.load).toHaveBeenCalledWith(mocks.executor, expect.anything());
  const { earlierMapUrl } = mocks.load.mock.calls[0]![1];
  expect(earlierMapUrl()).toBeNull();
  mocks.handlers.get("update-available")!({ version: "0.1.38", files: [{ url: "a.zip", sha512: "one" }, { url: "a.dmg", sha512: "two" }] });
  expect(mocks.keep).toHaveBeenCalledWith(join(homedir(), "Library", "Caches", "zeros-alpha-updater"), ["one", "two"]);
  expect(earlierMapUrl()).toBe(mapUrl);
});

it("updates as before when the library has no such part", async () => {
  mocks.updater.httpExecutor = undefined;
  (await import("../updater")).setupUpdater();
  expect(mocks.load).not.toHaveBeenCalled();
  expect(mocks.updater.checkForUpdates).toHaveBeenCalled();
});
