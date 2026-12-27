// The anti-flap contract: "Checking mergeability…" is a transient, not a
// status. A raw "checking" derivation is masked — indefinitely, actions
// intact — by the generation's last definitive state, so background
// re-checks (app resume, workspace hops, the slow poll) repaint the row only
// when GitHub settles on a state that actually differs. This prevents a
// definitive → unknown → definitive round trip after push.
import { describe, it, expect, beforeEach } from "vitest";

import type { PrIslandState } from "../pr-status";
import type { PrStatusView } from "../../workbench/tabs/review-model";
import {
  clearReviewPrStatusView,
  clearPrIslandStability,
  resetPrIslandStabilityForTesting,
  stabilizeGitStatusState,
  stabilizeReviewPrStatusView,
  stabilizePrIslandState,
} from "../pr-status-stability";

const ready: PrIslandState = {
  kind: "ready-to-merge",
  label: "Ready to merge",
  tone: "success",
  actions: [
    {
      kind: "merge",
      label: "Merge",
      behavior: "merge",
      variant: "primary",
    },
  ],
};
const checking: PrIslandState = {
  kind: "checking",
  label: "Checking mergeability…",
  tone: "neutral",
  actions: [],
};
const behind: PrIslandState = {
  kind: "behind-base",
  label: "Require branch to be up to date",
  tone: "neutral",
  actions: [],
};
const reviewReady: PrStatusView = {
  title: "Ready to merge",
  detail: null,
  tone: "success",
  action: "merge",
  blockers: [],
  done: "4 checks passed",
};
const reviewChecking: PrStatusView = {
  title: "Checking mergeability…",
  mergeabilityChecking: true,
  detail: null,
  tone: "neutral",
  action: "merge",
  blockers: [],
  done: null,
};
const reviewBehind: PrStatusView = {
  title: "Merge blocked",
  detail: "an out-of-date branch",
  tone: "danger",
  action: "merge",
  blockers: [{ id: "behind", kind: "behind", title: "Behind main" }],
  done: null,
};
const gitStatusUpToDate: PrIslandState = {
  kind: "up-to-date",
  label: "Branch is up to date",
  tone: "success",
  actions: [],
};
const gitStatusConflicts: PrIslandState = {
  kind: "merge-conflicts",
  label: "Conflicts with the base branch",
  tone: "warning",
  actions: [],
};

beforeEach(() => resetPrIslandStabilityForTesting());

describe("stabilizePrIslandState", () => {
  it("passes definitive states through untouched", () => {
    expect(stabilizePrIslandState("k", ready)).toBe(ready);
  });

  it("masks a transient checking with the last definitive state — actions intact (the push flap)", () => {
    stabilizePrIslandState("k", ready);
    // Push → refetch lands with GitHub still recomputing → raw "checking".
    const held = stabilizePrIslandState("k", checking);
    expect(held).toBe(ready);
    // The Merge button never blinked away.
    expect(held.actions).toEqual(ready.actions);
    // Recompute settles → clean again. The row never flapped.
    expect(stabilizePrIslandState("k", ready)).toBe(ready);
  });

  it("masks indefinitely — an app resume hours later must not repaint an unchanged status", () => {
    stabilizePrIslandState("k", ready);
    // Return to the app long after the old 30s hold would have expired:
    // GitHub's evicted mergeability cache echoes "unknown" on the first poll.
    for (let i = 0; i < 5; i++) {
      expect(stabilizePrIslandState("k", checking)).toBe(ready);
    }
  });

  it("doesn't hold an old Ready to merge where only GitHub's verdict says every check passed", () => {
    const key = "ws-verdict#7";
    stabilizePrIslandState(key, ready);
    expect(stabilizePrIslandState(key, checking, { verdictHoldsMerge: true })).toBe(checking);
    expect(stabilizePrIslandState(key, checking)).toBe(ready);
    stabilizePrIslandState(key, behind);
    expect(stabilizePrIslandState(key, checking, { verdictHoldsMerge: true })).toBe(behind);
  });

  it("a NEW definitive state replaces the mask immediately (no staleness)", () => {
    stabilizePrIslandState("k", ready);
    stabilizePrIslandState("k", checking);
    expect(stabilizePrIslandState("k", behind)).toBe(behind);
    // ...and it becomes the new mask anchor.
    expect(stabilizePrIslandState("k", checking)).toBe(behind);
  });

  it("shows checking on a true first load (nothing to mask)", () => {
    expect(stabilizePrIslandState("k", checking)).toBe(checking);
  });

  it("clearPrIslandStability drops the mask (direct actions invalidate state)", () => {
    stabilizePrIslandState("k", ready);
    clearPrIslandStability("k");
    // e.g. Ready-for-review just fired: masking with the stale Draft/Ready
    // state would read as a dead click — honest checking instead.
    expect(stabilizePrIslandState("k", checking)).toBe(checking);
  });

  it("keys are independent per workspace#pr", () => {
    stabilizePrIslandState("a#1", ready);
    expect(stabilizePrIslandState("b#2", checking)).toBe(checking);
  });

  it("does not carry a prior head generation into a newly pushed head", () => {
    stabilizePrIslandState("ws#1@main:old-head", ready);
    expect(stabilizePrIslandState("ws#1@main:new-head", checking)).toBe(
      checking,
    );
  });

  it("keeps the Review verdict through mergeability revalidation, but not a new head", () => {
    const key = "ws#1@main:head";
    expect(stabilizeReviewPrStatusView(key, reviewChecking)).toBeNull();
    expect(stabilizeReviewPrStatusView(key, reviewReady)).toBe(reviewReady);
    expect(stabilizeReviewPrStatusView(key, reviewChecking)).toBe(reviewReady);
    expect(stabilizeReviewPrStatusView(key, reviewBehind)).toBe(reviewBehind);
    expect(stabilizeReviewPrStatusView(key, reviewChecking)).toBe(reviewBehind);
    clearReviewPrStatusView(key);
    expect(stabilizeReviewPrStatusView(key, reviewChecking)).toBeNull();
    expect(stabilizeReviewPrStatusView("ws#1@main:new-head", reviewChecking)).toBeNull();
  });
});

describe("stabilizeGitStatusState", () => {
  it("retains a known branch status while mergeability is unresolved and clears on direct actions", () => {
    const key = "ws#1@main:head";
    expect(stabilizeGitStatusState(key, null)).toBeNull();
    expect(stabilizeGitStatusState(key, gitStatusUpToDate)).toBe(gitStatusUpToDate);
    expect(stabilizeGitStatusState(key, null)).toBe(gitStatusUpToDate);
    expect(stabilizeGitStatusState(key, gitStatusConflicts)).toBe(gitStatusConflicts);
    expect(stabilizeGitStatusState(key, null)).toBe(gitStatusConflicts);
    clearPrIslandStability(key);
    expect(stabilizeGitStatusState(key, null)).toBeNull();
  });
});
