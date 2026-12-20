import { describe, expect, it } from "vitest";
import { tabSlideOffsets } from "../shell-tab-motion";

const at = (entries: Record<string, number>) => new Map(Object.entries(entries));

describe("tabSlideOffsets", () => {
  it("slides a kept tab from its old resting place", () => {
    // A closes: B moved from 186 to 0 and nothing was in flight.
    const offsets = tabSlideOffsets(at({ A: 0, B: 186 }), at({ B: 0 }), at({ B: 0 }));
    expect(offsets.get("B")).toBe(186);
  });

  it("carries on an interrupted slide from where the tab was drawn", () => {
    // B rests at 0 and is still 90px into its slide when C closes; B's
    // layout place does not change, so it keeps sliding from 90, not 0.
    const offsets = tabSlideOffsets(at({ B: 0, C: 186 }), at({ B: 90 }), at({ B: 0 }));
    expect(offsets.get("B")).toBe(90);
  });

  it("leaves a resting tab still when a tab opens after it", () => {
    const offsets = tabSlideOffsets(at({ B: 0 }), at({ B: 0, D: 186 }), at({ B: 0, D: 186 }));
    expect(offsets.get("B")).toBe(0);
    expect(offsets.has("D")).toBe(false);
  });
});
