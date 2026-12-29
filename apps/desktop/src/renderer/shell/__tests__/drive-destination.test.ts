import { describe, expect, it } from "vitest";

import { parseShellTabs, serializeShellTabs } from "../shell-tabs-model";
import { resolveSidebarDestination } from "../sidebar-navigation-history";

describe("Drive destination", () => {
  it("restores a Drive tab and reopens the Drive page from history", () => {
    const layout = { sidebarCollapsed: false, workbenchCollapsed: false, conversationRatio: null };
    const saved = serializeShellTabs({ tabs: [{ id: "t1", destination: { kind: "drive" }, layout }], activeId: "t1" });
    expect(parseShellTabs(saved)).toEqual({ tabs: [{ id: "t1", destination: { kind: "drive" }, layout }], activeId: "t1" });
    expect(resolveSidebarDestination({ kind: "drive" }, { projects: [], workspaces: [], pendingCreates: [] }))
      .toEqual({ kind: "page", page: "drive" });
  });
});
