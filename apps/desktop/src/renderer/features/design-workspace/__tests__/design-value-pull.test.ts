import { describe, expect, it } from "vitest";

import { designPullRange } from "../design-value-pull";

describe("which values of the card slide", () => {
  const size = { width: 120, height: 40 };

  it("gives a space, a stroke and a radius an end", () => {
    for (const property of ["gap", "row-gap", "column-gap", "padding", "padding-left"]) {
      expect(designPullRange(property, "16px", size), property).toEqual({ min: 0, max: 200 });
    }
    expect(designPullRange("border-width", "1px", size)).toEqual({ min: 0, max: 24 });
    expect(designPullRange("border-radius", "4px", size)).toEqual({ min: 0, max: 20 });
    expect(designPullRange("border-top-left-radius", "4px", { width: 6, height: 6 })).toEqual({ min: 0, max: 8 });
    expect(designPullRange("border-radius", "4px", null)).toEqual({ min: 0, max: 200 });
  });

  it("keeps a value that is already past it", () => {
    expect(designPullRange("padding", "320px", size)).toEqual({ min: 0, max: 320 });
    expect(designPullRange("border-radius", "999px", size)).toEqual({ min: 0, max: 999 });
  });

  it("has none for a size, a text or another unit", () => {
    for (const [property, value] of [["width", "300px"], ["font-size", "16px"], ["letter-spacing", "0.1px"], ["gap", "2rem"], ["padding", "10%"], ["gap", "normal"]] as const) {
      expect(designPullRange(property, value, size), property).toBeNull();
    }
  });
});
