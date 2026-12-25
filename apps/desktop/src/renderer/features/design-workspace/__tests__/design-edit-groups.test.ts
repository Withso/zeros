import { describe, expect, it } from "vitest";

import { DesignHistoryPresses, designEditGroupGoesOn, designEditGroupsKnown, rememberDesignEditGroup } from "../state/design-edit-groups";

describe("design edit groups", () => {
  const edits = [{ frame: "a.html", before: "a1", after: "a2" }, { frame: "b.html", before: "b1", after: "b2" }];
  const goesOn = (workspaceId: string, direction: "undo" | "redo", frame: string, versions: Record<string, string>) =>
    designEditGroupGoesOn(workspaceId, direction, frame, (file) => versions[file]);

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
});

describe("presses of undo and redo", () => {
  /** Changes, newest last; each is the frames it saved. */
  const history = (...changes: string[][]) => {
    const past = changes.flatMap((frames, change) => frames.map((frame) => ({ frame, change }))), future: typeof past = [];
    const state = { busy: false, answers: [] as Array<() => void> };
    const presses = new DesignHistoryPresses({
      step: (direction) => new Promise((resolve) => state.answers.push(() => {
        const [from, to] = direction === "undo" ? [past, future] : [future, past], step = from.pop();
        if (step) to.push(step);
        resolve(step?.frame ?? null);
      })),
      goesOn: async (direction) => {
        const [from, to] = direction === "undo" ? [past, future] : [future, past];
        return from.at(-1) !== undefined && from.at(-1)!.change === to.at(-1)?.change;
      },
      busy: () => state.busy,
    });
    const answer = async () => {
      while (state.answers.length) {
        state.answers.shift()!();
        for (let turn = 0; turn < 4; turn++) await Promise.resolve();
      }
      return past.length;
    };
    return { presses, state, answer };
  };

  it("take a whole change each, however fast they come", async () => {
    const { presses, state, answer } = history(["a"], ["a", "b"], ["a", "b", "c"]);
    presses.press("undo");
    presses.press("undo");
    expect(state.answers).toHaveLength(2);
    expect(await answer()).toBe(1);
    presses.press("undo");
    presses.press("undo");
    expect(await answer()).toBe(0);
    presses.press("redo");
    expect(await answer()).toBe(1);
    presses.press("redo");
    presses.press("redo");
    expect(await answer()).toBe(6);
  });

  it("meet in the middle when the other key follows at once", async () => {
    const { presses, answer } = history(["a", "b"]);
    presses.press("undo");
    presses.press("redo");
    expect(await answer()).toBe(2);
  });

  it("leave an edit alone that was made meanwhile", async () => {
    const { presses, state, answer } = history(["a", "b"]);
    presses.press("undo");
    state.busy = true;
    expect(await answer()).toBe(1);
  });
});
