import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";
import { readDesignComputedStyle } from "./design-style-values";
import { designFillIsEmpty } from "./design-fill-editor";

/** Words on a ground of their own, as in a button or a badge: such a text has
 * a height, corners and a background to work with, like any other box. */
export function designTextHasGround(details: Pick<DesignRuntimeNodeDetails, "tag" | "styles">): boolean {
  const read = (property: string) => readDesignComputedStyle(details.styles, property) ?? "";
  return details.tag.toLowerCase() === "button" || !designFillIsEmpty(read("background-color"), read("background-image")) ||
    ["top", "right", "bottom", "left"].some((side) => Number.parseFloat(read(`border-${side}-width`)) > 0);
}
