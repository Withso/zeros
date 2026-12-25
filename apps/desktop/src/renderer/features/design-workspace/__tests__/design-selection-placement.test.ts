import { describe, expect, it } from "vitest";

import {
  designBoundsOf, designRoomForLayers, keepDesignSelectionTools, placeDesignLayersCard, placeDesignSelectionTools,
} from "../design-selection-placement";
import { designSelectionPanelShortcut } from "../design-selection-tools";

const area = { left: 8, top: 8, right: 992, bottom: 700 };
const tools = { width: 84, height: 32 };
const place = (x: number, y: number, width: number, height: number, target: "frame" | "layer" = "layer") =>
  placeDesignSelectionTools({ x, y, width, height }, target, tools, area);

describe("placeDesignSelectionTools", () => {
  it("centers the tools under a frame and ends them with a layer", () => {
    expect(place(100, 100, 400, 200, "frame")).toEqual({ x: 258, y: 310 });
    expect(place(100, 100, 400, 200)).toEqual({ x: 416, y: 316 });
  });

  it("goes above without room below, clear of a frame's name", () => {
    expect(place(100, 400, 400, 280)).toEqual({ x: 416, y: 352 });
    expect(place(100, 400, 400, 280, "frame")).toEqual({ x: 258, y: 340 });
  });

  it("stays at the bottom of the view when neither side has room", () => {
    expect(place(100, -200, 400, 1200, "frame")).toEqual({ x: 258, y: 668 });
  });

  it("uses the part in view and never leaves the area", () => {
    expect(place(-300, 100, 500, 100, "frame")).toEqual({ x: 62, y: 210 });
    expect(place(4, 100, 20, 20)).toEqual({ x: 8, y: 136 });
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

  it("leaves the names and handles around a selection free", () => {
    const name = { x: 100, y: 312, width: 400, height: 28 };
    const beside = (selection: Parameters<typeof placeDesignSelectionTools>[0], marks: Parameters<typeof placeDesignSelectionTools>[5]) =>
      placeDesignSelectionTools(selection, "frame", tools, area, [], marks);
    const frame = { x: 100, y: 100, width: 400, height: 200 };
    expect(beside(frame, [name])).toEqual({ x: 258, y: 40 });
    // Frames all around: they stand in the selection, over its lower edge.
    const above = { x: 100, y: 0, width: 400, height: 80 };
    expect(beside(frame, [name, above])).toEqual({ x: 258, y: 260 });
    const padding = { x: 290, y: 270, width: 20, height: 12 };
    expect(beside(frame, [name, above, padding])).toEqual({ x: 258, y: 232 });
    // Too small for them: under it, as without marks.
    expect(beside({ ...frame, height: 30 }, [{ ...name, y: 142 }, above])).toEqual({ x: 258, y: 140 });
  });

  it("keeps the edges of a tall selection free where it ends in view", () => {
    expect(place(100, -200, 400, 890, "frame")).toEqual({ x: 258, y: 650 });
    expect(place(100, -200, 400, 890)).toEqual({ x: 408, y: 650 });
    expect(place(100, -200, 1400, 890)).toEqual({ x: 908, y: 650 });
  });

  it("stays under the pointer when the room around it changes", () => {
    const at = { x: 458, y: 518 };
    expect(keepDesignSelectionTools(at, tools, area, [])).toEqual(at);
    expect(keepDesignSelectionTools(at, tools, { ...area, right: 520 }, [])).toEqual({ x: 436, y: 518 });
    expect(keepDesignSelectionTools(at, tools, { ...area, bottom: 540 }, [])).toBeNull();
    expect(keepDesignSelectionTools(at, tools, area, [{ x: 270, y: 530, width: 460, height: 120 }])).toBeNull();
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
      altKey: false, shiftKey: false, isComposing: false, ...extra } as KeyboardEvent);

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
});

describe("placeDesignLayersCard", () => {
  const card = { width: 240, height: 300 };
  it("stands left of its frame, level with the frame's top", () => {
    expect(placeDesignLayersCard({ x: 400, y: 120, width: 300, height: 500 }, card, area)).toEqual({ x: 148, y: 120 });
  });

  it("stays in the area when the frame leaves it", () => {
    expect(placeDesignLayersCard({ x: 100, y: -900, width: 300, height: 2000 }, card, area)).toEqual({ x: 8, y: 8 });
    expect(placeDesignLayersCard({ x: 1400, y: 690, width: 300, height: 500 }, card, area)).toEqual({ x: 752, y: 400 });
  });
});

describe("designRoomForLayers", () => {
  const room = (frame: { x: number; width: number }, selection = frame) =>
    designRoomForLayers({ y: 0, height: 100, ...frame }, { y: 0, height: 100, ...selection }, 240, area);

  it("moves nothing when the card has room", () => {
    expect(room({ x: 260, width: 300 })).toBe(0);
    expect(room({ x: 600, width: 900 })).toBe(0);
  });

  it("moves the frame clear of the card", () => {
    expect(room({ x: 100, width: 300 })).toBe(160);
    expect(room({ x: 100, width: 800 }, { x: 400, width: 200 })).toBe(160);
  });

  it("moves a frame that is wider than the room when less leaves the view than the card covers", () => {
    expect(room({ x: 60, width: 780 })).toBe(200);
    expect(room({ x: 8, width: 984 })).toBe(0);
  });

  it("never takes the selected layer out of view", () => {
    expect(room({ x: 60, width: 900 }, { x: 700, width: 250 })).toBe(0);
    expect(room({ x: -500, width: 1800 }, { x: 100, width: 200 })).toBe(160);
    expect(room({ x: -500, width: 1800 }, { x: 400, width: 200 })).toBe(0);
    expect(room({ x: -500, width: 1800 })).toBe(0);
  });
});
