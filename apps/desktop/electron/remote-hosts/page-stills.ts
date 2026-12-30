// The pictures that stand in a page's place while a note is open. The page goes on behind them, so what is sent of it is cut from
// the one the person saw.

/** A picture in the screen's own pixels. */
export interface PageImage { getSize(): { width: number; height: number }; toBitmap(): Buffer }
export interface PageStill<Image> { number: number; image: Image; laid: { width: number; height: number; scale: number } }

/** The one that shows, the one that comes after it, and one that something is still being cut from. */
const KEPT = 3;
export class PageStills<Image extends PageImage> {
  private kept: Array<PageStill<Image>> = [];
  private last = 0;

  /** The number of the next one. None is given twice. */
  next(): number { return this.last += 1; }
  keep(still: PageStill<Image>): void { this.kept = [still, ...this.kept].slice(0, KEPT); }
  at(number: number | undefined): PageStill<Image> | undefined { return this.kept.find(still => still.number === number); }
  keepLast(): void { this.kept.length = Math.min(this.kept.length, 1); }
  clear(): void { this.kept = []; }
}

export function alike(before: PageImage, now: PageImage): boolean {
  const { width, height } = before.getSize(), size = now.getSize();
  return size.width === width && size.height === height && before.toBitmap().equals(now.toBitmap());
}
