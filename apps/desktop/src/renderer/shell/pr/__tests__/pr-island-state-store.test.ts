import { beforeEach, describe, expect, it } from "vitest";

import {
  getPrIslandKind,
  publishPrIslandKind,
  resetPrIslandKindsForTesting,
} from "../pr-island-state-store";

beforeEach(() => resetPrIslandKindsForTesting());

describe("pr-island-state-store exact identity", () => {
  it("does not leak a previous PR kind into a new PR in the same workspace", () => {
    publishPrIslandKind("ws-1", 41, "merged");

    expect(getPrIslandKind("ws-1", 41)).toBe("merged");
    expect(getPrIslandKind("ws-1", 42)).toBeNull();
    expect(getPrIslandKind("ws-1", null)).toBeNull();
  });

  it("isolates equal PR numbers owned by different workspaces", () => {
    publishPrIslandKind("ws-a", 7, "ready-to-merge");
    publishPrIslandKind("ws-b", 7, "merged");

    expect(getPrIslandKind("ws-a", 7)).toBe("ready-to-merge");
    expect(getPrIslandKind("ws-b", 7)).toBe("merged");
  });

  it("keeps the kind of the newest look at GitHub, whoever looked", () => {
    publishPrIslandKind("ws-1", 7, "unable-to-merge", 20);
    publishPrIslandKind("ws-1", 7, "checks-pending", 10);
    publishPrIslandKind("ws-1", 7, null, 0);
    expect(getPrIslandKind("ws-1", 7)).toBe("unable-to-merge");
    // The same look with another local state (a commit, an edit) still counts.
    publishPrIslandKind("ws-1", 7, "uncommitted", 20);
    expect(getPrIslandKind("ws-1", 7)).toBe("uncommitted");
    publishPrIslandKind("ws-1", 7, "ready-to-merge", 21);
    expect(getPrIslandKind("ws-1", 7)).toBe("ready-to-merge");
  });

  it("writes without a time as before", () => {
    publishPrIslandKind("cloud://o/w", 7, "checks-pending");
    publishPrIslandKind("cloud://o/w", 7, null);
    expect(getPrIslandKind("cloud://o/w", 7)).toBeNull();
  });
});
