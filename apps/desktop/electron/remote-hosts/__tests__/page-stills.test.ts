import { expect, it } from "vitest";
import { PageStills, differences } from "../page-stills";

const image = (width: number, height: number, change: (bits: Buffer) => void = () => {}) => { const bits = Buffer.alloc(width * height * 4, 7); change(bits); return { getSize: () => ({ width, height }), toBitmap: () => bits }; };
const dot = (width: number, x: number, y: number) => (bits: Buffer) => { bits[(y * width + x) * 4] = 90; };

it("finds every place in which two pictures differ, also at the edges", () => {
  expect(differences(image(100, 70), image(100, 70))).toEqual([]);
  expect(differences(image(100, 70), image(100, 70, bits => { dot(100, 0, 0)(bits); dot(100, 40, 31)(bits); dot(100, 99, 69)(bits); }))).toEqual([{ x: 0, y: 0, width: 64, height: 32 }, { x: 96, y: 64, width: 4, height: 6 }]);
  // One that goes on over several rows is one.
  expect(differences(image(100, 100), image(100, 100, bits => { for (let y = 0; y < 100; y += 32) dot(100, 50, y)(bits); }))).toEqual([{ x: 32, y: 0, width: 32, height: 100 }]);
  // Of another size nothing can be compared.
  expect(differences(image(100, 70), image(100, 71))).toEqual([{ x: 0, y: 0, width: 100, height: 70 }]);
});

it("takes for the same what nobody can tell apart", () => {
  const noise = (by: number) => (bits: Buffer) => { for (let at = 0; at < bits.length; at += 3) bits[at] = 7 + by; };
  expect(differences(image(100, 70), image(100, 70, noise(3)))).toEqual([]);
  expect(differences(image(100, 70), image(100, 70, noise(-3)))).toEqual([]);
  expect(differences(image(100, 70), image(100, 70, bits => { noise(2)(bits); bits[(40 * 100 + 40) * 4] = 11; }))).toEqual([{ x: 32, y: 32, width: 32, height: 32 }]);
});

it("names one place around them all when there are very many", () => {
  const many = (bits: Buffer) => { for (let y = 64; y < 640; y += 64) for (let x = 64; x < 640; x += 64) dot(1_000, x, y)(bits); };
  expect(differences(image(1_000, 700), image(1_000, 700, many))).toEqual([{ x: 64, y: 64, width: 544, height: 544 }]);
});

it("keeps the last three pictures and gives no number twice", () => {
  const stills = new PageStills(), laid = { width: 1, height: 1, scale: 1 }, numbers = Array.from({ length: 4 }, () => stills.keep(image(1, 1), laid).number);
  expect([numbers, stills.at(1), stills.at(2)?.number, stills.at(undefined)]).toEqual([[1, 2, 3, 4], undefined, 2, undefined]);
  stills.clear();
  expect([stills.at(4), stills.keep(image(1, 1), laid).number]).toEqual([undefined, 5]);
});
