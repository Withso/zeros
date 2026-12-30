import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  getPrIslandKind,
  holdPrIslandKind,
  publishPrIslandKind,
  publishPrReadingKind,
  resetPrIslandKindsForTesting,
} from "../pr-island-state-store";

beforeEach(() => resetPrIslandKindsForTesting());
afterEach(() => { vi.useRealTimers(); });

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

  it("keeps the kind of the newest look at GitHub while the bar isn't on screen", () => {
    publishPrReadingKind("ws-1", 7, "unable-to-merge", 20);
    publishPrReadingKind("ws-1", 7, "checks-pending", 10);
    // What the bar only remembers says less than that look.
    publishPrIslandKind("ws-1", 7, "ready-to-merge", { at: 0, derived: false });
    publishPrIslandKind("ws-1", 7, null, { at: 0, derived: false });
    expect(getPrIslandKind("ws-1", 7)).toBe("unable-to-merge");
    publishPrIslandKind("ws-1", 7, "ready-to-merge", { at: 30, derived: true });
    publishPrReadingKind("ws-1", 7, "unable-to-merge", 25);
    expect(getPrIslandKind("ws-1", 7)).toBe("ready-to-merge");
  });

  it("follows the bar on screen, whatever the engine read since", () => {
    const release = holdPrIslandKind("ws-1", 7), second = holdPrIslandKind("ws-1", 7);
    publishPrIslandKind("ws-1", 7, "ready-to-merge", { at: 20, derived: true });
    publishPrReadingKind("ws-1", 7, "ready-to-merge", 21);
    publishPrIslandKind("ws-1", 7, "uncommitted", { at: 20, derived: true });
    release();
    publishPrReadingKind("ws-1", 7, "ready-to-merge", 22);
    expect(getPrIslandKind("ws-1", 7)).toBe("uncommitted");
    second();
    publishPrReadingKind("ws-1", 7, "ready-to-merge", 22);
    expect(getPrIslandKind("ws-1", 7)).toBe("ready-to-merge");
  });

  it("goes on after the computer's clock was set back", () => {
    vi.useFakeTimers({ now: 10_000_000 });
    publishPrReadingKind("ws-1", 7, "checks-pending", 9_999_000);
    vi.setSystemTime(5_000_000);
    publishPrReadingKind("ws-1", 7, "ready-to-merge", 4_999_000);
    expect(getPrIslandKind("ws-1", 7)).toBe("ready-to-merge");
  });

  it("writes without a time as before", () => {
    publishPrIslandKind("cloud://o/w", 7, "checks-pending");
    publishPrIslandKind("cloud://o/w", 7, null);
    expect(getPrIslandKind("cloud://o/w", 7)).toBeNull();
  });
});
