// PURPOSE: Which values of the style card end somewhere, so that pulling one
// turns its row into a slider. A value past its end stays what it is and can
// be typed; the others (a width, a text size) have no end and show a ruler.

import { parseDesignStyleNumericParts } from "./design-style-values";

const SPACE_END = 200;
const STROKE_END = 24;
const RADIUS_ENDS = { min: 8, max: 200 };

export interface DesignPullRange {
  min: number;
  max: number;
}

/** The range a pulled value slides in, or null where it has no end. */
export function designPullRange(property: string, value: string, size: { width: number; height: number } | null | undefined): DesignPullRange | null {
  const parts = parseDesignStyleNumericParts(value);
  if (!parts || (parts.unit !== "px" && parts.unit !== "")) return null;
  let max: number;
  if (/^(?:gap|(?:row|column)-gap|padding(?:-(?:top|right|bottom|left))?)$/.test(property)) max = SPACE_END;
  else if (/^border(?:-(?:top|right|bottom|left))?-width$/.test(property)) max = STROKE_END;
  else if (/^border(?:-(?:top|bottom)-(?:left|right))?-radius$/.test(property)) {
    // Half the shorter side is a full round; more changes nothing.
    max = size ? Math.min(RADIUS_ENDS.max, Math.max(RADIUS_ENDS.min, Math.floor(Math.min(size.width, size.height) / 2))) : RADIUS_ENDS.max;
  } else return null;
  return { min: 0, max: Math.max(max, parts.number) };
}
