import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { ANNOTATE_PICK_COLORS } from "../../../../../shared/annotate-colors";
import { ANNOTATE_PILL_CLASSES } from "../annotate-pill-classes";

const css = readFileSync("styles/zeros-tokens.css", "utf8");

describe("Annotate pick colour tokens", () => {
  it("match the colours the page paints its picks in", () => {
    ANNOTATE_PICK_COLORS.forEach((hex, index) => {
      const line = css.match(new RegExp(`^\\s*--annotate-${index + 1}: [^;]+; /\\* (#[0-9A-F]{6})`, "m"));
      expect(line?.[1], `--annotate-${index + 1}`).toBe(hex.toUpperCase());
    });
  });

  it("give every pick colour a pill style", () => {
    expect(ANNOTATE_PILL_CLASSES).toHaveLength(ANNOTATE_PICK_COLORS.length);
    ANNOTATE_PILL_CLASSES.forEach((classes, index) => {
      expect(classes.rest).toContain(`bg-annotate-${index + 1}/25`);
      expect(classes.rest).toContain(`text-annotate-${index + 1}-text`);
      expect(classes.lit).toContain(`bg-annotate-${index + 1}/40`);
    });
  });
});
