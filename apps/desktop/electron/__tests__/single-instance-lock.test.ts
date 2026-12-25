import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ folder: "", got: false, full: false, exit: vi.fn(), quit: vi.fn(), box: vi.fn(), on: vi.fn() }));
vi.mock("electron", () => ({
  app: { setAsDefaultProtocolClient: () => true, requestSingleInstanceLock: () => calls.got, getPath: () => calls.folder, on: calls.on, whenReady: () => Promise.resolve(), exit: calls.exit, quit: calls.quit },
  dialog: { showErrorBox: calls.box }, powerMonitor: { on: vi.fn() }, shell: {},
}));
vi.mock("node:fs", async load => {
  const fs = await load<typeof import("node:fs")>();
  const writeFileSync = (...args: Parameters<typeof fs.writeFileSync>) => {
    if (calls.full && String(args[0]).startsWith(calls.folder)) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    return fs.writeFileSync(...args);
  };
  return { ...fs, writeFileSync, default: { ...fs, writeFileSync } };
});
vi.mock("../sidecar", () => ({ assertIsDirectory: vi.fn(), isPlausibleProject: vi.fn(), isSystemDir: vi.fn(), spawnEngine: vi.fn() }));
vi.mock("../ipc/events", () => ({ emitEvent: vi.fn(), whenRendererReady: vi.fn() }));
vi.mock("../../src/engine/runtime", () => ({ channel: () => "alpha", schemeForChannel: () => "zeros-alpha" }));
vi.mock("../github-app-flow", () => ({ completeGithubAppConnection: vi.fn(), relayGithubAppCallback: () => false }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  Object.assign(calls, { folder: mkdtempSync(join(tmpdir(), "zeros-lock-")), got: false, full: false });
});
afterEach(() => rmSync(calls.folder, { recursive: true, force: true }));
const start = async () => (await import("../deep-link")).setupDeepLink();

it("says that the disk is full in place of closing without a word", async () => {
  calls.full = true;
  await start();
  expect(calls.box).toHaveBeenCalledExactlyOnceWith("Free up some space to open Zeros", expect.stringContaining("disk is full"));
  expect(calls.exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(calls.on).not.toHaveBeenCalled();
});

it.each([["there is room", false], ["the disk is full", true]])("leaves it to the Zeros that is open, also when %s", async (_words, full) => {
  calls.full = full;
  // As Chromium writes it: a link to a name that no file has.
  symlinkSync("this-mac-4711", join(calls.folder, "SingletonLock"));
  await start();
  expect(calls.quit).toHaveBeenCalledOnce();
  expect(calls.box).not.toHaveBeenCalled();
});

it("closes quietly when the lock was refused for another reason, and leaves nothing behind", async () => {
  await start();
  expect(calls.quit).toHaveBeenCalledOnce();
  expect(calls.box).not.toHaveBeenCalled();
  expect(readdirSync(calls.folder)).toEqual([]);
});

it("starts as before with the lock", async () => {
  calls.got = true;
  calls.full = true;
  await start();
  expect(calls.quit).not.toHaveBeenCalled();
  expect(calls.box).not.toHaveBeenCalled();
  expect(existsSync(calls.folder)).toBe(true);
  expect(calls.on).toHaveBeenCalled();
});
