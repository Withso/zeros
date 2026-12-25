import { describe, expect, it } from "vitest";

import { designEditGroupsKnown, designEditGroupStep, DESIGN_NO_PLACE, designGroupedPlace, rememberDesignEditGroup, type DesignGroupedEdit } from "../state/design-edit-groups";

describe("design edit groups", () => {
  const intent = "Set color in 2 frames";
  const edits: DesignGroupedEdit[] = [{ frame: "a.html", intent, before: "a1", after: "a2" }, { frame: "b.html", intent, before: "b1", after: "b2" }];
  const goesOn = (workspaceId: string, direction: "undo" | "redo", frame: string, versions: Record<string, string>, own: string | null = intent, place = "") =>
    designEditGroupStep(workspaceId, direction, { frame, intent: own === null ? undefined : `${direction === "undo" ? "Undo" : "Redo"}: ${own}` },
      (file) => versions[file] === undefined ? undefined : { version: versions[file], place })?.goesOn ?? false;

  const remember = (workspaceId: string, saved = edits) => {
    rememberDesignEditGroup(workspaceId, Promise.resolve(saved));
    return designEditGroupsKnown(workspaceId);
  };

  it("takes the other frame back too, and then stops", async () => {
    await remember("w1");
    expect(goesOn("w1", "undo", "b.html", { "a.html": "a2", "b.html": "b1" })).toBe(true);
    expect(goesOn("w1", "undo", "a.html", { "a.html": "a1", "b.html": "b1" })).toBe(false);
    expect(goesOn("w1", "redo", "a.html", { "a.html": "a2", "b.html": "b1" })).toBe(true);
    expect(goesOn("w1", "redo", "b.html", { "a.html": "a2", "b.html": "b2" })).toBe(false);
  });

  it("leaves a step alone that belongs to a later change", async () => {
    await remember("w2");
    expect(goesOn("w2", "undo", "b.html", { "a.html": "a2", "b.html": "b2" })).toBe(false);
    expect(goesOn("w2", "undo", "c.html", { "a.html": "a2", "b.html": "b2", "c.html": "c1" })).toBe(false);
    expect(goesOn("other", "undo", "b.html", { "a.html": "a2", "b.html": "b1" })).toBe(false);
  });

  it("needs two frames", async () => {
    await remember("w3", edits.slice(0, 1));
    expect(goesOn("w3", "undo", "a.html", { "a.html": "a1", "b.html": "b2" })).toBe(false);
  });

  it("is known once all of its frames are saved, and nothing waits after that", async () => {
    let save = (_: typeof edits) => {};
    rememberDesignEditGroup("w4", new Promise((resolve) => { save = resolve; }));
    const known = designEditGroupsKnown("w4");
    rememberDesignEditGroup("w4", Promise.reject(new Error("refused")));
    save(edits);
    await known;
    expect(goesOn("w4", "undo", "b.html", { "a.html": "a2", "b.html": "b1" })).toBe(true);
    await designEditGroupsKnown("w4");
    expect(designEditGroupsKnown("w4")).toBeUndefined();
  });

  it("leaves an edit made by hand alone, also when a value comes back with it", async () => {
    await remember("w5");
    // The color of a.html went back to a1 by hand, on to a3, and that is undone.
    expect(goesOn("w5", "undo", "a.html", { "a.html": "a1", "b.html": "b2" }, "Set color")).toBe(false);
  });

  it("knows a step that only moved frames by the place of the first", async () => {
    const at = (x: number) => designGroupedPlace({ x, y: 0, w: 100, h: 100, z: 0 });
    const resize = "Resize several frames";
    await remember("w6", [{ frame: "a.html", intent: resize, before: "a1", after: "a2" }, { frame: "b.html", before: at(200), after: at(300) }]);
    expect(goesOn("w6", "undo", "b.html", { "a.html": "a2", "b.html": "b1" }, null, at(200))).toBe(true);
    expect(goesOn("w6", "undo", "b.html", { "a.html": "a2", "b.html": "b1" }, null, at(250))).toBe(false);
    expect(goesOn("w6", "redo", "a.html", { "a.html": "a2", "b.html": "b1" }, resize, at(200))).toBe(true);
  });

  it("knows copies and deleted frames by the frame being there, and what was selected", async () => {
    const at = (x: number) => designGroupedPlace({ x, y: 0, w: 100, h: 100, z: 0 });
    const undo = [{ frame: "a.html" }, { frame: "b.html" }], redo = [{ frame: "c.html" }, { frame: "d.html" }];
    rememberDesignEditGroup("w7", Promise.resolve([{ frame: "c.html", before: DESIGN_NO_PLACE, after: at(200) }, { frame: "d.html", before: DESIGN_NO_PLACE, after: at(300) }]),
      Promise.resolve({ undo, redo }));
    await designEditGroupsKnown("w7");
    const step = (direction: "undo" | "redo", frame: string, places: Record<string, string>) =>
      designEditGroupStep("w7", direction, { frame }, (file) => places[file] === undefined ? undefined : { version: "1", place: places[file] });
    expect(step("undo", "d.html", { "c.html": at(200) })).toEqual({ goesOn: true, selection: undo });
    expect(step("undo", "c.html", {})).toEqual({ goesOn: false, selection: undo });
    expect(step("redo", "c.html", { "c.html": at(200) })).toEqual({ goesOn: true, selection: redo });
    // One of the copies was deleted by hand, and that is taken back.
    expect(step("undo", "d.html", { "c.html": at(200), "d.html": at(300) })).toBeNull();
  });
});
