import { describe, expect, it } from "vitest";
import { sideKey } from "../side-key";

const press = { type: "keyDown", key: "b", code: "KeyB", meta: true, control: false, alt: false, shift: false, isAutoRepeat: false };
const period = { ...press, key: ".", code: "Period" };
const command = (input: typeof press, platform: NodeJS.Platform = "darwin") => sideKey(input, platform)?.command ?? null;

describe("sideKey", () => {
  it("knows the key of each side, and a press from one that is held", () => {
    expect(sideKey(press, "darwin")).toEqual({ command: "toggle-sidebar", held: false });
    expect(sideKey({ ...press, isAutoRepeat: true }, "darwin")).toEqual({ command: "toggle-sidebar", held: true });
    expect(sideKey(period, "darwin")).toEqual({ command: "toggle-both-sides", held: false });
    // macOS writes ∫ for ⌥B.
    expect(sideKey({ ...press, key: "∫", alt: true }, "darwin")).toEqual({ command: "toggle-right-panel", held: false });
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

  it("leaves every other key alone", () => {
    for (const other of [{ type: "keyUp" }, { shift: true }, { control: true }, { meta: false }, { meta: false, control: true }]) {
      expect(command({ ...press, ...other })).toBeNull();
      expect(command({ ...period, ...other })).toBeNull();
    }
    expect(command({ ...press, key: "n", code: "KeyN" })).toBeNull();
    expect(command({ ...period, alt: true })).toBeNull();
  });
});
