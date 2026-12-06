import { beforeEach, describe, expect, it } from "vitest";
import type { Workspace } from "../../platform/git";
import { setSidebarWorkspaceSort } from "../../state/sidebar-list-preferences";
import { resortSidebarSession } from "../sidebar-session-order";
import { extraGroupOf, NO_SIGNAL, sidebarWorkspaceComparator } from "../sidebar-view-model";

const ws = (id: string, lastActiveAt: number, createdAt = 0): Workspace =>
  ({ id, name: id, path: `/repo/${id}`, createdAt, lastActiveAt }) as unknown as Workspace;

/** The sidebar's own comparator, with the activity clock a live session reports. */
function paint(rows: readonly Workspace[], activeAt: Record<string, number> = {}) {
  return [...rows].sort(sidebarWorkspaceComparator({
    sort: "updated", direction: "desc", needsYouFirst: false, label: w => w.id,
    activeAt: w => activeAt[w.id], needsYou: () => false,
  })).map(w => w.id);
}

beforeEach(() => resortSidebarSession());

describe("the sidebar's order while the app is open", () => {
  it("ranks by latest activity at launch", () => {
    expect(paint([ws("w-33", 10), ws("w-31", 30), ws("w-35", 20)])).toEqual(["w-31", "w-35", "w-33"]);
  });

  it("does not move a row when a turn starts, a workspace wakes, or another Mac works in it", () => {
    const rows = [ws("w-31", 30), ws("w-35", 20), ws("w-33", 10)];
    expect(paint(rows)).toEqual(["w-31", "w-35", "w-33"]);
    // A turn starts in w-35 (recorded activity), w-33 wakes after a network drop (the server's lastActiveAt).
    const later = [ws("w-31", 30), ws("w-35", 20), ws("w-33", 500)];
    expect(paint(later, { "w-35": 400 })).toEqual(["w-31", "w-35", "w-33"]);
    // The same rows arriving again after a reconnect keep their places too.
    expect(paint([...later].reverse(), { "w-35": 900 })).toEqual(["w-31", "w-35", "w-33"]);
  });

  it("puts a workspace created now on top, and keeps the rest where they were", () => {
    expect(paint([ws("w-31", 30), ws("w-35", 20)])).toEqual(["w-31", "w-35"]);
    expect(paint([ws("w-31", 30), ws("w-35", 20), ws("w-36", 0, 1_000)], { "w-35": 2_000 })).toEqual(["w-36", "w-31", "w-35"]);
  });

  it("re-ranks by live activity when the person chooses a sort", () => {
    expect(paint([ws("w-31", 30), ws("w-35", 20)])).toEqual(["w-31", "w-35"]);
    expect(paint([ws("w-31", 30), ws("w-35", 20)], { "w-35": 400 })).toEqual(["w-31", "w-35"]);
    setSidebarWorkspaceSort("created");
    setSidebarWorkspaceSort("updated");
    expect(paint([ws("w-31", 30), ws("w-35", 20)], { "w-35": 400 })).toEqual(["w-35", "w-31"]);
  });

  it("keeps a row in its recency group when it becomes active", () => {
    const now = new Date(2026, 11, 6, 12).getTime();
    const w33 = ws("w-33", now - 86_400_000);
    const group = (activeAt?: number) => extraGroupOf("recency", w33, { signal: NO_SIGNAL, activeAt, now }).key;
    expect(group()).toBe("yesterday");
    expect(group(now)).toBe("yesterday");
  });
});
