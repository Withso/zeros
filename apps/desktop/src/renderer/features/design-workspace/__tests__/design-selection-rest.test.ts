import { describe, expect, it } from "vitest";

import { observeDesignSelectionRest, publishDesignSelectionRest } from "../design-selection-rest";

describe("design selection rest", () => {
  it("tells the current state at once, then every change and every rest", () => {
    const surface = {} as Element, heard: string[] = [];
    publishDesignSelectionRest(surface, "changing");
    const stop = observeDesignSelectionRest(surface, (state) => heard.push(state));
    publishDesignSelectionRest(surface, "changing");
    publishDesignSelectionRest(surface, "rest");
    publishDesignSelectionRest(surface, "rest");
    publishDesignSelectionRest({} as Element, "quiet");
    stop();
    publishDesignSelectionRest(surface, "quiet");
    expect(heard).toEqual(["changing", "rest", "rest"]);
  });
});
