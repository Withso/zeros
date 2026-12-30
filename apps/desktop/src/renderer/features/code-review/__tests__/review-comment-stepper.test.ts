import { describe, expect, it } from "vitest";
import {
  reviewStepTargets,
  splitReviewStepTargets,
  type ReviewStepObservation,
  type ReviewStepTarget,
} from "../review-comment-stepper";
import type { CodeReviewThreadItem } from "../review-thread-model";

function thread(
  id: string,
  path: string,
  line: number,
  extra: Partial<CodeReviewThreadItem> = {},
): CodeReviewThreadItem {
  return {
    id,
    source: "workspace",
    anchor: { path, side: "new", startLine: line, endLine: line, revision: "r" },
    comments: [{ id: `${id}-1`, author: { id: "a", name: "A", kind: "human" }, body: "b", createdAt: 1 }],
    resolved: false,
    version: 1,
    ...extra,
  };
}

const files = [{ path: "a.ts" }, { path: "b.ts", oldPath: "old-b.ts" }];
const none = () => undefined;

describe("review step targets", () => {
  it("orders open discussions by file then line and skips resolved and other files", () => {
    const targets = reviewStepTargets(
      [
        thread("late", "b.ts", 2),
        thread("done", "a.ts", 1, { resolved: true }),
        thread("second", "a.ts", 40),
        thread("first", "a.ts", 3),
        thread("elsewhere", "c.ts", 1),
        thread("renamed", "old-b.ts", 1, {
          anchor: { path: "old-b.ts", side: "old", startLine: 1, endLine: 1, revision: "r" },
        }),
      ],
      files,
      none,
    );
    expect(targets.map((target) => [target.key, target.fileIndex, target.line, target.side])).toEqual([
      ["workspace:first", 0, 3, "new"],
      ["workspace:second", 0, 40, "new"],
      ["workspace:renamed", 1, 1, "old"],
      ["workspace:late", 1, 2, "new"],
    ]);
  });

  it("steps to a whole-file discussion at the top of its file", () => {
    const targets = reviewStepTargets(
      [thread("line", "a.ts", 3), thread("file", "a.ts", 1, {
        anchor: { path: "a.ts", side: "new", startLine: 1, endLine: 1, revision: "r", scope: "file" },
      })],
      files,
      none,
    );
    expect(targets.map((target) => [target.key, target.line])).toEqual([["workspace:file", 0], ["workspace:line", 3]]);
  });

  it("keeps a pull request discussion that lost its code out of the stream", () => {
    const targets = reviewStepTargets(
      [thread("gone", "a.ts", 3, { source: "github", anchorMissing: true }), thread("note", "a.ts", 3, { anchorMissing: true })],
      files,
      none,
    );
    expect(targets.map((target) => [target.key, target.line])).toEqual([["workspace:note", 0]]);
  });
});

const target = (key: string, fileIndex: number, line: number, side: "old" | "new" = "new"): ReviewStepTarget => ({
  key, path: `f${fileIndex}`, fileIndex, line, side,
});
const viewport = { top: 100, bottom: 500 };

describe("splitting discussions around the viewport", () => {
  it("starts Next at the first hidden comment on screen and keeps Previous above", () => {
    const targets = [target("before", 0, 1), target("first", 0, 4), target("second", 0, 6)];
    const observed = {
      viewport,
      threads: new Map(),
      files: new Map([[0, { headerTop: 100, lines: { new: { min: 3, max: 10 } } }]]),
    };
    expect(splitReviewStepTargets(targets, observed).below).toEqual([]);
    expect(splitReviewStepTargets(targets, observed, true)).toEqual({
      above: targets.slice(0, 1),
      below: targets.slice(1),
    });
  });

  it("places measured discussions by their own box", () => {
    const observed: ReviewStepObservation = {
      viewport,
      threads: new Map([
        ["above", { top: 20, bottom: 100 }],
        ["partly", { top: 80, bottom: 140 }],
        ["below", { top: 500, bottom: 560 }],
      ]),
      files: new Map(),
    };
    const split = splitReviewStepTargets(
      [target("above", 0, 1), target("partly", 0, 2), target("below", 0, 3)],
      observed,
    );
    expect(split.above.map((entry) => entry.key)).toEqual(["above"]);
    expect(split.below.map((entry) => entry.key)).toEqual(["below"]);
  });

  it("places unmeasured discussions by file and by the lines on screen", () => {
    const observed: ReviewStepObservation = {
      viewport,
      threads: new Map(),
      files: new Map([
        // File 1's header is pinned at the top while lines 40–60 show.
        [1, { headerTop: 100, lines: { new: { min: 40, max: 60 } } }],
        [2, { headerTop: 450, lines: {} }],
      ]),
    };
    const split = splitReviewStepTargets(
      [
        target("earlier-file", 0, 90),
        target("slot", 1, 0),
        target("before", 1, 10),
        target("on-screen", 1, 50),
        target("after", 1, 80),
        target("next-file", 2, 3),
        target("later-file", 3, 1),
      ],
      observed,
    );
    expect(split.above.map((entry) => entry.key)).toEqual(["earlier-file", "slot", "before"]);
    expect(split.below.map((entry) => entry.key)).toEqual(["after", "next-file", "later-file"]);
  });

  it("treats a file's own slot under a visible header as on screen", () => {
    const split = splitReviewStepTargets([target("slot", 0, 0)], {
      viewport,
      threads: new Map(),
      files: new Map([[0, { headerTop: 200, lines: { new: { min: 1, max: 10 } } }]]),
    });
    expect(split).toEqual({ above: [], below: [] });
  });
});
