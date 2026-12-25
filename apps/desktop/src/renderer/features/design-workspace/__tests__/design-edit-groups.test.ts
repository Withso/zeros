import { describe, expect, it } from "vitest";

import { designEditGroupGoesOn, rememberDesignEditGroup } from "../state/design-edit-groups";

describe("design edit groups", () => {
  const edits = [{ frame: "a.html", before: "a1", after: "a2" }, { frame: "b.html", before: "b1", after: "b2" }];
  const goesOn = (workspaceId: string, direction: "undo" | "redo", frame: string, versions: Record<string, string>) =>
    designEditGroupGoesOn(workspaceId, direction, frame, (file) => versions[file]);

  it("takes the other frame back too, and then stops", () => {
    rememberDesignEditGroup("w1", edits);
    expect(goesOn("w1", "undo", "b.html", { "a.html": "a2", "b.html": "b1" })).toBe(true);
    expect(goesOn("w1", "undo", "a.html", { "a.html": "a1", "b.html": "b1" })).toBe(false);
    expect(goesOn("w1", "redo", "a.html", { "a.html": "a2", "b.html": "b1" })).toBe(true);
    expect(goesOn("w1", "redo", "b.html", { "a.html": "a2", "b.html": "b2" })).toBe(false);
  });

  it("leaves a step alone that belongs to a later change", () => {
    rememberDesignEditGroup("w2", edits);
    expect(goesOn("w2", "undo", "b.html", { "a.html": "a2", "b.html": "b2" })).toBe(false);
    expect(goesOn("w2", "undo", "c.html", { "a.html": "a2", "b.html": "b2", "c.html": "c1" })).toBe(false);
    expect(goesOn("other", "undo", "b.html", { "a.html": "a2", "b.html": "b1" })).toBe(false);
  });

  it("needs two frames", () => {
    rememberDesignEditGroup("w3", edits.slice(0, 1));
    expect(goesOn("w3", "undo", "a.html", { "a.html": "a1", "b.html": "b2" })).toBe(false);
  });
});
