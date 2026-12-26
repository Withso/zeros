import { inflateSync } from "node:zlib";

/** The PNG specification's filter predictor, written out once for both directions. */
export function predict(filter: number, left: number, up: number, corner: number) {
  if (filter < 4) return [0, left, up, Math.floor((left + up) / 2)][filter]!;
  const guess = left + up - corner;
  return [left, up, corner].reduce((best, value) => Math.abs(guess - value) < Math.abs(guess - best) ? value : best);
}

export function decodePng(bytes: Uint8Array) {
  const png = Buffer.from(bytes), width = png.readUInt32BE(16), height = png.readUInt32BE(20), channels = png[25] === 6 ? 4 : 3, row = width * channels;
  const data: Buffer[] = [];
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12)
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  const raw = inflateSync(Buffer.concat(data)), pixels = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++) for (let i = 0; i < row; i++) {
    const left = i >= channels ? pixels[y * row + i - channels]! : 0, up = y ? pixels[(y - 1) * row + i]! : 0;
    pixels[y * row + i] = raw[y * (row + 1) + 1 + i]! + predict(raw[y * (row + 1)]!, left, up, y && i >= channels ? pixels[(y - 1) * row + i - channels]! : 0);
  }
  return { width, height, channels, pixels };
}
