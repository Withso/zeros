import { beforeEach, describe, expect, it } from "vitest";

import {
  armFreshWorkspaceChangesSwitch,
  disarmFreshWorkspaceChangesSwitch,
  freshWorkspaceChangesSwitchTarget,
  resetFreshWorkspaceChangesSwitchForTests,
} from "../fresh-workspace";
import { defaultTabs, type WorkbenchTab } from "../tab-model";

const SCOPE = "/repo/.zeros/worktrees/fresh";

function fresh() {
  const slice = defaultTabs();
  const changesId = slice.tabs.find((tab) => tab.type === "changes")!.id;
  return { tabs: slice.tabs, activeId: slice.activeId, changesId };
}

describe("fresh workspace switch to Changes", () => {
  beforeEach(() => resetFreshWorkspaceChangesSwitchForTests());

  it("switches an untouched fresh workspace to Changes once when its first change appears", () => {
    const { tabs, activeId, changesId } = fresh();
    armFreshWorkspaceChangesSwitch(SCOPE);
    expect(freshWorkspaceChangesSwitchTarget({ scope: SCOPE, tabs, activeId, changeCount: 0 })).toBeNull();
    expect(freshWorkspaceChangesSwitchTarget({ scope: SCOPE, tabs, activeId, changeCount: 1 })).toBe(changesId);
    expect(freshWorkspaceChangesSwitchTarget({ scope: SCOPE, tabs, activeId, changeCount: 2 })).toBeNull();
  });

  it("never switches a workspace that was not created in this session", () => {
    const { tabs, activeId } = fresh();
    expect(freshWorkspaceChangesSwitchTarget({ scope: SCOPE, tabs, activeId, changeCount: 3 })).toBeNull();
  });

  it("never switches after the side panel was touched", () => {
    const { tabs, activeId } = fresh();
    armFreshWorkspaceChangesSwitch(SCOPE);
    disarmFreshWorkspaceChangesSwitch(SCOPE);
    expect(freshWorkspaceChangesSwitchTarget({ scope: SCOPE, tabs, activeId, changeCount: 1 })).toBeNull();
  });

  it("never switches after another tab was picked, even if the user returns to Open file", () => {
    const { tabs, activeId, changesId } = fresh();
    const setupId = tabs.find((tab) => tab.type === "terminal")!.id;
    armFreshWorkspaceChangesSwitch(SCOPE);
    expect(freshWorkspaceChangesSwitchTarget({ scope: SCOPE, tabs, activeId: setupId, changeCount: 0 })).toBeNull();
    expect(freshWorkspaceChangesSwitchTarget({ scope: SCOPE, tabs, activeId, changeCount: 1 })).toBeNull();
    expect(changesId).not.toBe(activeId);
  });

  it("never switches after a file opened in the home tab", () => {
    const { tabs, activeId } = fresh();
    armFreshWorkspaceChangesSwitch(SCOPE);
    const opened: WorkbenchTab[] = tabs.map((tab) =>
      tab.id === activeId ? { ...tab, title: "a.ts", filePath: "a.ts" } : tab,
    );
    expect(freshWorkspaceChangesSwitchTarget({ scope: SCOPE, tabs: opened, activeId, changeCount: 1 })).toBeNull();
    expect(freshWorkspaceChangesSwitchTarget({ scope: SCOPE, tabs, activeId, changeCount: 1 })).toBeNull();
  });

  it("keeps each workspace's switch separate", () => {
    const { tabs, activeId, changesId } = fresh();
    armFreshWorkspaceChangesSwitch(SCOPE);
    armFreshWorkspaceChangesSwitch("/repo/other");
    disarmFreshWorkspaceChangesSwitch("/repo/other");
    expect(freshWorkspaceChangesSwitchTarget({ scope: SCOPE, tabs, activeId, changeCount: 1 })).toBe(changesId);
  });
});
