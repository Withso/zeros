import { describe, expect, it } from "vitest";

import { designPersistedKeyStyles } from "../state/design-selection";

describe("persisted key styles", () => {
  it("leaves out a value the engine would refuse, so the selection still saves", () => {
    const layered = `url("file:///${"a".repeat(520)}.jpg"), url("file:///b.jpg")`;
    expect(designPersistedKeyStyles({ backgroundImage: layered, display: "block", content: "a\u0001b" }))
      .toEqual({ display: "block" });
  });
});
