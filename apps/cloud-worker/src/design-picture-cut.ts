import { promisify } from "node:util";
import { crc32, deflate, inflate } from "node:zlib";

const SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const pack = promisify(deflate), unpack = promisify(inflate);
const SLICE_MS = 8;

export interface PictureCell { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

/** Pictures share the worker with agents and terminals, which it answers between slices of this work. */
export function workSlices(signal: AbortSignal) {
  let started = performance.now();
  return async () => {
    if (performance.now() - started < SLICE_MS) return;
    await new Promise<void>(resolve => { setImmediate(resolve); });
    signal.throwIfAborted();
    started = performance.now();
  };
}

function paeth(left: number, up: number, corner: number) {
  const guess = left + up - corner;
  const a = Math.abs(guess - left), b = Math.abs(guess - up), c = Math.abs(guess - corner);
  return a <= b && a <= c ? left : b <= c ? up : corner;
}

function chunk(type: string, data: Buffer) {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length, 0);
  bytes.write(type, 4, "latin1");
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, data.length + 8)), data.length + 8);
  return bytes;
}

/** The browser's own screenshots only: 8 bits a channel, RGB or RGBA, not interlaced. */
async function read(png: Buffer, pause: () => Promise<void>) {
  if (png.length < 33 || !png.subarray(0, 8).equals(SIGNATURE) || png[24] !== 8 || (png[25] !== 2 && png[25] !== 6) || png[28] !== 0)
    throw new Error("Unexpected screenshot format.");
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20), channels = png[25] === 6 ? 4 : 3;
  const parts: Buffer[] = [];
  for (let at = 8; at + 12 <= png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") parts.push(png.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const row = width * channels, size = (row + 1) * height;
  const raw = await unpack(Buffer.concat(parts), { maxOutputLength: size });
  if (raw.length !== size) throw new Error("Incomplete screenshot.");
  // Rows are restored in place, each behind its filter byte.
  for (let y = 0; y < height; y++) {
    const start = y * (row + 1) + 1, above = start - row - 1, filter = raw[start - 1]!;
    if (filter > 4) throw new Error("Unexpected screenshot format.");
    if (filter) for (let i = 0; i < row; i++) {
      const left = i >= channels ? raw[start + i - channels]! : 0, up = y ? raw[above + i]! : 0;
      raw[start + i]! += filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1
        : paeth(left, up, y && i >= channels ? raw[above + i - channels]! : 0);
    }
    await pause();
  }
  return { raw, width, height, channels, row };
}

/** Cuts one screenshot of many frames into a PNG for each cell. */
export async function cutPictures(png: Buffer, cells: readonly PictureCell[], signal: AbortSignal): Promise<Buffer[]> {
  const pause = workSlices(signal);
  const sheet = await read(png, pause);
  const pictures: Buffer[] = [];
  for (const { x, y, width, height } of cells) {
    if (x < 0 || y < 0 || x + width > sheet.width || y + height > sheet.height) throw new Error("Picture outside its screenshot.");
    const row = width * sheet.channels, plain = Buffer.alloc((row + 1) * height);
    for (let line = 0; line < height; line++) {
      const from = (y + line) * (sheet.row + 1) + 1 + x * sheet.channels;
      sheet.raw.copy(plain, line * (row + 1) + 1, from, from + row);
    }
    let data = await pack(plain);
    // Flat interface pixels pack best unfiltered. A photo doesn't pack that way, so it also gets a filter.
    if (data.length * 4 > plain.length) {
      const filtered = Buffer.alloc(plain.length);
      for (let line = 0; line < height; line++) {
        const start = line * (row + 1) + 1, above = start - row - 1;
        filtered[start - 1] = 4;
        for (let i = 0; i < row; i++) {
          const left = i >= sheet.channels ? plain[start + i - sheet.channels]! : 0, up = line ? plain[above + i]! : 0;
          filtered[start + i] = plain[start + i]! - paeth(left, up, line && i >= sheet.channels ? plain[above + i - sheet.channels]! : 0);
        }
        await pause();
      }
      const smaller = await pack(filtered);
      if (smaller.length < data.length) data = smaller;
    }
    const header = Buffer.from(png.subarray(16, 29));
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    pictures.push(Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", data), chunk("IEND", Buffer.alloc(0))]));
    await pause();
  }
  return pictures;
}
