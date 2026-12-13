// ============================================
// COMPONENT: ShellTabStrip
// PURPOSE: The title bar's workspace tabs: one per open destination, each with
//          a state mark, its own layout, close, reorder and overflow.
// USED IN: ShellFrame's title bar (shell-frame.tsx)
// ============================================
//
//   [● ● ●][▯] [←][→] │ [◌ fix-login ×][• api ][⌂ Home ] +3  [+]
//
// Tabs are 26px tall and 184px wide, shrinking to 120px; past that the rest go
// behind a count button. The active tab always stays in view. The state mark
// replaces the tab's icon: the agent loader while it works, a status dot when
// it needs input, failed or finished unread. The empty strip drags the window.

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Blocks, FolderGit2, House, Plus, Settings, X, type LucideIcon } from "lucide-react";

import { AgentActivityIndicator } from "../features/agent/agent-activity-indicator";
import { useAnyChatUnread } from "../features/agent/chat-unread";
import { useAnyChatAwaitingKind, useAnyChatWorkingActivity } from "../features/agent/sessions-store";
import type { Workspace } from "../platform/git";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { setupFailureShown, useSetupFailureAcknowledged } from "../state/setup-failure-acknowledgements";
import { useWorkspaceStore } from "../state/store";
import { useProjects } from "../state/use-projects";
import { findWorkspaceForFolder } from "../state/workspace-resolution";
import { cn } from "../shared/ui/cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../shared/ui/primitives/dropdown-menu";
import { IconButton } from "../shared/ui/primitives/icon-button";
import { Tooltip } from "../shared/ui/primitives/tooltip";
import { isEditableHotkeyTarget } from "./editable-target";
import { useCloudLiveTurn } from "./sidebar-cloud-live";
import { useCloudWorkspaceStatus } from "./sidebar-cloud-mark";
import { SidebarPlacementIcon, sidebarRowStatus, sidebarStatusDot } from "./sidebar-workspace-row-meta";
import type { ShellTab } from "./shell-tabs-model";
import {
  closeActiveShellTab,
  closeShellTabById,
  moveShellTabTo,
  openNewShellTab,
  showAdjacentShellTab,
  showShellTab,
  useShellTabs,
  useShellTabsWorkspaces,
} from "./shell-tabs-store";
import { sidebarChatIdsByWorkspace } from "./use-sidebar-workspace-signals";
import { workspaceLabel } from "./workspace-tabs";
import { workbenchTerminalTarget } from "./terminal/terminal-hotkeys";

const TAB_MAX_PX = 184;
const TAB_MIN_PX = 120;
const TAB_GAP_PX = 2;
/** The + button and the count button, with their gaps. */
const STRIP_CONTROLS_PX = 64;
/** Travel before a press on a tab becomes a reorder drag. */
const DRAG_THRESHOLD_PX = 4;

const TAB_CLS =
  "group/tab relative flex h-[26px] min-w-0 shrink items-center gap-1.5 rounded-md pr-1 pl-2 text-xs leading-4 font-medium text-fg3 outline-none transition-colors duration-fast ease-out focus-visible:ring-1 focus-visible:ring-accent data-[state=inactive]:hover:bg-nav-bg-hover data-[state=inactive]:hover:text-fg2 data-[state=active]:bg-bg2 data-[state=active]:text-fg1";
const TAB_CLOSE_CLS =
  "size-[18px] shrink-0 rounded-sm text-fg3 opacity-0 hover:bg-bg4 hover:text-fg1 group-hover/tab:opacity-100 group-data-[state=active]/tab:opacity-100 focus-visible:opacity-100";
const STRIP_BUTTON_CLS = "shrink-0 text-fg3 hover:bg-nav-bg-hover hover:text-fg1";
const STATUS_DOT_BASE_CLS = "size-1.5 rounded-full";

