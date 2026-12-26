import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetShortcutsStoreForTesting, saveShortcutChanges, shortcutChanges, SHORTCUTS_FILE, shortcutStates } from "../shortcuts-store";

let folder: string;
const file = () => path.join(folder, SHORTCUTS_FILE);
const reopen = () => resetShortcutsStoreForTesting();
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
    saveShortcutChanges({ "open-folder": null });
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
      expect(fs.readFileSync(file(), "utf8")).toBe(text);
      saveShortcutChanges({ "open-folder": OFF });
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
    expect(saveShortcutChanges({ "open-folder": OFF })).toEqual({ "open-folder": OFF });
    expect(fs.readdirSync(path.dirname(file()))).toEqual(["shortcuts.json"]);
  });

  it("stay as they were when they can't be saved", () => {
    saveShortcutChanges({ "open-folder": OFF });
    vi.stubEnv("ZEROS_DATA_DIR", path.join(file(), "not-a-folder"));
    expect(() => saveShortcutChanges({ "search-files": OFF })).toThrow();
    expect(shortcutChanges()).toEqual({ "open-folder": OFF });
    expect(shortcutStates().get("search-files")?.now?.keys).toBe("⌘P");
  });
});
