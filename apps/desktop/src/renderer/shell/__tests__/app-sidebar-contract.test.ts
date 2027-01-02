import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { HOME_SIDEBAR_MIN_PX } from "../home-sidebar-width";

function source(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), "utf8");
}

const SIDEBAR = source("apps/desktop/src/renderer/shell/app-sidebar.tsx");
const ROW = source("apps/desktop/src/renderer/shell/sidebar-workspace-row.tsx");
const HEADER = source(
  "apps/desktop/src/renderer/shell/sidebar-repository-header.tsx",
);
const SHELL = source("apps/desktop/src/renderer/app-shell.tsx");
const FRAME = source("apps/desktop/src/renderer/shell/shell-frame.tsx");
const MODEL = source(
  "apps/desktop/src/renderer/shell/sidebar-workspace-model.ts",
);
const MENU = source("apps/desktop/src/renderer/shell/sidebar-workspace-menu.tsx");
const GROUP_HEADER = source("apps/desktop/src/renderer/shell/sidebar-group-header.tsx");
const REORDER_LIST = source("apps/desktop/src/renderer/shell/sidebar-reorder-list.tsx");

/** The literal class string assigned to a top-level `const NAME = "…"`. */
function classConstant(src: string, name: string): string {
  const match = new RegExp(`const ${name} =\\s*\\n?\\s*"([^"]*)"`).exec(src);
  if (!match) throw new Error(`${name} not found`);
  return match[1];
}

function between(src: string, start: string, end: string): string {
  const from = src.indexOf(start);
  const to = src.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`${start} … ${end} not found`);
  return src.slice(from, to);
}

