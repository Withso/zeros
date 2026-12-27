import { describe, expect, it } from "vitest";

import { patchShortcutChanges, readShortcutChange, resolveShortcuts, sameShortcutKeys } from "../../../../shared/shortcut-changes";
import { controlKeyLimit, parseShortcut, pressedShortcut, shortcutAccelerator, shortcutAnswers, shortcutPress, type ShortcutPress } from "../../../../shared/shortcut-keys";
import { DESIGN_SHORTCUTS } from "../../../../shared/shortcut-table";
import { designCommand } from "../../features/design-workspace/design-palette";

const press = (key: string, code: string, change: Partial<ShortcutPress> = {}): ShortcutPress =>
  ({ key, code, control: false, alt: false, shift: false, meta: false, ...change });
const now = (changes: Parameters<typeof resolveShortcuts>[0], id: string) => resolveShortcuts(changes).get(id)?.now;

describe("resolveShortcuts", () => {
  it("keeps the standard keys where nothing was changed", () => {
    expect(now({}, "search-files")).toEqual({ keys: "⌘P" });
    // A row with two sets of keys has one entry for each.
    expect([now({}, "parent-session"), now({}, "parent-session.2")]).toEqual([{ keys: "⌘[" }, { keys: "⌘]" }]);
  });

  it("gives a command the person's keys, or none", () => {
    expect(now({ "search-files": { keys: "⌃⌘P", code: "KeyP" } }, "search-files")).toEqual({ keys: "⌃⌘P", code: "KeyP" });
    expect(now({ "search-files": { off: true } }, "search-files")).toBeNull();
    expect(now({ "search-files": { keys: "⌃⌘P", code: "KeyP", off: true } }, "search-files")).toBeNull();
  });

  it("lets the person's keys win over a standard shortcut that has the same", () => {
    const changes = { "search-files": { keys: "⌘.", code: "Period" } };
    expect(now(changes, "toggle-both-sides")).toBeNull();
    expect(now(changes, "toggle-sidebar")).toEqual({ keys: "⌘B" });
  });

  it("leaves equal keys to the first of two rows", () => {
    const keys = { keys: "⌃⌘P", code: "KeyP" };
    expect([now({ "open-folder": keys, "search-files": keys }, "search-files"), now({ "open-folder": keys, "search-files": keys }, "open-folder")]).toEqual([keys, null]);
  });

  it("ignores a change to a row that can't be changed, and to one it doesn't know", () => {
    expect(now({ quit: { off: true }, gone: { off: true } }, "quit")).toEqual({ keys: "⌘Q" });
    expect(now(Object.fromEntries([["constructor", { off: true } as const]]), "constructor")).toBeUndefined();
  });

  it("leaves a smaller place its own keys", () => {
    // ⌘T is New chat, and New terminal in a terminal.
    expect(now({ "search-files": { keys: "⌘T", code: "KeyT" } }, "new-terminal")).toEqual({ keys: "⌘T" });
  });

  it("knows that the menu bar is everywhere", () => {
    expect(now({ "attach-files": { keys: "⌘,", code: "Comma" } }, "open-settings")).toBeNull();
    expect(now({ "open-settings": { keys: "⌘U", code: "KeyU" } }, "attach-files")).toBeNull();
  });
});

describe("a saved change", () => {
  it("is taken when it says keys and their place, or off", () => {
    expect(readShortcutChange({ keys: "⌃⌘P", code: "KeyP" })).toEqual({ keys: "⌃⌘P", code: "KeyP" });
    expect(readShortcutChange({ off: true, extra: 1 })).toEqual({ off: true });
    expect(readShortcutChange({ keys: "⌃⌘P", code: "KeyP", off: true })).toEqual({ keys: "⌃⌘P", code: "KeyP", off: true });
  });

  it.each([null, 1, "⌘P", [], {}, { keys: "⌘P" }, { code: "KeyP" }, { keys: "", code: "KeyP" }, { keys: 1, code: 2 }, { off: false }, { keys: "x".repeat(40), code: "KeyP" }])(
    "is refused as %j",
    (value) => expect(readShortcutChange(value)).toBeNull(),
  );

  it("is added, replaced and taken back", () => {
    const first = patchShortcutChanges({ "open-folder": { off: true } }, { "search-files": { off: true } });
    expect(first).toEqual({ "open-folder": { off: true }, "search-files": { off: true } });
    expect(patchShortcutChanges(first, { "open-folder": null })).toEqual({ "search-files": { off: true } });
  });
});