const PAGE_TABS: Record<"dashboard" | "customize" | "create" | "settings", { label: string; icon: LucideIcon }> = {
  dashboard: { label: "Home", icon: House },
  customize: { label: "Customize", icon: Blocks },
  create: { label: "New tab", icon: Plus },
  settings: { label: "Settings", icon: Settings },
};

function useShellTabHotkeys(): void {
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')) return;
      // ⌃Tab / ⌃⇧Tab cycle tabs, as in a browser.
      if (event.ctrlKey && !event.metaKey && !event.altKey && event.key === "Tab") {
        if (showAdjacentShellTab(event.shiftKey ? -1 : 1)) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      // ⌘W closes the tab; ⇧⌘W (the menu bar) closes the window. In a workbench
      // terminal, the terminal panel closes that terminal instead.
      if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.code === "KeyW") {
        if (target && isEditableHotkeyTarget(target) && target.closest("[data-zeros-native-overlay]")) return;
        if (workbenchTerminalTarget(target)) return;
        event.preventDefault();
        event.stopPropagation();
        closeActiveShellTab();
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, []);
}

/** ⌘1–⌘8 open tabs 1–8 and ⌘9 the last, whichever slot a tab shows in. */
function shellTabNumber(index: number, count: number): number | null {
  if (index < 0) return null;
  if (index === count - 1) return index < 8 ? index + 1 : 9;
  return index < 8 ? index + 1 : null;
}

function tabRepositoryProjectId(tab: ShellTab): string | null {
  return tab.destination.kind === "repo" ? tab.destination.projectId : null;
}

