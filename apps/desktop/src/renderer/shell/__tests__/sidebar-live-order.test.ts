import { describe, expect, it } from "vitest";
import type { Workspace } from "../../platform/git";
import { extraGroupOf, NO_SIGNAL, sidebarWorkspaceComparator } from "../sidebar-view-model";

const ws = (id: string, lastActiveAt: number, createdAt = 0): Workspace =>
  ({ id, name: id, path: `/repo/${id}`, createdAt, lastActiveAt }) as unknown as Workspace;

function paint(rows: readonly Workspace[], sort: "updated" | "created", activeAt: Record<string, number> = {}) {
  return [...rows].sort(sidebarWorkspaceComparator({
    sort, direction: "desc", needsYouFirst: false, label: w => w.id,
    activeAt: w => activeAt[w.id], needsYou: () => false,
  })).map(w => w.id);
}

// Owner decision, 6 Dec 2026: the order is what the chosen Sort says, live. Nothing holds rows in place while the app is open.
describe("the sidebar's order follows the chosen sort", () => {
  it("moves a row up under Last updated as soon as it has newer activity", () => {
    const rows = [ws("w-31", 30), ws("w-35", 20), ws("w-33", 10)];
    expect(paint(rows, "updated")).toEqual(["w-31", "w-35", "w-33"]);
    expect(paint(rows, "updated", { "w-35": 400 })).toEqual(["w-35", "w-31", "w-33"]);
    expect(paint([ws("w-31", 30), ws("w-35", 20), ws("w-33", 500)], "updated", { "w-35": 400 })).toEqual(["w-33", "w-35", "w-31"]);
  });

  it("keeps Created order whatever the activity", () => {
    const rows = [ws("w-31", 30, 3), ws("w-35", 20, 2), ws("w-33", 10, 1)];
    expect(paint(rows, "created", { "w-33": 900 })).toEqual(["w-31", "w-35", "w-33"]);
  });

  it("moves a row into Today's recency group when it becomes active", () => {
    const now = new Date(2026, 11, 6, 12).getTime();
    const w33 = ws("w-33", now - 86_400_000);
    const group = (activeAt?: number) => extraGroupOf("recency", w33, { signal: NO_SIGNAL, activeAt, now }).key;
    expect(group()).toBe("yesterday");
    expect(group(now)).toBe("today");
  });
});
