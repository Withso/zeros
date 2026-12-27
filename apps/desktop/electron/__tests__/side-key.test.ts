import { describe, expect, it } from "vitest";
import { resolveShortcuts } from "../../shared/shortcut-changes";
import { sideKey } from "../side-key";

const press = { type: "keyDown", key: "b", code: "KeyB", meta: true, control: false, alt: false, shift: false, isAutoRepeat: false };
const period = { ...press, key: ".", code: "Period" };
const command = (input: typeof press, platform: NodeJS.Platform = "darwin") => sideKey(input, platform)?.command ?? null;
const changed = resolveShortcuts({
  "toggle-sidebar": { keys: "⌃⌘S", code: "KeyS" },
  "toggle-right-panel": { off: true },
  // On Dvorak the G is where others have the U.
  "toggle-both-sides": { keys: "⌥⌘G", code: "KeyU" },
});

describe("sideKey", () => {
  it("knows the key of each side, and a press from one that is held", () => {
    expect(sideKey(press, "darwin")).toEqual({ command: "toggle-sidebar", held: false, inMenuBar: true });
    expect(sideKey({ ...press, isAutoRepeat: true }, "darwin")).toEqual({ command: "toggle-sidebar", held: true, inMenuBar: true });
    expect(sideKey(period, "darwin")).toEqual({ command: "toggle-both-sides", held: false, inMenuBar: true });
    // macOS writes ∫ for ⌥B.
    expect(sideKey({ ...press, key: "∫", alt: true }, "darwin")).toEqual({ command: "toggle-right-panel", held: false, inMenuBar: true });
    expect(command({ ...press, meta: false, control: true }, "linux")).toBe("toggle-sidebar");
    expect(command({ ...period, meta: false, control: true }, "linux")).toBe("toggle-both-sides");
  });

  it("knows them on a keyboard without Latin letters, and with Caps Lock", () => {
    expect(command({ ...press, key: "и" })).toBe("toggle-sidebar");
    // Thai writes a vowel sign there, Arabic two letters.
    expect(command({ ...press, key: "ิ" })).toBe("toggle-sidebar");
    expect(command({ ...press, key: "لا" })).toBe("toggle-sidebar");
    expect(command({ ...press, key: "B" })).toBe("toggle-sidebar");
    expect(command({ ...period, key: "ю" })).toBe("toggle-both-sides");
    // Dvorak writes x where others write b, and v where others write a full stop.
    expect(command({ ...press, key: "x" })).toBeNull();
    expect(command({ ...period, key: "v" })).toBeNull();
    // French keyboards write a colon there.
    expect(command({ ...period, key: ":" })).toBeNull();
  });

  it("says when the menu bar can't run a key the person chose", () => {
    const states = resolveShortcuts({ "toggle-sidebar": { keys: "F6", code: "F6" }, "toggle-both-sides": { keys: "⌃⌘S", code: "KeyS" } });
    expect(sideKey({ ...press, key: "F6", code: "F6", meta: false }, "darwin", states)).toEqual({ command: "toggle-sidebar", held: false, inMenuBar: false });
    expect(sideKey({ ...press, key: "s", code: "KeyS", control: true }, "darwin", states)).toEqual({ command: "toggle-both-sides", held: false, inMenuBar: true });
  });

  it("knows the key that searches the files, which the menu bar never runs", () => {
    const search = { ...press, key: "F", code: "KeyF", shift: true };
    expect(sideKey(search, "darwin")).toEqual({ command: "search-text", held: false, inMenuBar: false });
    expect(command({ ...search, shift: false, key: "f" })).toBeNull();
    const states = resolveShortcuts({ "search-text": { keys: "⌃⌘F", code: "KeyF" } });
    expect(sideKey({ ...search, key: "f", shift: false, control: true }, "darwin", states)).toEqual({ command: "search-text", held: false, inMenuBar: false });
    expect(sideKey(search, "darwin", states)).toBeNull();
  });

  it("follows the person's keys, and none while a side has none", () => {
    const own = (input: typeof press) => sideKey(input, "darwin", changed)?.command ?? null;
    expect(own({ ...press, key: "s", code: "KeyS", control: true })).toBe("toggle-sidebar");
    expect(own(press)).toBeNull();
    expect(own({ ...press, key: "∫", alt: true })).toBeNull();
    expect(own({ ...press, key: "©", code: "KeyU", alt: true })).toBe("toggle-both-sides");
    expect(own({ ...press, key: "ˍ", code: "KeyG", alt: true })).toBeNull();
    // The person's own Control is no Command elsewhere.
    expect(sideKey({ ...press, key: "s", code: "KeyS", meta: false, control: true }, "linux", changed)).toBeNull();
  });

  it("leaves Control keys that a text field or a terminal may want to the window", () => {
    const own = resolveShortcuts({ "toggle-sidebar": { keys: "⌃N", code: "KeyN" } });
    expect(sideKey({ ...press, key: "n", code: "KeyN", meta: false, control: true, isAutoRepeat: true }, "darwin", own)).toBeNull();
  });

  it("leaves every other key alone", () => {
    for (const other of [{ type: "keyUp" }, { shift: true }, { control: true }, { meta: false }, { meta: false, control: true }]) {
      expect(command({ ...press, ...other })).toBeNull();
      expect(command({ ...period, ...other })).toBeNull();
    }
    expect(command({ ...press, key: "n", code: "KeyN" })).toBeNull();
    expect(command({ ...period, alt: true })).toBeNull();
  });
});
