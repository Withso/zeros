import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { AutomationsIcon } from "../../shared/ui/automations-icon";
import { parseShellTabs, serializeShellTabs } from "../shell-tabs-model";
import { resolveSidebarDestination } from "../sidebar-navigation-history";

it("restores an Automations tab and reopens the page from history", () => {
  const layout = { sidebarCollapsed: false, workbenchCollapsed: false, conversationRatio: null };
  const state = { tabs: [{ id: "t1", destination: { kind: "automations" as const }, layout }], activeId: "t1" };
  expect(parseShellTabs(serializeShellTabs(state))).toEqual(state);
  expect(resolveSidebarDestination({ kind: "automations" }, { projects: [], workspaces: [], pendingCreates: [] }))
    .toEqual({ kind: "page", page: "automations" });
});

it("draws the glyph in the current colour, its dots half as heavy again", () => {
  const svg = renderToStaticMarkup(createElement(AutomationsIcon, { className: "size-4" }));
  expect(svg).toContain('stroke="currentColor"');
  expect(svg).toContain('class="size-4"');
  expect(svg.match(/stroke-width="[\d.]+"/g)).toEqual(['stroke-width="1.5"', 'stroke-width="2.25"']);
});
