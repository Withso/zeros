import { describe, expect, it } from "vitest";

import { parseShellTabs, serializeShellTabs } from "../shell-tabs-model";
import { resolveSidebarDestination } from "../sidebar-navigation-history";

describe("Bots destination", () => {
  it("restores a Bots tab and reopens the Bots page from history", () => {
    const layout = { sidebarCollapsed: false, workbenchCollapsed: false, conversationRatio: null };
    const saved = serializeShellTabs({ tabs: [{ id: "t1", destination: { kind: "bots" }, layout }], activeId: "t1" });
    expect(parseShellTabs(saved)).toEqual({ tabs: [{ id: "t1", destination: { kind: "bots" }, layout }], activeId: "t1" });
    expect(resolveSidebarDestination({ kind: "bots" }, { projects: [], workspaces: [], pendingCreates: [] }))
      .toEqual({ kind: "page", page: "bots" });
  });
});
