import { describe, expect, it } from "vitest";

import {
  designAreaBesideCard, designBoundsOf, designCardSpotAt, designRoomForCards, designRoomForLayers, DesignStyleCardStand, keepDesignSelectionTools,
  moveDesignSelectionTools, placeDesignBesideCard, placeDesignLayersCard, placeDesignStyleCard, placeMovedDesignCard, placeDesignSelectionTools,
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

  it("goes beside a card that stands next to the selection", () => {
    const layers = { x: 48, y: 120, width: 240, height: 440 }, style = { ...layers, x: 700 };
    const beside = (x: number, target: "frame" | "layer", chrome = [layers], within = area) =>
      placeDesignSelectionTools({ x, y: 431, width: 26, height: 12 }, target, tools, within, chrome);
    expect(beside(332, "layer")).toEqual({ x: 294, y: 459 });
    expect(beside(668, "frame", [layers, style])).toEqual({ x: 610, y: 453 });
    expect(beside(668, "frame", [style], { ...area, left: 640 })).toBeNull();
    // Not beside it: above, as before.
    expect(beside(270, "layer")).toBeNull();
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
    expect(key("S", { shiftKey: true })).toBe("properties");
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

describe("a card that a person moved", () => {
  const card = { width: 240, height: 300 }, wide = { ...area, right: area.right + 400 };
  const from = { ...card, height: 100 };

  it("stays where it was put, and at the side of the canvas it was nearer to", () => {
    for (const x of [area.left + 100, area.right - card.width - 100]) {
      const at = { x, y: area.top + 50 }, spot = designCardSpotAt(at, card, area);
      expect(placeMovedDesignCard(spot, card, area)).toEqual(at);
      expect(placeMovedDesignCard(spot, card, wide).x).toBe(spot.side === "left" ? x : x + 400);
    }
  });

  it("is never outside of the canvas, and comes back when that has room again", () => {
    expect(placeMovedDesignCard(designCardSpotAt({ x: -500, y: -500 }, card, area), card, area)).toEqual({ x: area.left, y: area.top });
    const low = designCardSpotAt({ x: 5_000, y: 5_000 }, from, area);
    expect(placeMovedDesignCard(low, from, area)).toEqual({ x: area.right - 240, y: area.bottom - 100 });
    expect(placeMovedDesignCard(low, card, area)).toEqual({ x: area.right - 240, y: area.bottom - 300 });
    expect(placeMovedDesignCard(low, from, area)).toEqual({ x: area.right - 240, y: area.bottom - 100 });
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

describe("designRoomForCards", () => {
  const room = (frame: { x: number; width: number }, cards: { left: number; right: number }) =>
    designRoomForCards({ y: 0, height: 100, ...frame }, { y: 0, height: 100, ...frame }, cards, area);

  it("moves nothing when the frame and its cards are in view", () => {
    expect(room({ x: 300, width: 300 }, { left: 240, right: 240 })).toBe(0);
    expect(room({ x: 20, width: 300 }, { left: 0, right: 240 })).toBe(0);
  });

  it("moves the frame until both sides have room", () => {
    expect(room({ x: 600, width: 300 }, { left: 0, right: 240 })).toBe(-160);
    expect(room({ x: 20, width: 300 }, { left: 240, right: 240 })).toBe(240);
  });

  it("leaves a wide frame where it is for the style card alone", () => {
    expect(room({ x: 100, width: 800 }, { left: 0, right: 240 })).toBe(0);
    expect(room({ x: 100, width: 800 }, { left: 240, right: 240 })).toBe(160);
  });
});

describe("placeDesignStyleCard", () => {
  const card = { width: 240, height: 300 };
  const frame = { x: 300, y: 100, width: 300, height: 500 };
  it("stands right of the frame, level with the selection", () => {
    expect(placeDesignStyleCard(frame, { x: 320, y: 220, width: 100, height: 40 }, card, area)).toEqual({ x: 612, y: 220 });
    expect(placeDesignStyleCard(frame, { x: 320, y: 560, width: 100, height: 40 }, card, area)).toEqual({ x: 612, y: 400 });
  });

  it("goes left of a narrow frame it would else cover", () => {
    const narrow = { ...frame, x: 660 };
    expect(placeDesignStyleCard(narrow, { ...narrow, y: 120, height: 40 }, card, area)).toEqual({ x: 408, y: 120 });
  });

  it("stands over the end of a wide frame while that hides no more than its edge", () => {
    const wide = { x: 100, y: 0, width: 1400, height: 900 };
    expect(placeDesignStyleCard(wide, { x: 140, y: 200, width: 300, height: 80 }, card, area)).toEqual({ x: 752, y: 200 });
  });

  it("leaves the selection and Layers free", () => {
    const wide = { x: 100, y: 0, width: 1400, height: 900 };
    // The layer is where the card would be: beside it, else under it.
    expect(placeDesignStyleCard(wide, { x: 700, y: 200, width: 200, height: 80 }, card, area)).toEqual({ x: 448, y: 200 });
    expect(placeDesignStyleCard(wide, { x: 120, y: 100, width: 1300, height: 80 }, card, area)).toEqual({ x: 752, y: 192 });
    const layers = { x: 160, y: 100, width: 240, height: 440 };
    const place = placeDesignStyleCard({ ...frame, x: 412, width: 400 }, { x: 420, y: 120, width: 100, height: 40 }, card, area, layers);
    expect(place).toEqual({ x: 752, y: 120 });
  });
});

describe("the tools while the canvas is only moved", () => {
  const selection = { x: 100, y: 100, width: 400, height: 200 }, at = { x: 416, y: 316 };
  const move = (x: number, y: number, target: "frame" | "layer" = "layer", from = at) =>
    moveDesignSelectionTools(from, selection, { ...selection, x: selection.x + x, y: selection.y + y }, target, tools, area);

  it("go along with the selection", () => {
    expect(move(120, 80)).toEqual({ x: 536, y: 396 });
    expect(move(-60, -90)).toEqual({ x: 356, y: 226 });
  });

  it("stop at the edge, and leave the view with the selection", () => {
    expect(move(700, 0)).toEqual({ x: 908, y: 316 });
    expect(move(0, 380)).toEqual({ x: 416, y: 668 });
    expect(move(900, 0)).toBeNull();
    expect(move(0, -300)).toBeNull();
  });

  it("keep the distance they had from their own place", () => {
    expect(move(50, 50, "layer", { x: 380, y: 300 })).toEqual({ x: 430, y: 350 });
  });

  it("stand in the middle of what is in view of a frame", () => {
    expect(move(-300, 0, "frame", { x: 258, y: 310 })).toEqual({ x: 62, y: 310 });
  });

  it("rather stand in a large selection than leap over it, but never hide a small one", () => {
    const tall = { x: 100, y: 200, width: 700, height: 480 }, low = { ...tall, y: 640, height: 40 };
    expect(placeDesignSelectionTools(tall, "frame", tools, area)).toEqual({ x: 408, y: 140 });
    expect(placeDesignSelectionTools(tall, "frame", tools, area, [], [], "under")).toEqual({ x: 408, y: 640 });
    expect(placeDesignSelectionTools({ ...low, width: 160 }, "layer", tools, area, [], [], "under")).toEqual({ x: 176, y: 592 });
    expect(placeDesignSelectionTools({ ...tall, height: 200 }, "frame", tools, area, [], [], "over")).toEqual({ x: 408, y: 140 });
  });
});

describe("the style card while the canvas is only moved", () => {
  const frame = { x: 300, y: 100, width: 300, height: 500 }, layer = { x: 320, y: 220, width: 260, height: 40 }, card = { width: 240, height: 200 };
  const by = (rect: typeof frame, x: number, y: number) => ({ ...rect, x: rect.x + x, y: rect.y + y });
  const stand = (selection = layer) => {
    const at = new DesignStyleCardStand();
    at.place(frame, selection, card, area);
    return { move: (x: number, y: number) => at.move({ x, y }), rest: (x: number, y: number, now = selection) => at.place(by(frame, x, y), by(now, x, y), card, area) };
  };

  it("has no way to go before it has a place", () => {
    expect(new DesignStyleCardStand().move({ x: 5, y: 5 })).toBeNull();
  });

  it("goes along, stops at the edge and comes back", () => {
    const { move } = stand();
    expect(move(40, 30)).toEqual({ x: 652, y: 250 });
    expect(move(400, 0)).toEqual({ x: 752, y: 250 });
    expect(move(-400, -400)).toEqual({ x: 652, y: 8 });
    expect(move(-40, 370)).toEqual({ x: 612, y: 220 });
  });

  it("stays where it came to rest while that hides no more than the edge of a frame", () => {
    const { move, rest } = stand(frame);
    expect(move(250, 0)).toEqual({ x: 752, y: 100 });
    expect(rest(250, 0)).toEqual({ x: 752, y: 100 });
    // One that opens there goes to the other side.
    expect(new DesignStyleCardStand().place(by(frame, 250, 0), by(frame, 250, 0), card, area)).toEqual({ x: 298, y: 100 });
  });

  it("gives way to the selected layer by the shortest way, and is level with it again where there is room", () => {
    const { move, rest } = stand();
    move(300, 0);
    expect(rest(300, 0)).toEqual({ x: 752, y: 272 });
    move(-300, 0);
    expect(rest(0, 0)).toEqual({ x: 612, y: 220 });
  });

  it("is placed anew when more than the canvas moved", () => {
    const { move, rest } = stand();
    move(300, 0);
    rest(300, 0);
    expect(rest(0, 0, { ...layer, y: 160 })).toEqual({ x: 612, y: 160 });
  });

  it("keeps to the right of Layers, also where both wait at one edge", () => {
    const beside = designAreaBesideCard(area, "left", 240), at = new DesignStyleCardStand();
    at.place(frame, layer, card, beside);
    expect(at.move({ x: -2000, y: 0 })).toEqual({ x: 256, y: 220 });
    expect(placeDesignLayersCard(by(frame, 2000, 0), card, designAreaBesideCard(area, "right", 240))).toEqual({ x: 504, y: 100 });
    // Without room for two, the one that stays has all of it.
    expect(designAreaBesideCard({ ...area, right: 250 }, "left", 240)).toEqual({ ...area, left: 10, right: 250 });
  });
});

describe("the card that a row opens", () => {
  const style = { x: 612, y: 120, width: 240, height: 230 }, row = { x: 760, y: 200, width: 80, height: 24 };
  const layer = { x: 320, y: 120, width: 200, height: 40 }, card = { width: 240, height: 200 }, wide = { ...area, right: 1300 };
  const place = (rest: Partial<Parameters<typeof placeDesignBesideCard>[0]> = {}) =>
    placeDesignBesideCard({ row, from: style, selection: layer, side: "right", card, area: wide, ...rest });

  it("stands beside its card, the head level with the row", () => {
    expect(place()).toEqual({ x: 860, y: 192 });
    expect(place({ side: "left" })).toEqual({ x: 364, y: 192 });
  });

  it("moves up only as far as it has to at the lower edge", () => {
    const { bottom } = wide;
    expect(place({ row: { ...row, y: bottom - 60 } })).toEqual({ x: 860, y: bottom - card.height });
  });

  it("takes the other side without room, but not over most of the selection", () => {
    expect(place({ area })).toEqual({ x: 364, y: 192 });
    const large = { x: 300, y: 100, width: 300, height: 220 };
    const at = place({ area, selection: large });
    expect(at.y >= large.y + large.height || at.y + card.height <= large.y || at.x >= large.x + large.width).toBe(true);
  });

  it("goes a little up or down to leave all of the selection free", () => {
    const low = { x: 300, y: 100, width: 300, height: 110 };
    expect(place({ area, selection: low })).toEqual({ x: 364, y: 222 });
    expect(place({ area, selection: { ...low, y: 380 } })).toEqual({ x: 364, y: 168 });
    // Farther away it would lose its row, and here it has no room there.
    const wall = { x: 300, y: -500, width: 300, height: 740 };
    expect(place({ area, selection: wall }).y).toBe(252);
    expect(place({ area, selection: { ...wall, x: 8, width: 592, height: 860 } })).toEqual({ x: 364, y: 192 });
    expect(place({ area: { ...area, bottom: 405 }, selection: low })).toEqual({ x: 364, y: 192 });
  });

  it("covers none of the cards it came from", () => {
    const from = { x: 860, y: 192, width: 240, height: 200 };
    expect(place({ row: { ...from, y: 230, height: 24 }, from, cards: [style], area: { ...wide, right: 1110 } })).toEqual({ x: 860, y: 400 });
    expect(place({ row: { ...from, y: 230, height: 24 }, from, cards: [style], area: { ...wide, right: 1360 } })).toEqual({ x: 1108, y: 222 });
  });

  it("keeps clear of what else stands there", () => {
    expect(place({ others: [{ x: 870, y: 180, width: 240, height: 300 }] })).toEqual({ x: 364, y: 192 });
  });
});
