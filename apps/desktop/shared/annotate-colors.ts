/** Annotate pick colours, in pick order; the ninth pick repeats the first.
 *  The picker paints them inside the visited page, where app tokens do not
 *  exist, and the renderer's note pills reuse the same values so a pill always
 *  matches its pick. The first is the accent blue used for hover and pins. */
export const ANNOTATE_PICK_COLORS = [
  "#4489ff",
  "#e5488f",
  "#2ea55f",
  "#f0802c",
  "#8b5cf6",
  "#0ea5a4",
  "#e5484d",
  "#c99a00",
] as const;

export const ANNOTATE_PICK_COLOR_COUNT = ANNOTATE_PICK_COLORS.length;

/** The colour for a pick's colour index; any integer wraps onto the palette. */
export function annotatePickColor(colorIndex: number): string {
  const count = ANNOTATE_PICK_COLOR_COUNT;
  const index = Number.isInteger(colorIndex)
    ? ((colorIndex % count) + count) % count
    : 0;
  return ANNOTATE_PICK_COLORS[index];
}