describe("pressedShortcut", () => {
  it.each<[string, ShortcutPress, string]>([
    ["a letter", press("p", "KeyP", { meta: true, control: true }), "⌃⌘P"],
    ["a letter that sits elsewhere", press("z", "KeyY", { meta: true }), "⌘Z"],
    ["a letter Option hides", press("´", "KeyE", { meta: true, alt: true, layoutKey: "e" }), "⌥⌘E"],
    ["a letter Option hides on Dvorak", press("©", "KeyU", { meta: true, alt: true, layoutKey: "g" }), "⌥⌘G"],
    ["a letter by its place where the layout has no Latin ones", press("и", "KeyB", { meta: true, layoutKey: "и" }), "⌘B"],
    ["a sign with Shift", press("?", "Slash", { meta: true, shift: true, layoutKey: "/" }), "⇧⌘/"],
    ["a sign with Shift, without a layout to read", press("?", "Slash", { meta: true, shift: true }), "⇧⌘/"],
    ["a sign of another layout", press("-", "Slash", { meta: true, layoutKey: "-" }), "⌘-"],
    ["what a layout types only with Command", press(".", "Period", { meta: true, layoutKey: "v" }), "⌘."],
    ["a sign where others have a letter", press(",", "KeyM", { meta: true, layoutKey: "," }), "⌘,"],
    ["a digit", press("!", "Digit1", { control: true, shift: true }), "⌃⇧1"],
    ["a digit on the number pad", press("1", "Numpad1", { control: true }), "⌃1"],
    ["a function key", press("F6", "F6"), "F6"],
    ["an arrow", press("ArrowUp", "ArrowUp", { alt: true, meta: true }), "⌥⌘↑"],
    ["Space with Option", press("\u00a0", "Space", { alt: true, control: true }), "⌃⌥Space"],
    ["Delete", press("Backspace", "Backspace", { meta: true }), "⌘⌫"],
  ])("writes %s", (_, pressed, keys) => {
    const chosen = pressedShortcut(pressed);
    expect(chosen?.keys).toBe(keys);
    // What was pressed runs it, also where nothing can read the layout.
    expect(shortcutAnswers(chosen!, { ...pressed, layoutKey: undefined })).toBe("yes");
    expect(shortcutAnswers(chosen!, { ...pressed, shift: !pressed.shift })).toBe("no");
  });

  it("knows no keys without a place", () => {
    expect(pressedShortcut(press("a", ""))).toBeNull();
  });
});

describe("a saved or sent change", () => {
  it.each(["a", "⇧A", "⌥G", "⌘", "⌘Q", "⌃⌘F", "⌘←", "F5", "⌃R"])("can't be %s", (keys) => {
    expect(readShortcutChange({ keys, code: "KeyA" })).toBeNull();
    expect(readShortcutChange({ keys, code: "KeyA", off: true })).toEqual({ off: true });
  });

  it.each(["⌘J", "⌃G", "F6", "⌥⌘←", "⌃⌥Space"])("can be %s", (keys) => {
    expect(readShortcutChange({ keys, code: "KeyA" })).toEqual({ keys, code: "KeyA" });
  });
});

