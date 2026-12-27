import { describe, expect, it } from "vitest";

import { changesFileOnScreen } from "../use-viewed-hotkey";

describe("changesFileOnScreen", () => {
  const order = ["a", "b", "c"];
  const viewport = { top: 100, bottom: 600 };

  it("picks the last file whose header reached the top", () => {
    expect(changesFileOnScreen(order, new Map([["a", -300], ["b", 100], ["c", 400]]), viewport)).toBe("b");
    expect(changesFileOnScreen(order, new Map([["c", 400], ["b", 100.5], ["a", 100]]), viewport)).toBe("b");
  });

  it("falls back to the first header drawn in the viewport", () => {
    expect(changesFileOnScreen(order, new Map([["b", 120], ["c", 400]]), viewport)).toBe("b");
    expect(changesFileOnScreen(order, new Map([["c", 700]]), viewport)).toBeNull();
    expect(changesFileOnScreen(order, new Map(), viewport)).toBeNull();
  });
});
