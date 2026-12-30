// The pictures that stand in a page's place while a note is open. The page goes on behind them, so what a person does on one is
// measured against it, and what is sent of it is cut from it.
import type { CaptureRect } from "../iframe-picker-policy";

/** A picture in the screen's own pixels. */
export interface PageImage { getSize(): { width: number; height: number }; toBitmap(): Buffer }
export interface PageStill<Image> { number: number; image: Image; laid: { width: number; height: number; scale: number } }

/** The one that shows, the one that comes after it, and one that something is still being cut from. */
const KEPT = 3;
/** In pixels, and as many places as are told one by one. */
const TILE = 32, PLACES = 64;
/** Of 255. A graphics card may draw the same page a little differently, and nobody can tell less than this apart. */
const SEEN = 4;

export class PageStills<Image extends PageImage> {
  private kept: Array<PageStill<Image>> = [];
  private last = 0;

  keep(image: Image, laid: PageStill<Image>["laid"]): PageStill<Image> {
    const still = { number: this.last += 1, image, laid };
    this.kept = [still, ...this.kept].slice(0, KEPT);
    return still;
  }
  at(number: number | undefined): PageStill<Image> | undefined { return this.kept.find(still => still.number === number); }
  clear(): void { this.kept = []; }
}

/** Where two pictures differ, in their own pixels. */
export function differences(before: PageImage, now: PageImage): CaptureRect[] {
  const { width, height } = before.getSize(), size = now.getSize(), whole = [{ x: 0, y: 0, width, height }];
  if (size.width !== width || size.height !== height) return whole;
  const a = before.toBitmap(), b = now.toBitmap();
  if (a.equals(b)) return [];
  if (a.length !== width * height * 4 || b.length !== a.length) return whole;
  const alike = (from: number, to: number) => {
    if (a.compare(b, from, to, from, to) === 0) return true;
    for (let at = from; at < to; at += 1) if (Math.abs(a[at]! - b[at]!) >= SEEN) return false;
    return true;
  };
  const found: CaptureRect[] = [];
  /** The same place goes on in the next row. */
  const add = (run: CaptureRect) => {
    const above = found.find(({ x, y, width, height }) => x === run.x && width === run.width && y + height === run.y);
    if (above) above.height += run.height; else found.push(run);
  };
  for (let y = 0; y < height; y += TILE) {
    const bottom = Math.min(y + TILE, height), row = width * 4;
    if (a.compare(b, y * row, bottom * row, y * row, bottom * row) === 0) continue;
    let start = -1;
    const end = (x: number) => { if (start >= 0) add({ x: start, y, width: x - start, height: bottom - y }); start = -1; };
    for (let x = 0; x < width; x += TILE) {
      const right = Math.min(x + TILE, width);
      let same = true;
      for (let line = y; line < bottom && same; line += 1) same = alike(line * row + x * 4, line * row + right * 4);
      if (same) end(x); else if (start < 0) start = x;
    }
    end(width);
  }
  if (found.length <= PLACES) return found;
  const left = Math.min(...found.map(({ x }) => x)), top = found[0]!.y;
  return [{ x: left, y: top, width: Math.max(...found.map(({ x, width }) => x + width)) - left, height: Math.max(...found.map(({ y, height }) => y + height)) - top }];
}
