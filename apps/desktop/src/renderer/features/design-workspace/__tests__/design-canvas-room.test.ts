import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DesignViewport } from "../design-canvas-math";
import { DesignCanvasRoom, isDesignCanvasGliding } from "../design-canvas-room";

const world = {} as Element;
let now = 0, frames: Array<(time: number) => void> = [], input = new EventTarget();
let camera: DesignViewport, painted: Array<{ panX: number; last: boolean; gliding: boolean }>;

const room = () => new DesignCanvasRoom({
  world: () => world,
  camera: () => camera,
  paint: (next, last) => {
    camera = next;
    painted.push({ panX: next.panX, last, gliding: isDesignCanvasGliding(world) });
  },
});
const run = (milliseconds: number) => {
  now += milliseconds;
  const due = frames;
  frames = [];
  for (const frame of due) frame(now);
};

describe("DesignCanvasRoom", () => {
  beforeEach(() => {
    now = 0;
    frames = [];
    painted = [];
    camera = { zoom: 0.5, panX: 10, panY: 20 };
    input = new EventTarget();
    vi.stubGlobal("window", input);
    vi.stubGlobal("performance", { now: () => now });
    vi.stubGlobal("requestAnimationFrame", (frame: (time: number) => void) => frames.push(frame));
    vi.stubGlobal("cancelAnimationFrame", () => { frames = []; });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("glides sideways at the same zoom and rests exactly there", () => {
    room().make("layers", 100, false);
    for (const step of [50, 50, 50, 50]) run(step);
    expect(painted.map(({ panX }) => panX)).toEqual([...painted.map(({ panX }) => panX)].sort((a, b) => a - b));
    expect(painted.filter(({ last }) => last)).toEqual([{ panX: 110, last: true, gliding: true }]);
    expect(camera).toEqual({ zoom: 0.5, panX: 110, panY: 20 });
    expect(isDesignCanvasGliding(world)).toBe(false);
    expect(frames).toEqual([]);
  });

  it("moves at once for a key", () => {
    room().make("layers", 100, true);
    expect(painted).toEqual([{ panX: 110, last: true, gliding: true }]);
  });

  it("gives the room back, unless a person moved the canvas since", () => {
    const lent = room();
    lent.make("layers", 100, true);
    lent.giveBack("layers", true);
    expect(camera.panX).toBe(10);
    lent.make("layers", 100, true);
    camera = { ...camera, panX: 300 };
    lent.giveBack("layers", true);
    expect(camera.panX).toBe(300);
    lent.giveBack("layers", true);
    expect(camera.panX).toBe(300);
  });

  it("stops where it is at any input, and when something else moves the camera", () => {
    const lent = room();
    lent.make("layers", 100, false);
    run(50);
    const at = camera.panX;
    input.dispatchEvent(new Event("wheel"));
    run(50);
    expect(camera.panX).toBe(at);
    expect(isDesignCanvasGliding(world)).toBe(false);
    lent.make("layers", 100, false);
    run(50);
    camera = { ...camera, panX: 500 };
    run(50);
    expect(camera.panX).toBe(500);
    expect(isDesignCanvasGliding(world)).toBe(false);
  });

  it("gives back what each card lent, in any order", () => {
    const lent = room();
    lent.make("layers", 100, true);
    lent.make("style", -40, true);
    expect(camera.panX).toBe(70);
    lent.giveBack("layers", true);
    expect(camera.panX).toBe(-30);
    lent.giveBack("style", true);
    expect(camera.panX).toBe(10);
  });

  it("owes nothing for a card from before a person moved the canvas", () => {
    const lent = room();
    lent.make("layers", 100, true);
    camera = { ...camera, panX: 300 };
    lent.make("style", -40, true);
    lent.giveBack("layers", true);
    expect(camera.panX).toBe(260);
    lent.giveBack("style", true);
    expect(camera.panX).toBe(300);
  });
});
