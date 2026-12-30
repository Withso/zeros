import { terminalFontFamily } from "../../shell/terminal/terminal-glyphs";

export const RUN_FONT_SIZE = 12;
/** What `ToolDetailSurface` allows, without the box's line, its padding and its borders. */
const OUTPUT_HEIGHT = 320 - 33 - 16 - 2;
const SIDES = 32 + 2;
/** What the fit addon leaves free for the scrollbar. */
const SCROLLBAR = 14;

/** The terminal's size for a box of this width, before there is a box: a command lays out its first lines at once. */
export function runSize(width: number): { cols: number; rows: number } {
  let cell = 7.2, line = 15;
  try {
    const context = new OffscreenCanvas(1, 1).getContext("2d")!;
    context.font = `${RUN_FONT_SIZE}px ${terminalFontFamily()}`;
    const text = context.measureText("W"), ratio = window.devicePixelRatio || 1;
    if (text.width) cell = text.width;
    if (text.fontBoundingBoxAscent) line = Math.ceil((text.fontBoundingBoxAscent + text.fontBoundingBoxDescent) * ratio) / ratio;
  } catch { /* The view corrects it. */ }
  const within = (value: number, least: number, most: number) => Math.min(Math.max(Math.floor(value), least), most);
  return { cols: within((width - SIDES - SCROLLBAR) / cell, 20, 500), rows: within(OUTPUT_HEIGHT / line, 5, 60) };
}
