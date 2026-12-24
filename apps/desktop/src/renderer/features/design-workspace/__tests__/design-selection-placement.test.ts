import { describe, expect, it } from "vitest";

import { designBoundsOf, placeDesignSelectionTools } from "../design-selection-placement";
import { designSelectionPanelShortcut } from "../design-selection-tools";

const area = { left: 8, top: 8, right: 992, bottom: 700 };
const tools = { width: 84, height: 32 };
const place = (x: number, y: number, width: number, height: number, target: "frame" | "layer" = "layer") =>
  placeDesignSelectionTools({ x, y, width, height }, target, tools, area);

describe("placeDesignSelectionTools", () => {
  it("centers the tools under a frame and ends them with a layer", () => {
    expect(place(100, 100, 400, 200, "frame")).toEqual({ x: 258, y: 310 });
    expect(place(100, 100, 400, 200)).toEqual({ x: 416, y: 310 });
  });

  it("goes above without room below, clear of a frame's name", () => {
    expect(place(100, 400, 400, 280)).toEqual({ x: 416, y: 358 });
    expect(place(100, 400, 400, 280, "frame")).toEqual({ x: 258, y: 340 });
  });

  it("stays at the bottom of the view when neither side has room", () => {
    expect(place(100, -200, 400, 1200, "frame")).toEqual({ x: 258, y: 668 });
  });

  it("uses the part in view and never leaves the area", () => {
    expect(place(-300, 100, 500, 100, "frame")).toEqual({ x: 62, y: 210 });
    expect(place(4, 100, 20, 20)).toEqual({ x: 8, y: 130 });
    expect(place(980, 100, 200, 20, "frame")).toEqual({ x: 908, y: 130 });
  });

  it("moves above chrome that would cover them, and leaves the rest alone", () => {
    const composer = { x: 270, y: 560, width: 460, height: 120 };
    const tall = { x: 100, y: -200, width: 800, height: 1200 };
    expect(placeDesignSelectionTools(tall, "frame", tools, area, [composer])).toEqual({ x: 458, y: 518 });
    expect(placeDesignSelectionTools({ ...tall, width: 160 }, "frame", tools, area, [composer])).toEqual({ x: 138, y: 668 });
    expect(placeDesignSelectionTools({ x: 300, y: 600, width: 200, height: 40 }, "layer", tools, area, [composer])).toBeNull();
    expect(placeDesignSelectionTools(tall, "frame", tools, area, [{ ...composer, width: 0 }])).toEqual({ x: 458, y: 668 });
  });

  it("has no place for a selection out of view", () => {
    expect(place(1200, 100, 100, 100)).toBeNull();
    expect(place(100, -300, 100, 100)).toBeNull();
    expect(place(100, 900, 100, 100)).toBeNull();
  });
});

describe("designBoundsOf", () => {
  it("wraps every selected rect", () => {
    expect(designBoundsOf([])).toBeNull();
    expect(designBoundsOf([{ x: 10, y: 20, width: 30, height: 40 }, { x: -5, y: 50, width: 10, height: 60 }]))
      .toEqual({ x: -5, y: 20, width: 45, height: 90 });
  });
});

describe("designSelectionPanelShortcut", () => {
  const key = (name: string, extra: object = {}) =>
    designSelectionPanelShortcut({ key: name, code: `Key${name.toUpperCase()}`, metaKey: false, ctrlKey: false,
      altKey: false, shiftKey: false, isComposing: false, target: null, ...extra } as KeyboardEvent);

  it("answers L, S and ⇧S only without another modifier", () => {
    expect(key("l")).toBe("layers");
    expect(key("s")).toBe("style");
    expect(key("S", { shiftKey: true })).toBe("style");
    expect(key("L", { shiftKey: true })).toBeNull();
    for (const modifier of ["metaKey", "ctrlKey", "altKey", "isComposing"]) {
      expect(key("s", { [modifier]: true })).toBeNull();
      expect(key("l", { [modifier]: true })).toBeNull();
    }
  });

  it("leaves the letters of a closed select alone", () => {
    const target = { closest: (selector: string) => selector === '[role="combobox"]' ? {} : null };
    expect(key("s", { target })).toBeNull();
    expect(key("l", { target })).toBeNull();
  });
});
