import { describe, expect, it } from "vitest";

import { designFramesCopyGeometry } from "../design-frames-copy";

const frame = (x: number, y: number, width = 100, height = 100, z = 0) => ({ x, y, width, height, z });
const places = (page: ReturnType<typeof frame>[], sources: ReturnType<typeof frame>[]) => designFramesCopyGeometry(page, sources).map(({ x, y }) => [x, y]);

describe("where copies of several frames go", () => {
  it("to the right of all of them, in the same places to each other", () => {
    const sources = [frame(0, 0), frame(220, 40), frame(0, 200, 160)];
    expect(places(sources, sources)).toEqual([[440, 0], [660, 40], [440, 200]]);
  });

  it("further to the right together, where another frame stands in the way of one", () => {
    const sources = [frame(0, 0), frame(0, 200)];
    expect(places([...sources, frame(150, 220)], sources)).toEqual([[370, 0], [370, 200]]);
    expect(places([...sources, frame(150, 220), frame(400, 0, 50)], sources)).toEqual([[570, 0], [570, 200]]);
    expect(places([...sources, frame(150, 900)], sources)).toEqual([[220, 0], [220, 200]]);
  });

  it("above the page, in the same order front to back", () => {
    const sources = [frame(0, 0, 100, 100, 5), frame(50, 0, 100, 100, 2)];
    expect(designFramesCopyGeometry([...sources, frame(900, 900)], sources).map(({ z }) => z)).toEqual([4, 3]);
  });

  it("covers nothing, on 500 random pages", () => {
    let seed = 7;
    const random = (limit: number) => { seed = seed * 16_807 % 2_147_483_647; return seed % limit; };
    for (let round = 0; round < 500; round++) {
      const page = Array.from({ length: 2 + random(12) }, () => frame(random(2_000) - 1_000, random(1_200) - 600, 40 + random(400), 40 + random(400)));
      const sources = page.slice(0, 2 + random(page.length - 1)), copies = designFramesCopyGeometry(page, sources);
      const ways = new Set(copies.map(({ x }, index) => x - sources[index]!.x));
      expect(ways.size).toBe(1);
      for (const { x, y, w, h } of copies) for (const other of page)
        expect(x < other.x + other.width && other.x < x + w && y < other.y + other.height && other.y < y + h).toBe(false);
    }
  });
});
