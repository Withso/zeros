import { deflateSync } from "node:zlib";
import { expect, it } from "vitest";
import { cutPictures } from "../design-picture-cut";
import { decodePng, predict } from "./png-fixture";

const signal = new AbortController().signal;

function encode(pixels: Buffer, width: number, height: number, channels: 3 | 4, filterOf: (row: number) => number) {
  const row = width * channels, raw = Buffer.alloc((row + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (row + 1)] = filterOf(y);
    for (let i = 0; i < row; i++) {
      const left = i >= channels ? pixels[y * row + i - channels]! : 0, up = y ? pixels[(y - 1) * row + i]! : 0;
      raw[y * (row + 1) + 1 + i] = pixels[y * row + i]! - predict(filterOf(y), left, up, y && i >= channels ? pixels[(y - 1) * row + i - channels]! : 0);
    }
  }
  const data = deflateSync(raw), half = data.length >> 1;
  const chunk = (type: string, bytes: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(bytes.length);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, bytes, Buffer.alloc(4)]);
  };
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, channels === 4 ? 6 : 2, 0, 0, 0]);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  // A browser may split its pixels over several chunks.
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", data.subarray(0, half)), chunk("IDAT", data.subarray(half)), chunk("IEND", Buffer.alloc(0))]);
}

it.each([3, 4] as const)("cuts exact pixels out of a screenshot of %i channels, whatever filters its rows use", async channels => {
  const width = 90, height = 40, row = width * channels;
  // The left half is flat like an interface, the right half changes from pixel to pixel like a photo.
  const pixels = Buffer.from(Array.from({ length: row * height }, (_, at) => {
    const x = Math.floor(at % row / channels), y = Math.floor(at / row);
    return x < 45 ? 40 * (at % channels) : (x * 7 + y * 5 + at * at % 13 + 60 * (at % channels)) % 256;
  }));
  const cells = [{ x: 0, y: 0, width: 45, height: 25 }, { x: 45, y: 3, width: 45, height: 37 }, { x: 40, y: 39, width: 9, height: 1 }];
  const cut = await cutPictures(encode(pixels, width, height, channels, y => y % 5), cells, signal);
  cut.forEach((png, index) => {
    const cell = cells[index]!, picture = decodePng(png);
    expect(picture).toMatchObject({ width: cell.width, height: cell.height, channels });
    const expected = Buffer.concat(Array.from({ length: cell.height }, (_, y) =>
      pixels.subarray((cell.y + y) * row + cell.x * channels, (cell.y + y) * row + (cell.x + cell.width) * channels)));
    expect(picture.pixels.equals(expected)).toBe(true);
  });
});

it("refuses other images, cells outside and a cancelled group", async () => {
  const png = encode(Buffer.alloc(16 * 16 * 4), 16, 16, 4, () => 0), cell = { x: 0, y: 0, width: 8, height: 8 };
  await expect(cutPictures(Buffer.from("GIF89a"), [cell], signal)).rejects.toThrow(/format/);
  await expect(cutPictures(png, [{ ...cell, x: 9 }], signal)).rejects.toThrow(/outside/);
  const large = encode(Buffer.alloc(1200 * 1200 * 4, 7), 1200, 1200, 4, () => 4), stop = new AbortController();
  const cutting = cutPictures(large, [{ x: 0, y: 0, width: 1200, height: 1200 }], stop.signal);
  stop.abort(new Error("stopped"));
  await expect(cutting).rejects.toThrow("stopped");
});