describe("app shell navigation", () => {
  // Owner decision, 6 Dec 2026: a staged update is announced by the app-level toast, never by a sidebar row.
  it("leaves the staged-update prompt to the update toast", () => {
    expect(SIDEBAR).not.toContain("features/update");
  });

  // Owner decision, 6 Dec 2026: an untitled workspace's row reads "Untitled". Its number belongs to the column header.
  it("names a workspace row without its number", () => {
    expect(ROW).toContain("const label = workspaceLabel(workspace);");
    expect(between(SIDEBAR, "<PendingSidebarWorkspaceRow", "active={active}")).toContain(
      "item.pending.label ?? (item.pending.branch",
    );
    expect(source("apps/desktop/src/renderer/shared/lib/workspace-name.ts")).not.toContain(
      "distinctUntitledLabel",
    );
  });

  it("replaces the top bar with one always-mounted sidebar, absent on Home, Customize and Automations", () => {
    // Bots fills the column with its own list in its own slot, as Settings does with its nav.
    expect(SHELL).toContain(
      "<SidebarWithMachines activeFolder={activeWorkspaceFolder} hidden={settingsActive || botsActive || driveTab.open || ((sidebarCollapsed || !sidebarAvailable) && !sidebarPeeking)} />",
    );
    expect(SHELL).toContain("<BotsSidebarSlot active={botsActive} />");
    expect(SHELL).toContain("{driveTab.sidebar}");
    expect(SHELL).toContain("sidebarNavActive={settingsActive}");
    expect(SHELL).toContain('const sidebarAvailable = activeHomePageId === "drive" ? driveTab.open : activeHomePageId !== "dashboard" && activeHomePageId !== "customize" && activeHomePageId !== "automations";');
    expect(SHELL).toContain("sidebarAvailable={sidebarAvailable}");
    expect(SHELL).not.toContain("<TopBar");
    expect(SHELL).not.toContain("<HomeSidebar");
  });

  it("puts the window controls in a 38pt title bar clear of the macOS traffic lights", () => {
    const electronMain = source("apps/desktop/electron/main.ts");
    expect(electronMain).toContain('titleBarStyle: "hiddenInset"');
    // y 12 centres the lights on the title bar's 19px midline.
    expect(electronMain).toContain("trafficLightPosition: { x: 19, y: 12 }");
    expect(FRAME).toMatch(
      /data-tauri-drag-region\s*data-title-bar=""\s*className="flex h-\[var\(--title-bar-height,38px\)\] shrink-0/,
    );
    expect(SIDEBAR).toMatch(
      /<div className=\{TRAFFIC_LIGHT_RESERVE_CLS\} aria-hidden="true" \/>\s*<SidebarToggleButton collapsed=\{!docked\} unavailable=\{!sidebarAvailable\} \/>/,
    );
    expect(SIDEBAR).toContain("createPortal(");
    expect(SIDEBAR).not.toContain("useCustomWindowDrag");
    const settings = source(
      "apps/desktop/src/renderer/features/settings/settings-page.tsx",
    );
    expect(settings).not.toContain("useCustomWindowDrag");
    expect(settings).not.toContain("TRAFFIC_LIGHT_RESERVE_CLS");
    expect(settings).toMatch(/\{sidebarNav && createPortal\(/);
  });

  it("offers Home and Customize as rail destinations and Create as an action", () => {
    const RAIL = source("apps/desktop/src/renderer/shell/shell-rail.tsx");
    const home = RAIL.indexOf('label="Home"');
    const customize = RAIL.indexOf('label="Customize"');
    const create = RAIL.indexOf('label="Create workspace"');
    const workspaces = RAIL.indexOf('label="Workspaces"');
    const search = RAIL.indexOf('label="Search"');
    expect(home).toBeGreaterThan(0);
    expect(customize).toBeGreaterThan(home);
    expect(create).toBeGreaterThan(customize);
    expect(workspaces).toBeGreaterThan(create);
    expect(search).toBeGreaterThan(workspaces);
    // Create is an action: it never reads as selected.
    const createItem = RAIL.slice(create, RAIL.indexOf("</RailItem>", create));
    expect(createItem).not.toContain("selected=");
    expect(SIDEBAR).toContain("onCreate={handleCreateWorkspace}");
    expect(SIDEBAR).toContain("openDispatcher(createProject() ?? undefined)");
    expect(SIDEBAR).toContain("openNewShellTab(createProject())");
    // The sidebar keeps only the workspace list.
    expect(SIDEBAR).not.toContain("<House");
    expect(SIDEBAR).not.toContain('label="Open settings"');
    // Adding a repository lives on Create, the welcome view and the menu bar.
    expect(SIDEBAR).not.toContain("Add repository");
  });

  it("keeps the navigation keepers the top bar owned", () => {
    for (const keeper of [
      "usePruneLegacyPhantomProjects();",
      "useSyncProjectsToEngine();",
      "usePrefetchSettings(projectRepoRoots);",
      "useNativeRuntimeNotice();",
      "useWorkspaceRunActivitySync(realWorkspaces, activeFolder);",
      'dispatch({ type: "CONFIRM_WORKSPACE_TARGET", folder: activeFolder });',
    ]) {
      expect(SIDEBAR).toContain(keeper);
    }
    // Hidden on Settings: inert, and its polling resource monitor unmounted.
    // A peek leaves the title bar as it was, so it adds no monitor either.
    expect(SIDEBAR).toContain('{...(hidden ? { inert: "" } : {})}');
    expect(SIDEBAR).toContain(
      "{!hidden && !peeking && (\n              <ResourceMonitor displayOnly={cachedResourceSlot && !resourceSummary} />",
    );
  });

  it("follows resources with Go back and Go forward in the title band", () => {
    const band = between(
      SIDEBAR,
      'data-window-controls=""',
      "windowControls,\n      )}",
    );
    const resources = band.indexOf(
      "<ResourceMonitor displayOnly={cachedResourceSlot && !resourceSummary} />",
    );
    expect(resources).toBeGreaterThan(0);
    expect(band.indexOf("<SidebarHistoryButtons")).toBeGreaterThan(resources);
    // Back and Forward stay while the sidebar is collapsed; on Settings they
    // step through its pages (Shell decision 8).
    expect(band).not.toMatch(/\{!hidden && \(\s*<SidebarHistoryButtons/);
    expect(band).toMatch(/\{activePage === "settings" \? \(\s*<SettingsHistoryButtons \/>\s*\) : \(\s*<SidebarHistoryButtons/);
    const buttons = source(
      "apps/desktop/src/renderer/shell/sidebar-history-buttons.tsx",
    );
    expect(buttons).toContain('label="Go back"');
    expect(buttons).toContain('label="Go forward"');
    expect(classConstant(buttons, "HISTORY_BUTTON_CLS")).toMatch(
      /^shrink-0 text-fg3 hover:bg-nav-bg-hover hover:text-fg1 /,
    );
    // A disabled button drops pointer events, which would hand a quick second
    // click to the title band's double-click zoom.
    expect(buttons).toContain("aria-disabled={!available || undefined}");
    expect(buttons).not.toMatch(/\sdisabled=/);
  });

  it("has no archived-workspaces picker in the title band", () => {
    expect(SIDEBAR).not.toContain("ArchivedWorkspacePicker");
    expect(SIDEBAR).not.toContain("Archived workspaces");
    expect(SIDEBAR).not.toContain("Search archived workspaces");
  });
});

describe("sidebar workspace list presentations", () => {
  it("offers Repository, Status and None with independent repository and sort controls", () => {
    expect(MODEL).toMatch(
      /SIDEBAR_WORKSPACE_LIST_FILTERS[^=]*=\s*\[\s*"grouped",\s*"status",\s*"ungrouped",?\s*\]/,
    );
    expect(MENU).toContain('aria-label="Group by"');
    expect(MENU).toContain('aria-label="Sort by"');
    // Step 2: the view menu has no search; every option is a checklist or switch.
    expect(MENU).not.toContain('type="search"');
    expect(MENU).not.toContain('"Then by"');
    for (const label of ["Sub-group", "Hide empty groups", "Needs you on top", "Unread only", "Has unsent draft", "Show archived", "Compact view", "Expand child workspaces"])
      expect(MENU, label).toContain(label);
    expect(SIDEBAR).not.toContain("repositoryWorkspaceListFilter");
  });

  it("persists the folded legacy presentation once, after painting it", () => {
    expect(SIDEBAR).toContain(
      "const listFilter = sidebarWorkspaceListFilter(requestedFilter);",
    );
    expect(SIDEBAR).toMatch(
      /if \(listFilter !== requestedFilter\) \{\s*dispatch\(\{ type: "SET_WORKSPACE_LIST_FILTER", filter: listFilter \}\);/,
    );
  });

  it("leads every row with the project logo and the loader while working", () => {
    const row = between(
      ROW,
      "export function SidebarWorkspaceRow(",
      "/** Placeholder row",
    );
    expect(row).toContain("<WorkspaceProjectIcon project={project} />");
    expect(row).not.toContain("trailingAgentState");
    // Any chat's activity, where a turn parked on the user rests.
    expect(row).toContain("useAnyChatWorkingActivity");
    expect(SIDEBAR).not.toContain("mixedRepositories");
  });

  // Design workspaces keep their pen in the leading slot in both row variants,
  // so the pending → confirmed swap neither drops nor re-adds it.
  it("keeps the design marker in the leading slot of both row variants", () => {
    const confirmed = between(
      ROW,
      "export function SidebarWorkspaceRow(",
      "/** Placeholder row",
    );
    const pending = ROW.slice(
      ROW.indexOf("export function PendingSidebarWorkspaceRow("),
    );
    expect(confirmed).toMatch(/lead === "design" \? <PenTool className="size-3\.5"/);
    expect(pending).toMatch(/kind === "design" \? \(\s*<PenTool className="size-3\.5"/);
  });

  // A parent's leading slot is the toggle for its child workspaces; there is
  // no separate "N child workspaces" row.
  it("toggles child workspaces from the parent's leading slot", () => {
    expect(ROW).toContain("data-child-workspaces-toggle={workspace.id}");
    expect(ROW).toMatch(/aria-expanded=\{childrenExpanded\}/);
    expect(SIDEBAR).toContain("onToggleChildren={item.childCount ? () => toggleChildWorkspaces(item.workspace.id) : undefined}");
    expect(SIDEBAR).not.toContain("child workspaces`}</span>");
  });
});

describe("sidebar workspace rows", () => {
  it("fill the sidebar width with the shared hover and their own selected fill", () => {
    const cls = classConstant(ROW, "SIDEBAR_WORKSPACE_ROW_CLS");
    expect(cls).toMatch(/\bw-full\b/);
    expect(classConstant(ROW, "SIDEBAR_WORKSPACE_COMPACT_ROW_CLS")).toMatch(/\bh-8\b/);
    expect(cls).toContain("hover:bg-(--surface-hover)");
    // Run 7: a row focused by a click kept the selected fill after a deep link selected another row. Only keyboard
    // focus fills a row that is not selected.
    expect(cls).toContain("has-focus-visible:bg-(--surface-hover)");
    expect(cls).not.toMatch(/(^|\s)focus-within:bg-/);
    // Step 2: selected shares the sidebar's own hover fill.
    expect(cls).toContain("data-[active=true]:bg-(--surface-hover)");
    expect(cls).not.toContain("selected-bg");
    expect(cls).toMatch(/data-\[active=true\]:text-fg1\b/);
    expect(cls).toContain("has-[>button:focus-visible]:inset-ring-accent");
    expect(cls).not.toContain("has-[>button:focus-visible]:ring-[3px]");
    expect(SIDEBAR).toMatch(/<Surface\s+as="nav"\s+kind="sidebar"/);
    expect(classConstant(HEADER, "REPOSITORY_HEADER_CLS")).toMatch(/\bh-7\b/);
    const surface = source(
      "apps/desktop/src/renderer/shared/ui/layout/surface.tsx",
    );
    expect(surface).toMatch(
      /sidebar:\s*"bg-nav-bg \[--surface-hover:var\(--nav-bg-hover\)\]/,
    );
  });

  it("keep the draft pencil after the name, with Archive (a tick) over the row's end", () => {
    const row = between(
      ROW,
      "export function SidebarWorkspaceRow(",
      "/** Placeholder row",
    );
    expect(row).toMatch(
      /\{label\}<\/span>\s*\{showDraft && \([\s\S]*?<ComposerDraftIndicator \/>/,
    );
    expect(row).toMatch(/\{rowAction\}\s*<\/div>/);
    expect(row).toContain("icon: <ArchiveIcon ");
    expect(classConstant(ROW, "SIDEBAR_WORKSPACE_ACTION_OVERLAY_CLS")).toMatch(
      /group-hover\/workspace:opacity-100/,
    );
  });

  it("give a legacy plain folder its settings in the Archive slot", () => {
    const row = between(
      ROW,
      "export function SidebarWorkspaceRow(",
      "/** Placeholder row",
    );
    expect(row).toMatch(
      /!localFolder\s*\?\s*\{\s*tooltip: "Archive workspace"/,
    );
    expect(row).toMatch(
      /onOpenSettings\s*\?\s*\{\s*tooltip: "Folder settings"/,
    );
    expect(SIDEBAR).toMatch(
      /onOpenSettings=\{\s*item\.project\.isGitRepository === false/,
    );
  });

  it("keep the workspace context menu, prefetch intent and DOM hooks", () => {
    const row = between(
      ROW,
      "export function SidebarWorkspaceRow(",
      "/** Placeholder row",
    );
    expect(row).toContain("<WorkspaceContextMenu");
    for (const event of ["onPointerEnter", "onFocus"]) {
      const handler = between(row, `${event}={(event) => {`, "}}");
      expect(handler).toContain("if (!surfaceActive || !eventInsideOwnDom(event)) return;");
      expect(handler).toContain("onPrefetch(workspace);");
    }
    expect(row).toContain('data-workspace-tab="true"');
    expect(row).toContain("data-workspace-id={workspace.id}");
  });

  it("register the selected optimistic row with the reveal machinery", () => {
    expect(SIDEBAR).toMatch(
      /const activeSelectionKey\s*=\s*activeWorkspaceId \?\? activePendingCreate\?\.token \?\?/,
    );
    expect(SIDEBAR).toContain('if (activePage !== "workspace") return null;');
    expect(SIDEBAR).toContain(
      "rowRef={(node) => registerRow(selectionKey, node)}",
    );
    const pending = ROW.slice(
      ROW.indexOf("export function PendingSidebarWorkspaceRow("),
    );
    expect(pending).toContain("ref={rowRef}");
  });
});

describe("sidebar collapse and geometry", () => {
  const TOGGLE = source("apps/desktop/src/renderer/shell/sidebar-toggle.tsx");
  const PANE = source(
    "apps/desktop/src/renderer/shell/conversation/conversation-pane.tsx",
  );
  const WORKSPACE_HEADER = source(
    "apps/desktop/src/renderer/shell/conversation/workspace-header.tsx",
  );

  it("seats the panel-left toggle after the traffic lights in both states", () => {
    expect(TOGGLE).toContain('import { PanelLeft } from "lucide-react";');
    expect(TOGGLE).toMatch(
      /export const TRAFFIC_LIGHT_RESERVE_CLS = "h-full w-\[var\(--traffic-light-reserve,80px\)\] shrink-0";/,
    );
    // On the title bar's centre line with Back and Forward (17 Dec).
    expect(TOGGLE).not.toMatch(/const TOGGLE_CLS =\s*"[^"]*translate-y/);
    // One segment for both states, so the button never moves when pressed;
    // open, it spans the sidebar so Back and Forward end at its edge.
    expect(SIDEBAR).toContain("style={{ minWidth: docked ? `calc(${SHELL_RAIL_PX}px + ${sidebarWidthCss})` : 0 }}");
    expect(TOGGLE).not.toContain("CollapsedSidebarControls");
    expect(TOGGLE).toContain("aria-controls={APP_SIDEBAR_ID}");
    expect(SIDEBAR).toContain("id={APP_SIDEBAR_ID}");
  });

  it("floors the sidebar at the width its title band controls need", () => {
    const WIDTH = source("apps/desktop/src/renderer/shell/app-sidebar-width.ts");
    expect(WIDTH).toContain("live || cached ? RESOURCE_SUMMARY_MIN_PX : HOME_SIDEBAR_MIN_PX");
    expect(WIDTH).toContain("const RESOURCE_SUMMARY_MIN_PX = 280;");
    expect(HOME_SIDEBAR_MIN_PX).toBe(220);
    expect(FRAME).toContain("width: widthCss,");
    expect(SIDEBAR).toContain(
      "<ResourceMonitor displayOnly={cachedResourceSlot && !resourceSummary} />",
    );
  });

  it("opens Create beside the sidebar with no repositories or nothing chosen", () => {
    expect(SHELL).toContain('const nothingSelected = activePage === "workspace" && !activeWorkspaceFolder;');
    expect(SHELL).toMatch(
      /const nothingToShow =\s*\(showWelcome && \(activePage === "dashboard" \|\| activePage === "workspace"\)\) \|\|\s*nothingSelected;/,
    );
    // Not before the organization's Cloud list was read.
    expect(SHELL).toContain("const opensCreate = nothingToShow && !cloudListPending;");
    expect(SHELL).toContain('activePage === "create" || opensCreate');
    // The full-window welcome is gone; Create's start banners replace it.
    expect(SHELL).not.toContain("NoProjectsView");
    const CREATE = source("apps/desktop/src/renderer/shell/dispatcher/dispatcher-modal.tsx");
    expect(CREATE).toMatch(/\{!cloud\.computerMode && !selectedProject && \(\s*<CreateStartBanners/);
    expect(CREATE).toContain("!needsGitSetup && selectedProject && (");
  });

  it("leaves the window corner to the title bar, not the page", () => {
    expect(SHELL).not.toContain("collapsedControlsVisible");
    expect(SHELL).not.toContain('"mt-10"');
    const DASHBOARD = source("apps/desktop/src/renderer/features/dashboard/dashboard-page.tsx");
    expect(DASHBOARD).not.toContain("COLLAPSED_CONTROLS_RESERVE_CLS");
    expect(PANE).not.toContain("windowControlsInset");
    expect(PANE).not.toContain("data-window-controls-reserve");
    expect(WORKSPACE_HEADER).not.toContain("data-window-controls-reserve");
  });

  it("slides the sidebar column and seats the island at the rail's edge", () => {
    expect(FRAME).toContain("marginLeft: collapsed && !peeking ? `calc(-1 * ${widthCss})` : 0,");
    expect(FRAME).toContain("transition-[margin-left,visibility] duration-slow ease-move motion-reduce:transition-none");
    expect(FRAME).toContain("beginContinuousLayoutResize()");
    expect(FRAME).toMatch(/border-border1 bg-bg1 relative mr-1\.5 mb-1\.5 [^"]*rounded-panel border/);
    expect(FRAME).toContain('<div className="bg-nav-bg relative z-chrome flex w-12 shrink-0">');
    expect(FRAME).toContain('<div ref={setRail} className="flex min-w-0 flex-1" data-rail-slot="" />');
    // The rail's edge keeps the seam's faded line while a column is docked.
    expect(FRAME).toContain('<RestingSeamLine shown={!collapsed} className="inset-y-0 right-0" />');
    // A closed peek drops back without sliding the island in again.
    expect(FRAME).toContain("!resizing && animates && !leavingPeek &&");
    expect(FRAME).not.toContain('"ml-1.5"');
    expect(FRAME).toContain("setHomeSidebarWidth(HOME_SIDEBAR_DEFAULT_PX);");
    expect(source("styles/zeros-tokens.css")).toContain("--radius-panel: 10px;");
  });

  it("uses 32px rows and 2px gaps on one 16px icon column, with a quiet section header", () => {
    const entry = classConstant(SIDEBAR, "SIDEBAR_ENTRY_CLS");
    // 8px list inset + 8px padding and no border put every icon at 16px.
    for (const cls of ["h-8", "px-2", "gap-2", "border-0", "data-[state=active]:bg-selected-bg", "[&>svg]:text-fg3"]) {
      expect(entry.split(/\s+/), cls).toContain(cls);
    }
    // Every header (section, group, sub-group, repository) is one 28px row.
    expect(classConstant(HEADER, "REPOSITORY_HEADER_CLS")).toMatch(/\bh-7\b/);
    expect(classConstant(GROUP_HEADER, "SIDEBAR_GROUP_HEADER_CLS")).toMatch(/\bh-7\b/);
    expect(classConstant(REORDER_LIST, "LIST_CLS")).toMatch(/\bflex flex-col gap-0\.5\b/);
    expect(SIDEBAR).toContain('className="flex flex-col gap-0.5 empty:hidden"');
    expect(SIDEBAR).toContain("label={section.label}");
    expect(SIDEBAR).toContain("setSidebarSectionCollapsed(id, !section.concealed && !collapsed)");
    expect(SIDEBAR).toContain('level="section"');
    const header = classConstant(GROUP_HEADER, "SIDEBAR_GROUP_HEADER_CLS").split(/\s+/);
    for (const cls of ["text-3xxs", "leading-4", "font-medium", "hover:bg-(--surface-hover)"]) expect(header, cls).toContain(cls);
    expect(GROUP_HEADER).toContain('section: "pl-2 text-fg3"');
    // The scroller's 4px top inset keeps the first header's focus ring whole.
    expect(SIDEBAR).toContain('"min-h-0 flex-1 overflow-y-auto px-2 pt-1 pb-2",');
  });
});

describe("sidebar typography and colour", () => {
  it("sets every row label at 13px and every header at 12px", () => {
    for (const cls of [
      classConstant(SIDEBAR, "SIDEBAR_ENTRY_CLS"),
      classConstant(ROW, "SIDEBAR_WORKSPACE_ROW_CLS"),
    ]) {
      expect(cls).toMatch(/\btext-xs\b/);
      expect(cls).not.toMatch(/\btext-sm\b/);
    }
    for (const cls of [
      classConstant(HEADER, "REPOSITORY_HEADER_CLS"),
      classConstant(GROUP_HEADER, "SIDEBAR_GROUP_HEADER_CLS"),
    ]) expect(cls).toMatch(/\btext-3xxs\b/);
  });

  it("keeps repository names and workspace glyphs on fg2", () => {
    const header = classConstant(HEADER, "REPOSITORY_HEADER_CLS");
    expect(header).toMatch(/\btext-fg2\b/);
    // Hover lifts the name with the whole row's fill; at rest it is fg2.
    expect(header.split(/\s+/)).toContain("hover:text-fg1");
    expect(header.split(/\s+/)).not.toContain("text-fg1");
    expect(header).not.toContain("has-[:focus-visible]:bg-");
    // An open repository page fills its header like a selected row.
    expect(header.split(/\s+/)).toContain("data-[active=true]:bg-(--surface-hover)");
    expect(classConstant(ROW, "GLYPH_BOX_CLS")).toMatch(/\btext-fg2\b/);
  });

  it("presents device Personal as Local in a full-width nav row", () => {
    const switcher = source(
      "apps/desktop/src/renderer/features/team/organization-switcher.tsx",
    );
    expect(switcher).toContain(
      'export const LOCAL_ORGANIZATION_LABEL = "Local";',
    );
    expect(
      source("apps/desktop/src/renderer/features/team/organization-icon.tsx"),
    ).toContain("<LaptopMinimal strokeWidth={1.5} />");
    // Step 2: 32px tall, only as wide as the name and its arrow.
    expect(switcher).toMatch(/\bh-8 w-fit max-w-full min-w-0\b/);
    expect(switcher).toContain(
      '<span className="min-w-0 truncate text-left">{label}</span>',
    );
    expect(switcher).toContain(
      '<ChevronDown className="size-3!" strokeWidth={1.5} />',
    );
    expect(switcher).not.toContain("ExternalLink");
    // Create organization, Manage and Upgrade to Pro open the web dashboard.
    expect(
      switcher.match(/<ArrowUpRight className="text-fg3 ml-auto" \/>/g),
    ).toHaveLength(3);
  });
});

describe("sidebar repository headers", () => {
  it("keep the logo and put the arrow at the right end, after the actions", () => {
    expect(HEADER).not.toMatch(/group-hover\/repo:invisible/);
    expect(HEADER).toContain("<RepositoryIcon project={project} name={name} className={REPOSITORY_ICON_CHIP_CLS} />");
    const arrow = HEADER.indexOf("data-sidebar-header-arrow");
    expect(arrow).toBeGreaterThan(HEADER.indexOf("aria-label={`Create workspace in ${name}`}"));
    expect(HEADER).toContain("<ChevronDown");
    expect(HEADER).toContain("<ChevronRight");
    expect(HEADER).toContain("aria-expanded={!collapsed}");
    expect(HEADER).toContain('<span className="text-fg3 shrink-0 font-normal tabular-nums">{count}</span>');
    // The placeholder initial and the icon dialog follow the name the header shows.
    expect(HEADER).toContain("<RepositoryIcon project={project} name={name}");
    expect(HEADER).toMatch(/<RepositoryIconDialog\s+project=\{project\}\s+name=\{name\}/);
  });

  it("reveal settings, ⋯ and + before the arrow on hover or while the menu is open", () => {
    // Overlaid on a fade instead of toggling display, so the name never
    // re-truncates under the pointer; the fade stays click-through.
    expect(classConstant(HEADER, "REPOSITORY_HOVER_ACTIONS_CLS")).toMatch(
      /^pointer-events-none absolute inset-y-0 right-full\b[^"]*\bopacity-0\b/,
    );
    expect(HEADER).toMatch(
      /menuOpen\s*\?\s*"opacity-100 \[&_button\]:pointer-events-auto"\s*:\s*"group-hover\/repo:opacity-100 group-hover\/repo:\[&_button\]:pointer-events-auto group-has-focus-visible\/repo:opacity-100 group-has-focus-visible\/repo:\[&_button\]:pointer-events-auto"/,
    );
    expect(HEADER).not.toContain("hidden group-hover/repo:flex");
    const actions = HEADER.slice(HEADER.indexOf("REPOSITORY_HOVER_ACTIONS_CLS,"));
    const plus = actions.indexOf(
      "aria-label={`Create workspace in ${name}`}",
    );
    const menuEnd = actions.indexOf("</DropdownMenu>");
    expect(plus).toBeGreaterThan(menuEnd);
  });

  it("offer the requested repository actions and no Hide repository", () => {
    const menu = between(
      HEADER,
      "<DropdownMenuContent",
      "</DropdownMenuContent>",
    );
    const labels = [...menu.matchAll(/<span>([^<]+)<\/span>/g)].map(
      (match) => match[1],
    );
    expect(labels).toEqual([
      "Create workspace",
      "Create from…",
      "Configuration",
      "Remove repository",
    ]);
    expect(HEADER).not.toMatch(/Hide repository/);
    expect(menu).toContain("requestCreateFromSource(project.id);");
    expect(menu).toContain('variant="destructive"');
    expect(menu).not.toContain("text-red-text");
  });

  it("share the Paths section's removal flow instead of duplicating it", () => {
    expect(HEADER).toContain(
      'import { RemoveRepositoryDialog } from "../features/repositories/repositories-panel";',
    );
    const panel = source(
      "apps/desktop/src/renderer/features/repositories/repositories-panel.tsx",
    );
    expect(panel).toContain("export function RemoveRepositoryDialog(");
    expect(panel).toContain("forgetRepositoryCollapsed(project.id);");
  });
});

describe("sidebar styles stay with their components", () => {
  // RULES.md: no feature styling in a global stylesheet; shared keyframes may.
  it("keeps the Working shimmer beside the row status, on the shared keyframes", () => {
    const global = source("styles/global/animations.css");
    const local = source("apps/desktop/src/renderer/shell/sidebar-workspace-status.css");
    expect(global).not.toContain(".zeros-working-shimmer");
    expect(global).toContain("@keyframes zeros-gibberish-thinking");
    expect(local).toContain(".zeros-working-shimmer");
    expect(local).toContain("animation: zeros-gibberish-thinking 2s linear infinite;");
    expect(local).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.zeros-working-shimmer/);
    expect(source("apps/desktop/src/renderer/shell/sidebar-workspace-row-meta.tsx")).toContain('import "./sidebar-workspace-status.css";');
  });
});

describe("sidebar pointer ownership", () => {
  // The arrow and its wrapper sit over the full-row toggle; only the actions
  // may take clicks there, or the arrow stops toggling.
  it("leaves header right ends pointer-transparent except their actions", () => {
    expect(GROUP_HEADER).toContain('<span className="pointer-events-none relative flex shrink-0 items-center gap-0.5">');
    expect(GROUP_HEADER).toContain('<span className="pointer-events-auto contents">{actions}</span>');
    expect(HEADER).toContain('<div className="pointer-events-none relative flex shrink-0 items-center">');
  });

  // Compact keeps hover's Archive slot clear behind its PR controls.
  it("reserves Archive's slot after Compact PR controls", () => {
    expect(ROW).toContain('const COMPACT_PR_END_CLS = "inline-flex min-w-5 shrink-0 items-center justify-end";');
    expect(ROW).toContain('<span className={compact && pulls.length > 0 ? COMPACT_PR_END_CLS : "contents"}>');
  });
});

describe("sidebar row lead semantics", () => {
  // A parent's lead sits inside its child toggle, whose own label names the
  // toggle; the loader or dot it carries is announced beside it instead.
  it("announces a parent row's loader or dot outside its child toggle", () => {
    // One list-level region, always mounted, keyed by workspace id, so a row
    // remounting in another Status sub-group cannot lose the announcement.
    expect(ROW).not.toContain("leadAnnouncement");
    expect(SIDEBAR).toContain('<div className="sr-only" role="status" aria-live="polite" data-sidebar-status-announcer="">');
    expect(SIDEBAR).toContain("const statusAnnouncement = useSidebarStatusAnnouncement(announcedRows);");
  });
});
