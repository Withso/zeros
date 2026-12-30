import { expect, it } from "vitest";
import { PageStills, alike } from "../page-stills";

const image = (width: number, height: number, bits = Buffer.alloc(width * height * 4, 7)) => ({ getSize: () => ({ width, height }), toBitmap: () => bits });

it("takes two pictures for the same when nothing on them differs", () => {
  const other = Buffer.alloc(100 * 70 * 4, 7);
  other[other.length - 1] = 8;
  expect([alike(image(100, 70), image(100, 70)), alike(image(100, 70), image(100, 70, other)), alike(image(100, 70), image(70, 100))]).toEqual([true, false, false]);
});

it("keeps the last three pictures and gives no number twice", () => {
  const stills = new PageStills(), laid = { width: 1, height: 1, scale: 1 }, keep = () => { const number = stills.next(); stills.keep({ number, image: image(1, 1), laid }); return number; };
  expect([[keep(), keep(), keep(), keep()], stills.at(1), stills.at(2)?.number, stills.at(undefined)]).toEqual([[1, 2, 3, 4], undefined, 2, undefined]);
  // What was never taken isn't there.
  stills.next();
  stills.keepLast();
  expect([stills.at(3), stills.at(4)?.number, stills.at(5), keep(), stills.at(4)?.number]).toEqual([undefined, 4, undefined, 6, 4]);
  stills.clear();
  stills.keepLast();
  expect([stills.at(6), keep()]).toEqual([undefined, 7]);
});
