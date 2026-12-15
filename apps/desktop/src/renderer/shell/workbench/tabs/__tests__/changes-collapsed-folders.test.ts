// Folded Changes folders persist per workspace (Local paths and cloud ids
// alike), survive a restart, and are dropped with their owner.
import { beforeEach, describe, expect, it } from "vitest";

const stubStore = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (key: string) => (stubStore.has(key) ? stubStore.get(key)! : null),
  setItem: (key: string, value: string) =>
    void stubStore.set(key, String(value)),
  removeItem: (key: string) => void stubStore.delete(key),
  clear: () => stubStore.clear(),
};

import {
  MAX_COLLAPSED_FOLDERS_PER_TARGET,
  getChangesCollapsedFolders,
  resetChangesCollapsedFoldersForTests,
  setChangesFolderCollapsed,
} from "../changes-collapsed-folders";
import { clearChangesFilters } from "../changes-filter-store";

const LOCAL = "/workspaces/personal/project";
const CLOUD = "cloud://organization/workspace";

beforeEach(() => {
  stubStore.clear();
  resetChangesCollapsedFoldersForTests();
});

describe("Changes folded folders", () => {
  it.each([LOCAL, CLOUD])("keeps %s's folds per workspace across a restart", (target) => {
    const other = target === LOCAL ? CLOUD : LOCAL;
    setChangesFolderCollapsed(target, "apps/desktop/src", true);
    expect([...getChangesCollapsedFolders(target)]).toEqual(["apps/desktop/src"]);
    expect(getChangesCollapsedFolders(other).size).toBe(0);

    resetChangesCollapsedFoldersForTests();
    expect([...getChangesCollapsedFolders(target)]).toEqual(["apps/desktop/src"]);

    setChangesFolderCollapsed(target, "apps/desktop/src", false);
    resetChangesCollapsedFoldersForTests();
    expect(getChangesCollapsedFolders(target).size).toBe(0);
  });

  it("returns a stable set until a fold changes", () => {
    const before = getChangesCollapsedFolders(LOCAL);
    expect(getChangesCollapsedFolders(LOCAL)).toBe(before);
    setChangesFolderCollapsed(LOCAL, "src", false);
    expect(getChangesCollapsedFolders(LOCAL)).toBe(before);
    setChangesFolderCollapsed(LOCAL, "src", true);
    expect(getChangesCollapsedFolders(LOCAL)).not.toBe(before);
  });

  it("bounds each workspace's folds, dropping the oldest", () => {
    for (let i = 0; i <= MAX_COLLAPSED_FOLDERS_PER_TARGET; i++)
      setChangesFolderCollapsed(LOCAL, `dir-${i}`, true);
    const folded = getChangesCollapsedFolders(LOCAL);
    expect(folded.size).toBe(MAX_COLLAPSED_FOLDERS_PER_TARGET);
    expect(folded.has("dir-0")).toBe(false);
    expect(folded.has(`dir-${MAX_COLLAPSED_FOLDERS_PER_TARGET}`)).toBe(true);
  });

  it("ignores a corrupt stored value", () => {
    stubStore.set("zeros:changes-collapsed-folders:v1", "{not json");
    expect(getChangesCollapsedFolders(LOCAL).size).toBe(0);
    stubStore.set(
      "zeros:changes-collapsed-folders:v1",
      JSON.stringify({ [LOCAL]: ["src", 4, ""], [CLOUD]: "src" }),
    );
    resetChangesCollapsedFoldersForTests();
    expect([...getChangesCollapsedFolders(LOCAL)]).toEqual(["src"]);
    expect(getChangesCollapsedFolders(CLOUD).size).toBe(0);
  });

  it("drops a removed owner's folds with its Changes filters", () => {
    setChangesFolderCollapsed(LOCAL, "src", true);
    setChangesFolderCollapsed(CLOUD, "src", true);
    clearChangesFilters([CLOUD]);
    resetChangesCollapsedFoldersForTests();
    expect(getChangesCollapsedFolders(CLOUD).size).toBe(0);
    expect(getChangesCollapsedFolders(LOCAL).has("src")).toBe(true);
  });
});
