import {
  DESIGN_CAPTURE_SHEET_SCHEME,
  DESIGN_STATIC_RENDER_CSS,
  DESIGN_STILL_TIMELINES_SOURCE,
  designCaptureRasterSize,
  type DesignBatchCaptureRequest,
} from "@zeros/protocol/design-capture";
import { withSharedDesignParses } from "./shared-parse";
import { insertDesignHeadMarkup, sanitizeDesignFrameMarkup } from "./source";

/** One capture document lays out this many frames at most; more frames per
 * paint stop helping once a sheet's own layout dominates. */
export const DESIGN_CAPTURE_SHEET_ITEMS = 50;
/** Frames a page did not draw are drawn again, this many together and at most
 * this many times. */
export const DESIGN_CAPTURE_REDRAW_ITEMS = 4;
export const DESIGN_CAPTURE_REDRAWS = 2;
/** A sheet's longest side in device pixels: one bounded compositor surface. */
export const DESIGN_CAPTURE_SHEET_SIDE = 2048;

type BatchItem = DesignBatchCaptureRequest["items"][number];

export interface DesignCaptureSheetCell {
  readonly id: string;
  /** Device-pixel rectangle of this frame's picture within the sheet. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Whole-pixel layout viewport the frame document lays out at. */
  readonly viewport: { readonly width: number; readonly height: number };
}

export interface DesignCaptureSheet {
  /** Device-pixel size of the sheet. */
  readonly width: number;
  readonly height: number;
  readonly cells: readonly DesignCaptureSheetCell[];
}

/** Shelf-packs pictures into bounded sheets in request order, each at the
 * exact raster size a single capture of that frame would produce. */
export function layoutDesignCaptureSheets(
  items: readonly BatchItem[],
  side = DESIGN_CAPTURE_SHEET_SIDE,
  perSheet = DESIGN_CAPTURE_SHEET_ITEMS,
): DesignCaptureSheet[] {
  const sheets: DesignCaptureSheet[] = [];
  let cells: DesignCaptureSheetCell[] = [], x = 0, y = 0, row = 0, width = 0;
  const close = () => {
    if (cells.length) sheets.push({ width, height: y + row, cells });
    cells = []; x = 0; y = 0; row = 0; width = 0;
  };
  for (const item of items) {
    const raster = designCaptureRasterSize(item.viewport, item.maxDimension);
    const cellWidth = Math.min(raster.width, side), cellHeight = Math.min(raster.height, side);
    if (x > 0 && x + cellWidth > side) { x = 0; y += row; row = 0; }
    if (cells.length >= perSheet || (cells.length && y + cellHeight > side)) close();
    cells.push({ id: item.id, x, y, width: raster.width, height: raster.height,
      viewport: { width: Math.ceil(item.viewport.width), height: Math.ceil(item.viewport.height) } });
    x += cellWidth; row = Math.max(row, cellHeight); width = Math.max(width, x);
  }
  close();
  return sheets;
}

/** The capture-only head of a frame document: no authored script can run,
 * only this batch's stylesheets and data: images/fonts can load, and
 * timelines hold their opening state. */
const frameCsp = (sheets: string) =>
  `default-src 'none'; script-src 'none'; style-src 'unsafe-inline' ${sheets}; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';`;
/** What a captured or recorded frame document may load: inline styles, the
 * host's own sheets, and data: images and fonts. Nothing runs. */
export const DESIGN_CAPTURE_FRAME_CSP = frameCsp(`${DESIGN_CAPTURE_SHEET_SCHEME}:`);

export function designCaptureFramePolicy(colorScheme: "light" | "dark", csp = DESIGN_CAPTURE_FRAME_CSP): string {
  return `<meta http-equiv="Content-Security-Policy" content="${csp}"><style>${DESIGN_STATIC_RENDER_CSS}html{color-scheme:${colorScheme}}</style>`;
}

const SHEET_URL = new RegExp(`${DESIGN_CAPTURE_SHEET_SCHEME}://css/(?=[a-f0-9]{64})`, "g");
const attribute = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

type SheetArguments = [sheet: DesignCaptureSheet, items: ReadonlyMap<string, BatchItem>, colorScheme: "light" | "dark", devicePixelRatio: number, stylesheets?: string];

function* sheetCells(...[sheet, items, colorScheme, devicePixelRatio, stylesheets]: SheetArguments): Generator<string> {
  const ratio = devicePixelRatio > 0 ? devicePixelRatio : 1;
  const policy = designCaptureFramePolicy(colorScheme, stylesheets && frameCsp(stylesheets));
  for (const cell of sheet.cells) {
    const item = items.get(cell.id);
    if (!item) throw new Error("Design capture sheet lost an item.");
    const sanitized = withSharedDesignParses(() => insertDesignHeadMarkup(sanitizeDesignFrameMarkup(item.html), policy));
    const html = stylesheets ? sanitized.replace(SHEET_URL, stylesheets) : sanitized;
    const scale = cell.width / (cell.viewport.width * ratio);
    yield `<div data-cell="${attribute(cell.id)}" style="position:absolute;overflow:hidden;left:${cell.x / ratio}px;top:${cell.y / ratio}px;width:${cell.width / ratio}px;height:${cell.height / ratio}px">` +
      `<iframe sandbox="allow-same-origin" srcdoc="${attribute(html)}" style="position:absolute;left:0;top:0;border:0;width:${cell.viewport.width}px;height:${cell.viewport.height}px;transform:scale(${scale});transform-origin:0 0"></iframe></div>`;
  }
}
const sheetPage = (cells: readonly string[]) =>
  `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden;background:transparent}</style></head><body>${cells.join("")}</body></html>`;

/** A host-authored document holding one sheet's frames. Each frame is a
 * sandboxed srcdoc document (no scripts) at its own layout viewport, scaled
 * so it paints its exact picture rectangle at `devicePixelRatio`. A host that
 * can't serve the capture scheme names the https folder it serves the batch's
 * stylesheets from. */
export function designCaptureSheetDocument(...input: SheetArguments): string {
  return sheetPage([...sheetCells(...input)]);
}

/** The same document from a host that also serves other work: it may pause after each frame. */
export async function designCaptureSheetDocumentInTurns(pause: () => Promise<void>, ...input: SheetArguments): Promise<string> {
  const cells: string[] = [];
  for (const cell of sheetCells(...input)) {
    cells.push(cell);
    await pause();
  }
  return sheetPage(cells);
}

/** Host-evaluated in a loaded sheet: every frame document is complete, its
 * fonts and images are decoded, and its timelines are still. Resolves to the
 * number of frames whose documents loaded. */
export const DESIGN_CAPTURE_SHEET_READY_SCRIPT = `(async () => {
  const frames = Array.from(document.querySelectorAll("iframe"));
  await Promise.all(frames.map(frame => frame.contentDocument && frame.contentDocument.readyState === "complete" ? null :
    new Promise(resolve => frame.addEventListener("load", resolve, { once: true }))));
  const still = (function (document) { ${DESIGN_STILL_TIMELINES_SOURCE}; return stillAuthoredTimelines; });
  await Promise.all(frames.map(frame => {
    const document = frame.contentDocument;
    if (!document) return null;
    try { still(document)(); } catch (_error) {}
    return Promise.all([document.fonts.ready, ...Array.from(document.images, image => image.decode().catch(() => {}))]);
  }));
  return frames.filter(frame => frame.contentDocument).length;
})()`;

/** Host-evaluated next, where a page's animation frames call back: two frames
 * have painted. They never do in a page with JavaScript off. */
export const DESIGN_CAPTURE_SHEET_PAINTED_SCRIPT =
  "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))";