export function ShellTabStrip() {
  useShellTabHotkeys();
  const { tabs, activeId } = useShellTabs();
  const workspaces = useShellTabsWorkspaces();
  const { projects } = useProjects();
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = stripRef.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(node);
    setWidth(node.getBoundingClientRect().width);
    return () => observer.disconnect();
  }, []);

  // How many tabs fit at their 120px floor; the rest go behind the count.
  const fit = width > 0
    ? Math.max(1, Math.floor((width - STRIP_CONTROLS_PX + TAB_GAP_PX) / (TAB_MIN_PX + TAB_GAP_PX)))
    : tabs.length;
  const shown = useMemo(() => {
    if (tabs.length <= fit) return tabs;
    const head = tabs.slice(0, fit);
    const activeIndex = tabs.findIndex((tab) => tab.id === activeId);
    if (activeIndex >= fit) head[fit - 1] = tabs[activeIndex];
    return head;
  }, [tabs, fit, activeId]);
  const hidden = tabs.filter((tab) => !shown.includes(tab));

  const activeTab = tabs.find((tab) => tab.id === activeId);
  const currentProjectId = useWorkspaceStore((state) =>
    state.activePage === "create" ? state.createWorkspaceProjectId : null);
  const newTab = () => openNewShellTab(currentProjectId ?? (activeTab ? tabRepositoryProjectId(activeTab) : null));

  // Pointer reorder: the drop lands where the pointer crosses a neighbour's middle.
  const drag = useRef<{ id: string; startX: number; moved: boolean } | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>, id: string) => {
    if (event.button !== 0 || (event.target as Element).closest("button")) return;
    drag.current = { id, startX: event.clientX, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  }, []);
  const endDrag = useCallback(() => {
    drag.current = null;
    setDragging(null);
  }, []);
  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current) return;
    // The button came up where no pointerup reached the tab.
    if ((event.buttons & 1) === 0) {
      endDrag();
      return;
    }
    if (!current.moved && Math.abs(event.clientX - current.startX) < DRAG_THRESHOLD_PX) return;
    current.moved = true;
    setDragging(current.id);
    const strip = stripRef.current;
    if (!strip) return;
    const nodes = [...strip.querySelectorAll<HTMLElement>("[data-shell-tab-id]")];
    let index = 0;
    for (const node of nodes) {
      const box = node.getBoundingClientRect();
      if (event.clientX > box.left + box.width / 2 && node.dataset.shellTabId !== current.id) index += 1;
    }
    const target = nodes[Math.min(index, nodes.length - 1)]?.dataset.shellTabId;
    // The last slot can hold the active tab from the hidden part: a drop there
    // lands at the end of the visible tabs, not at that tab's real place.
    if (target) moveShellTabTo(current.id, Math.min(tabs.findIndex((tab) => tab.id === target), nodes.length - 1));
  }, [tabs, endDrag]);
  const onPointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>, id: string) => {
    const current = drag.current;
    endDrag();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (current && !current.moved && current.id === id && id !== activeId) showShellTab(id);
  }, [activeId, endDrag]);

  // Arrow keys move between tabs; selection follows focus.
  const onTabListKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const at = shown.findIndex((tab) => tab.id === activeId);
    const to = event.key === "ArrowRight" ? at + 1
      : event.key === "ArrowLeft" ? at - 1
        : event.key === "Home" ? 0
          : event.key === "End" ? shown.length - 1
            : null;
    if (to === null || shown.length === 0) return;
    event.preventDefault();
    const next = shown[(to + shown.length) % shown.length];
    if (next.id !== activeId) showShellTab(next.id);
    requestAnimationFrame(() => {
      stripRef.current?.querySelector<HTMLElement>(`[data-shell-tab-id="${CSS.escape(next.id)}"]`)?.focus();
    });
  }, [shown, activeId]);

  return (
    <div
      ref={stripRef}
      data-tauri-drag-region
      data-shell-tab-strip=""
      className="flex h-full min-w-0 flex-1 items-center gap-0.5 pr-2"
    >
      <div role="tablist" aria-label="Workspace tabs" className="flex h-full min-w-0 items-center gap-0.5" data-tauri-drag-region onKeyDown={onTabListKeyDown}>
        {shown.map((tab) => (
          <ShellTabItem
            key={tab.id}
            tab={tab}
            number={shellTabNumber(tabs.indexOf(tab), tabs.length)}
            active={tab.id === activeId}
            dragging={dragging === tab.id}
            workspaces={workspaces}
            projectName={tab.destination.kind === "repo"
              ? projects.find((project) => project.id === tabRepositoryProjectId(tab))?.name ?? null
              : null}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onDragEnd={endDrag}
          />
        ))}
      </div>
      {hidden.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton
              type="button"
              size="dense"
              label={`${hidden.length} more tabs`}
              className={cn(STRIP_BUTTON_CLS, "w-auto px-1.5 text-xs font-medium tabular-nums")}
              data-shell-tab-overflow=""
            >
              +{hidden.length}
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-60">
            <DropdownMenuRadioGroup value={activeId ?? ""} onValueChange={showShellTab}>
              {tabs.map((tab) => (
                <DropdownMenuRadioItem key={tab.id} value={tab.id}>
                  <span className="truncate">{tabTitle(tab, workspaces, projects.find((project) => project.id === tabRepositoryProjectId(tab))?.name ?? null)}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <Tooltip label="New tab" side="bottom">
        <IconButton
          type="button"
          size="dense"
          label="New tab"
          aria-keyshortcuts="Meta+N"
          className={STRIP_BUTTON_CLS}
          onClick={newTab}
        >
          <Plus strokeWidth={1.75} />
        </IconButton>
      </Tooltip>
    </div>
  );
}

function tabWorkspace(tab: ShellTab, workspaces: readonly Workspace[]): Workspace | null {
  return tab.destination.kind === "workspace" ? findWorkspaceForFolder(tab.destination.folder, workspaces) : null;
}

function tabTitle(tab: ShellTab, workspaces: readonly Workspace[], projectName: string | null): string {
  const destination = tab.destination;
  if (destination.kind === "workspace") {
    const workspace = tabWorkspace(tab, workspaces);
    return workspace ? workspaceLabel(workspace) : destination.folder.split(/[\\/]/).pop() || "Workspace";
  }
  if (destination.kind === "repo") return projectName ?? "Repository";
  return PAGE_TABS[destination.kind].label;
}

const ShellTabItem = memo(function ShellTabItem({
  tab,
  number,
  active,
  dragging,
  workspaces,
  projectName,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onDragEnd,
}: {
  tab: ShellTab;
  number: number | null;
  active: boolean;
  dragging: boolean;
  workspaces: readonly Workspace[];
  projectName: string | null;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>, id: string) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLDivElement>, id: string) => void;
  onDragEnd: () => void;
}) {
  const workspace = tabWorkspace(tab, workspaces);
  const title = tabTitle(tab, workspaces, projectName);
  const destination = tab.destination;
  return (
    <div
      role="tab"
      tabIndex={active ? 0 : -1}
      aria-selected={active}
      aria-keyshortcuts={number ? `Meta+${number}` : undefined}
      data-state={active ? "active" : "inactive"}
      data-shell-tab-id={tab.id}
      data-dragging={dragging || undefined}
      className={cn(TAB_CLS, dragging && "cursor-grabbing")}
      style={{ flexBasis: TAB_MAX_PX, minWidth: TAB_MIN_PX }}
      onPointerDown={(event) => onPointerDown(event, tab.id)}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => onPointerUp(event, tab.id)}
      onPointerCancel={onDragEnd}
      onAuxClick={(event) => {
        if (event.button === 1) closeShellTabById(tab.id);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          showShellTab(tab.id);
        }
      }}
      title={title}
    >
      <span className="text-fg3 flex size-3.5 shrink-0 items-center justify-center" aria-hidden={destination.kind !== "workspace" || undefined}>
        {destination.kind === "workspace" ? (
          <WorkspaceTabMark workspace={workspace} folder={destination.folder} />
        ) : destination.kind === "repo" ? (
          <FolderGit2 className="size-3.5" strokeWidth={1.5} />
        ) : (
          (() => {
            const Icon = PAGE_TABS[destination.kind].icon;
            return <Icon className="size-3.5" strokeWidth={1.5} />;
          })()
        )}
      </span>
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <IconButton
        type="button"
        size="compact"
        label={`Close ${title}`}
        className={TAB_CLOSE_CLS}
        tabIndex={-1}
        onClick={(event) => {
          event.stopPropagation();
          closeShellTabById(tab.id);
        }}
      >
        <X strokeWidth={1.75} />
      </IconButton>
    </div>
  );
});

