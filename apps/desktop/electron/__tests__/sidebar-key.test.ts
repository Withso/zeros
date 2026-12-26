import { describe, expect, it } from "vitest";
import { sidebarKey } from "../sidebar-key";

const press = { type: "keyDown", key: "b", code: "KeyB", meta: true, control: false, alt: false, shift: false, isAutoRepeat: false };

describe("sidebarKey", () => {
  it("knows a press of ⌘B from one that is held", () => {
    expect(sidebarKey(press, "darwin")).toBe("press");
    expect(sidebarKey({ ...press, isAutoRepeat: true }, "darwin")).toBe("held");
    expect(sidebarKey({ ...press, meta: false, control: true }, "linux")).toBe("press");
  });

  it("knows it on a keyboard without Latin letters, and with Caps Lock", () => {
    expect(sidebarKey({ ...press, key: "и" }, "darwin")).toBe("press");
    expect(sidebarKey({ ...press, key: "B" }, "darwin")).toBe("press");
    // Dvorak writes x where others write b.
    expect(sidebarKey({ ...press, key: "x" }, "darwin")).toBeNull();
  });

  it("leaves every other key alone", () => {
    for (const other of [{ type: "keyUp" }, { key: "n", code: "KeyN" }, { alt: true }, { shift: true }, { control: true }, { meta: false }, { meta: false, control: true }])
      expect(sidebarKey({ ...press, ...other }, "darwin")).toBeNull();
  });
});