describe("chosen keys", () => {
  it("follow their letter to another layout, and stay in place with Option", () => {
    expect(shortcutAnswers({ keys: "⌘Z", code: "KeyZ" }, press("z", "KeyY", { meta: true }))).toBe("yes");
    expect(shortcutAnswers({ keys: "⌥⌘G", code: "KeyU" }, press("©", "KeyU", { alt: true, meta: true }))).toBe("yes");
    expect(shortcutAnswers({ keys: "⌥⌘G", code: "KeyU" }, press("©", "KeyG", { alt: true, meta: true }))).toBe("no");
    expect(shortcutAnswers({ keys: "⌃1", code: "Digit1" }, press("1", "Numpad1", { control: true }))).toBe("yes");
  });

  it("are the same as others when one press would run both", () => {
    const same = (keys: string, code: string, id: string) => sameShortcutKeys({ keys, code }, resolveShortcuts({}).get(id)!);
    expect(same("⌥⇧⌘T", "KeyT", "toggle-theme")).toBe(true);
    expect(same("⌘3", "Digit3", "workspace-by-number")).toBe(true);
    expect(same("⌘0", "Digit0", "workspace-by-number")).toBe(false);
    expect(same("⌃⌘P", "KeyP", "search-files")).toBe(false);
    // French keyboards have ":" where others have "/", which the window goes by.
    expect(same("⌥⌘:", "Slash", "show-shortcuts")).toBe(true);
    // The menu bar goes by the sign: ";" is where others have ",".
    expect(same("⌘;", "Comma", "open-settings")).toBe(false);
    expect(same("⌘,", "KeyM", "open-settings")).toBe(true);
    expect(same("⌘)", "Minus", "zoom-out")).toBe(false);
  });

  it("with Control alone stand down where a terminal or macOS uses them", () => {
    const limit = (key: string, code: string, change: Partial<ShortcutPress> = {}) => controlKeyLimit(press(key, code, { control: true, ...change }));
    expect(limit("g", "KeyG")).toBe("terminal");
    expect(limit("k", "KeyK")).toBe("text");
    expect(limit("[", "BracketLeft")).toBe("terminal");
    expect(limit("k", "KeyK", { meta: true })).toBeNull();
    expect(limit("`", "Backquote")).toBeNull();
    expect(limit("ArrowUp", "ArrowUp")).toBeNull();
  });
});

describe("a press as keys", () => {
  it("keeps letters that have no capital, and leaves out keys that only have a name", () => {
    expect(pressedShortcut(press("ß", "Minus", { control: true, meta: true, layoutKey: "ß" }))?.keys).toBe("⌃⌘ß");
    expect(pressedShortcut(press("ö", "Semicolon", { meta: true, layoutKey: "ö" }))?.keys).toBe("⌘Ö");
    expect(pressedShortcut(press("AudioVolumeUp", "AudioVolumeUp"))).toBeNull();
    expect(shortcutAccelerator("⌃⌘+")).toBe("Control+CmdOrCtrl+Plus");
  });
});

describe("Design's keys", () => {
  it("are the ones its commands have", () => {
    for (const { id, label, keys } of DESIGN_SHORTCUTS) {
      if (id === "properties") continue;
      const command = designCommand(id);
      expect([command?.label, command?.shortcut]).toEqual([label, keys]);
      const { meta = false, shift = false, alt = false, key } = command!.press;
      expect(shortcutPress({ keys })).toMatchObject({ meta, shift, alt, key: expect.stringMatching(new RegExp(`^${key === "." ? "\\." : key}$`, "i")) });
    }
  });

  it("are all there that a person can choose too", async () => {
    const { readFile } = await import("node:fs/promises");
    const palette = await readFile(new URL("../../features/design-workspace/design-palette.ts", import.meta.url), "utf8");
    const own = [...palette.matchAll(/shortcut: "([^"]+)"/g)].map(([, keys]) => keys).filter((keys) => parseShortcut(keys).meta || /^F\d/.test(keys));
    expect(own.sort()).toEqual(DESIGN_SHORTCUTS.filter(({ id }) => id !== "properties").map(({ keys }) => keys as string).sort());
  });
});
