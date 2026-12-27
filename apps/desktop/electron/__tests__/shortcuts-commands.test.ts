import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IpcMainInvokeEvent } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ openExternal: vi.fn(async () => {}), refreshAppMenu: vi.fn() }));
vi.mock("electron", () => ({ BrowserWindow: {}, shell: { openExternal: mocks.openExternal } }));
vi.mock("../menu", () => ({ refreshAppMenu: mocks.refreshAppMenu }));
vi.mock("../shortcut-recording", () => ({ recordShortcuts: vi.fn() }));

import { shortcutsGet, shortcutsOpenSettings, shortcutsSave } from "../ipc/commands/shortcuts";
import { forgetShortcuts, SHORTCUTS_FILE } from "../shortcuts-store";

const OFF = { off: true } as const;
const event = {} as IpcMainInvokeEvent;
let folder: string;
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-shortcuts-"));
  vi.stubEnv("ZEROS_DATA_DIR", folder);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  forgetShortcuts();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  forgetShortcuts();
  fs.rmSync(folder, { recursive: true });
});

it("reads the file again only when it is asked to, and then renews the menu", async () => {
  const file = path.join(folder, SHORTCUTS_FILE);
  fs.writeFileSync(file, "{");
  expect(await shortcutsGet({}, event)).toEqual({ changes: {}, damaged: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, changes: { "open-folder": OFF } }));
  expect(await shortcutsGet({}, event)).toEqual({ changes: {}, damaged: true });
  expect(mocks.refreshAppMenu).not.toHaveBeenCalled();
  expect(await shortcutsGet({ again: true }, event)).toEqual({ changes: { "open-folder": OFF }, damaged: false });
  expect(mocks.refreshAppMenu).toHaveBeenCalledOnce();
});

it("answers a save with everything that is saved, and refuses what is no change", async () => {
  await shortcutsSave({ patch: { "open-folder": OFF } }, event);
  expect(await shortcutsSave({ patch: { "search-files": OFF } }, event)).toEqual({ changes: { "open-folder": OFF, "search-files": OFF }, damaged: false });
  await expect(shortcutsSave({ patch: { "search-files": { keys: "P", code: "KeyP" } } }, event)).rejects.toThrow();
  await expect(shortcutsSave({}, event)).rejects.toThrow();
  expect(mocks.refreshAppMenu).toHaveBeenCalledTimes(2);
});

it("opens the keyboard shortcuts of the Mac and nothing the page asks for", async () => {
  await shortcutsOpenSettings({ url: "https://example.com" }, event);
  expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith("x-apple.systempreferences:com.apple.preference.keyboard?Shortcuts");
});