/** The tab's state mark: the agent loader, a status dot, else where it runs. */
function WorkspaceTabMark({ workspace, folder }: { workspace: Workspace | null; folder: string }) {
  const chats = useWorkspaceStore((state) => state.chats);
  const chatIds = useMemo(
    () => (workspace ? sidebarChatIdsByWorkspace(chats, [workspace]).get(workspace.id) ?? [] : []),
    [chats, workspace],
  );
  const cloud = isCloudWorkspace(folder);
  const liveTurn = useCloudLiveTurn(folder);
  const activity = useAnyChatWorkingActivity(chatIds) ?? (liveTurn === "working" ? "running" : null);
  const awaiting = useAnyChatAwaitingKind(chatIds) ?? (liveTurn === "waiting" ? "input" : null);
  const unread = useAnyChatUnread(chatIds);
  const setupAcknowledged = useSetupFailureAcknowledged(workspace?.id ?? "");
  const cloudStatus = useCloudWorkspaceStatus(cloud ? folder : null);
  const status = sidebarRowStatus({
    archiving: false,
    setupFailed: workspace ? setupFailureShown(workspace, setupAcknowledged) : false,
    cloudStatus,
    awaiting,
    working: activity !== null,
    unread,
  });
  const dot = sidebarStatusDot(status);
  if (status?.tone === "working" && activity) return <AgentActivityIndicator activity={activity} />;
  if (dot) return <span className={cn(STATUS_DOT_BASE_CLS, dot)} role="img" aria-label={status?.label} data-shell-tab-mark="status" />;
  return <SidebarPlacementIcon cloud={cloud} cloudStatus={cloudStatus} />;
}
