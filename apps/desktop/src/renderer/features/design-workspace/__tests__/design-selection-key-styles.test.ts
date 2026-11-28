import { describe, expect, it } from "vitest";

import { designSelectionStyles } from "../../../../engine/design/route-params";
import { designPersistedKeyStyles } from "../state/design-selection";

describe("persisted key styles", () => {
  it("leaves out a value the engine would refuse, so the selection still saves", () => {
    const layered = `url("file:///${"a".repeat(520)}.jpg"), url("file:///b.jpg")`;
    const styles = designPersistedKeyStyles({
      backgroundImage: layered,
      display: "block",
      content: "a\u0001b",
      fontFamily: "Inter,\n\tsans-serif",
    });
    expect(styles).toEqual({ display: "block", fontFamily: "Inter,\n\tsans-serif" });
    expect(designSelectionStyles(styles)).toEqual(styles);
  });
});
