import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { forgetShortcuts, savedShortcuts, saveShortcutChanges, shortcutChanges, SHORTCUTS_FILE, shortcutStates } from "../shortcuts-store";

let folder: string;
const file = () => path.join(folder, SHORTCUTS_FILE);
const reopen = () => forgetShortcuts();
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-shortcuts-"));
  vi.stubEnv("ZEROS_DATA_DIR", folder);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  reopen();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  reopen();
  fs.rmSync(folder, { recursive: true });
});

const OFF = { off: true } as const;

describe("the shortcuts the person changed", () => {
  it("are none before the first change, and nothing is written for that", () => {
    expect(shortcutChanges()).toEqual({});
    expect(fs.readdirSync(folder)).toEqual([]);
  });

  it("are kept for the next start, and only what differs from the standard", () => {
    saveShortcutChanges({ "search-files": { keys: "⌃⌘P", code: "KeyP" }, "open-folder": OFF });
    expect(shortcutStates().get("open-folder")?.now).toBeNull();
    saveShortcutChanges({ "open-folder": null });
    expect(shortcutStates().get("open-folder")?.now?.keys).toBe("⇧⌘O");
    reopen();
    expect(shortcutChanges()).toEqual({ "search-files": { keys: "⌃⌘P", code: "KeyP" } });
    expect(shortcutStates().get("search-files")?.now?.keys).toBe("⌃⌘P");
    expect(JSON.parse(fs.readFileSync(file(), "utf8"))).toEqual({ version: 1, changes: { "search-files": { keys: "⌃⌘P", code: "KeyP" } } });
    expect(fs.readdirSync(folder)).toEqual([SHORTCUTS_FILE]);
  });

  it("lose only a wrong entry, and keep one from a newer Zeros", () => {
    fs.writeFileSync(file(), JSON.stringify({ version: 1, changes: { "search-files": { keys: 5 }, "open-folder": OFF, "from-tomorrow": OFF } }));
    expect(shortcutChanges()).toEqual({ "open-folder": OFF, "from-tomorrow": OFF });
    saveShortcutChanges({ "open-folder": null });
    reopen();
    expect(shortcutChanges()).toEqual({ "from-tomorrow": OFF });
  });

  it.each(["{", "[]", '{"version":2,"changes":{}}', '{"version":1}', `{"version":1,"changes":{}}${" ".repeat(70_000)}`])(
    "start as the standard ones when the file can't be read, and it stays beside the first change (%#)",
    (text) => {
      fs.writeFileSync(file(), text);
      expect(shortcutChanges()).toEqual({});
      expect(savedShortcuts()).toEqual({ changes: {}, damaged: true });
      expect(fs.readFileSync(file(), "utf8")).toBe(text);
      saveShortcutChanges({ "open-folder": OFF });
      expect(savedShortcuts()).toEqual({ changes: { "open-folder": OFF }, damaged: false });
      const kept = fs.readdirSync(folder).filter((name) => name !== SHORTCUTS_FILE);
      expect(kept).toEqual([expect.stringMatching(/^shortcuts\.json\.damaged-/)]);
      expect(fs.readFileSync(path.join(folder, kept[0]), "utf8")).toBe(text);
      reopen();
      expect(shortcutChanges()).toEqual({ "open-folder": OFF });
    },
  );

  it("save also when the damaged file was thrown away meanwhile", () => {
    fs.writeFileSync(file(), "{");
    reopen();
    expect(shortcutChanges()).toEqual({});
    fs.rmSync(file());
    saveShortcutChanges({ "open-folder": OFF });
    expect(shortcutChanges()).toEqual({ "open-folder": OFF });
    expect(fs.readdirSync(path.dirname(file()))).toEqual(["shortcuts.json"]);
  });

  it("are on again once the file can be read", () => {
    fs.writeFileSync(file(), "{");
    expect(savedShortcuts().damaged).toBe(true);
    fs.writeFileSync(file(), JSON.stringify({ version: 1, changes: { "open-folder": OFF } }));
    expect(savedShortcuts().damaged).toBe(true);
    forgetShortcuts();
    expect(savedShortcuts()).toEqual({ changes: { "open-folder": OFF }, damaged: false });
    expect(shortcutStates().get("open-folder")?.now).toBeNull();
  });

  it("take the first change too when the file was repaired meanwhile, and nothing is set aside", () => {
    fs.writeFileSync(file(), "{");
    expect(savedShortcuts().damaged).toBe(true);
    fs.writeFileSync(file(), JSON.stringify({ version: 1, changes: { "open-folder": OFF } }));
    saveShortcutChanges({ "search-files": OFF });
    expect(savedShortcuts()).toEqual({ changes: { "open-folder": OFF, "search-files": OFF }, damaged: false });
    expect(fs.readdirSync(folder)).toEqual([SHORTCUTS_FILE]);
  });

  it("leave a damaged file in its place when the new one can't be put there", () => {
    fs.writeFileSync(file(), "{");
    expect(savedShortcuts().damaged).toBe(true);
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(from).endsWith(".tmp")) throw new Error("disk full");
      rename(from, to);
    });
    syncBuiltinESMExports();
    expect(() => saveShortcutChanges({ "search-files": OFF })).toThrow("disk full");
    spy.mockRestore();
    syncBuiltinESMExports();
    expect(savedShortcuts()).toEqual({ changes: {}, damaged: true });
    expect(fs.readdirSync(folder)).toEqual([SHORTCUTS_FILE]);
    expect(fs.readFileSync(file(), "utf8")).toBe("{");
  });

  it("are read where the folder itself is a link", () => {
    const link = `${folder}-link`;
    fs.symlinkSync(folder, link);
    vi.stubEnv("ZEROS_DATA_DIR", link);
    saveShortcutChanges({ "open-folder": OFF });
    reopen();
    expect(savedShortcuts()).toEqual({ changes: { "open-folder": OFF }, damaged: false });
    fs.unlinkSync(link);
  });

  it("start over with an empty change", () => {
    fs.writeFileSync(file(), "{");
    saveShortcutChanges({});
    expect(savedShortcuts()).toEqual({ changes: {}, damaged: false });
    expect(fs.readdirSync(folder)).toHaveLength(2);
    reopen();
    expect(savedShortcuts()).toEqual({ changes: {}, damaged: false });
  });

  it("stay as they were when they can't be saved", () => {
    saveShortcutChanges({ "open-folder": OFF });
    vi.stubEnv("ZEROS_DATA_DIR", path.join(file(), "not-a-folder"));
    expect(() => saveShortcutChanges({ "search-files": OFF })).toThrow();
    expect(shortcutChanges()).toEqual({ "open-folder": OFF });
    expect(shortcutStates().get("search-files")?.now?.keys).toBe("⌘P");
  });
});
