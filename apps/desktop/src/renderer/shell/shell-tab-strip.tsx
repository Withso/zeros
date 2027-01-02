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
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Bot, HardDrive, Check, ChevronDown, FolderGit2, House, Plus, Server, Settings, X, type LucideIcon } from "lucide-react";
import { AutomationsIcon } from "../shared/ui/automations-icon";
import { CustomizeIcon } from "../shared/ui/customize-icon";

import { AgentActivityIndicator } from "../features/agent/agent-activity-indicator";
import { useShellPageAccess } from "./use-shell-page";
import { BotAvatar } from "../features/bots/avatar";
import { useShownBot } from "../features/bots/use-shown-bot";
import { useAnyChatUnread, useRemoteWorkspaceUnread } from "../features/agent/chat-unread";
import { useAnyChatAwaitingKind, useAnyChatCloudSendInFlight, useAnyChatFinished, useAnyChatWorkingActivity } from "../features/agent/sessions-store";
import type { BotSummary } from "../platform/cloud-bots";
import type { Workspace } from "../platform/git";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { setupFailureShown, useSetupFailureAcknowledged } from "../state/setup-failure-acknowledgements";
import { useShortcutAriaKeys } from "../state/shortcuts";
import { useWorkspaceStore } from "../state/store";
import { isRemoteDestinationValue } from "../state/remote-destination";
import { remoteRowIsUnnamed, useProjects, useWorkspaceRowsFor } from "../state/use-projects";
import { findWorkspaceForFolder } from "../state/workspace-resolution";
import { cn } from "../shared/ui/cn";
import { ActivityScope } from "../shared/ui/loading/activity-scope";
import { prefersReducedMotion } from "../shared/ui/motion/soft-motion";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../shared/ui/primitives/dropdown-menu";
import { IconButton } from "../shared/ui/primitives/icon-button";
import { Tooltip } from "../shared/ui/primitives/tooltip";
import { useCloudLiveTurn } from "./sidebar-cloud-live";
import { useRemoteActivity } from "../features/remote-hosts/remote-activity";
import { useRemoteUnnamedLabel } from "../features/remote-hosts/remote-computer-expired";
import { useCloudWorkspaceAsleep, useCloudWorkspaceStatus } from "./sidebar-cloud-mark";
import { SidebarPlacementIcon, sidebarRowStatus, sidebarStatusDot, sidebarStatusText } from "./sidebar-workspace-row-meta";
import { useStatusNoteOf } from "../features/agent/chat-status-note";
import { useShellTabHotkeys } from "./shell-tab-hotkeys";
import type { ShellTab } from "./shell-tabs-model";
import {
  closeShellTabById,
  moveShellTabTo,
  openNewShellTab,
  showShellTab,
  useShellTabs,
  useShellTabsWorkspaces,
} from "./shell-tabs-store";
import { sidebarChatIdsByWorkspace } from "./use-sidebar-workspace-signals";
import { workspaceLabel } from "./workspace-tabs";
import { useRunFailureShown } from "./terminal/run-failure-store";
import { tabSlideOffsets } from "./shell-tab-motion";

const TAB_MAX_PX = 184;
const TAB_MIN_PX = 120;
const TAB_GAP_PX = 2;
/** The + button and the count button, with their gaps. */
const STRIP_CONTROLS_PX = 64;
/** Travel before a press on a tab becomes a reorder drag. */
const DRAG_THRESHOLD_PX = 4;
/** Shell-Anatomy motion: a new tab grows in and a closed tab's neighbours
 * close the gap (--duration-slow, --ease-move); a reorder slides the others
 * over (--duration-base). Web Animations take numbers, so these mirror the
 * motion tokens in styles/zeros-tokens.css. */
const TAB_MOVE_MS = 200;
const TAB_REORDER_MS = 150;
const TAB_EASE_MOVE = "cubic-bezier(0.4, 0, 0.2, 1)";

/** Tags the strip's own animations so a later change can settle them. */
const TAB_MOTION_ID = "shell-tab-motion";

/** Each shown tab's left edge against the list, with no motion running. */
function measureTabs(node: HTMLElement): Map<string, number> {
  const origin = node.getBoundingClientRect().left;
  const positions = new Map<string, number>();
  for (const element of node.querySelectorAll<HTMLElement>("[data-shell-tab-id]")) {
    positions.set(element.dataset.shellTabId!, element.getBoundingClientRect().left - origin);
  }
  return positions;
}

function tabMotions(node: HTMLElement): Animation[] {
  return node.getAnimations({ subtree: true }).filter((animation) => animation.id === TAB_MOTION_ID);
}

/** Animates the tab list when its tabs change: new tabs grow in, the rest
 * slide from where they were (FLIP, measured against the list so a sidebar
 * slide never reads as a move). Only a change to the tabs themselves moves
 * anything: a tab that comes out of the overflow on a resize just appears.
 * The first paint, an organization switch and Reduce Motion stay instant. */
function useTabStripMotion(
  list: { current: HTMLDivElement | null },
  shownIds: readonly string[],
  tabIds: readonly string[],
  dragging: string | null,
): void {
  const positions = useRef<Map<string, number> | null>(null);
  const tabs = useRef<string | null>(null);
  const shownKey = shownIds.join("\n");
  const tabsKey = tabIds.join("\n");
  // A resize moves tabs without changing them: keep the baseline current so
  // the next change slides from where the tabs really sat.
  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    const observer = new ResizeObserver(() => {
      if (positions.current && tabMotions(node).length === 0) positions.current = measureTabs(node);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [list]);
  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    // Settle motion still running, so the baseline is a resting position; what
    // was still in flight carries into the next slide.
    const painted = measureTabs(node);
    for (const animation of tabMotions(node)) animation.finish();
    const next = measureTabs(node);
    const before = positions.current;
    const beforeTabs = tabs.current;
    positions.current = next;
    tabs.current = tabsKey;
    if (!before || beforeTabs === null || beforeTabs === tabsKey || prefersReducedMotion()) return;
    const known = new Set(beforeTabs.split("\n"));
    const kept = [...next.keys()].filter((id) => before.has(id));
    if (kept.length === 0) return;
    const reordered = tabIds.length === known.size && tabIds.every((id) => known.has(id));
    const duration = reordered ? TAB_REORDER_MS : TAB_MOVE_MS;
    const options = { duration, easing: TAB_EASE_MOVE, id: TAB_MOTION_ID };
    const offsets = tabSlideOffsets(before, painted, next);
    for (const element of node.querySelectorAll<HTMLElement>("[data-shell-tab-id]")) {
      const id = element.dataset.shellTabId!;
      if (id === dragging) continue;
      const was = before.get(id);
      if (was === undefined) {
        if (known.has(id)) continue;
        element.animate(
          [
            { opacity: 0, maxWidth: "0px", minWidth: "0px", paddingLeft: "0px", paddingRight: "0px" },
            { opacity: 1, maxWidth: `${element.getBoundingClientRect().width}px`, minWidth: "0px" },
          ],
          options,
        );
        continue;
      }
      const delta = offsets.get(id) ?? 0;
      if (Math.abs(delta) < 0.5) continue;
      element.animate([{ transform: `translateX(${delta}px)` }, { transform: "translateX(0)" }], options);
    }
    // Keys only: a re-render with the same tabs measures nothing new.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownKey, tabsKey]);
}

const TAB_CLS =
  "group/tab relative flex h-[26px] min-w-0 shrink items-center gap-1.5 rounded-md pr-1 pl-2 text-3xxs leading-4 font-semibold text-fg3 outline-none transition-colors duration-fast ease-standard focus-visible:ring-1 focus-visible:ring-accent data-[state=inactive]:hover:bg-nav-bg-hover data-[state=inactive]:hover:text-fg2 data-[state=active]:bg-bg2 data-[state=active]:text-fg1";
const TAB_CLOSE_CLS =
  "size-[18px] shrink-0 rounded-sm text-fg3 opacity-0 hover:bg-bg4 hover:text-fg1 group-hover/tab:opacity-100 group-data-[state=active]/tab:opacity-100 focus-visible:opacity-100";
const STRIP_BUTTON_CLS = "shrink-0 text-fg3 hover:bg-nav-bg-hover hover:text-fg1";
const STATUS_DOT_BASE_CLS = "size-1.5 rounded-full";

const PAGE_TABS: Record<"dashboard" | "customize" | "drive" | "bots" | "automations" | "create" | "settings", { label: string; icon: LucideIcon | typeof CustomizeIcon }> = {
  dashboard: { label: "Home", icon: House },
  customize: { label: "Customize", icon: CustomizeIcon },
  drive: { label: "Drive", icon: HardDrive },
  bots: { label: "Bots", icon: Bot },
  automations: { label: "Automations", icon: AutomationsIcon },
  create: { label: "New tab", icon: Plus },
  settings: { label: "Settings", icon: Settings },
};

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
  const newTabAriaKeys = useShortcutAriaKeys("create-workspace");
  useShellTabHotkeys();
  const { tabs: savedTabs, activeId } = useShellTabs();
  const { drive: driveEnabled, bots: botsEnabled, automations: automationsEnabled } = useShellPageAccess();
  // Mirror the shell's Home fallback without overwriting saved destinations
  // while the current account and placement are being resolved.
  const tabs = useMemo(() => {
    const unavailable = (kind: string) => (kind === "drive" && !driveEnabled) || (kind === "bots" && !botsEnabled) || (kind === "automations" && !automationsEnabled);
    if (!savedTabs.some(tab => unavailable(tab.destination.kind))) return savedTabs;
    return savedTabs.map(tab => unavailable(tab.destination.kind)
      ? { ...tab, destination: { kind: "dashboard" as const } } : tab);
  }, [savedTabs, driveEnabled, botsEnabled, automationsEnabled]);
  const workspaces = useShellTabsWorkspaces();
  const { projects } = useProjects();
  const bot = useShownBot(tabs.some((tab) => tab.destination.kind === "bots"));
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
  const listRef = useRef<HTMLDivElement | null>(null);

  const activeTab = tabs.find((tab) => tab.id === activeId);
  const currentProjectId = useWorkspaceStore((state) =>
    state.activePage === "create" ? state.createWorkspaceProjectId : null);
  const newTab = () => openNewShellTab(currentProjectId ?? (activeTab ? tabRepositoryProjectId(activeTab) : null));

  // Pointer reorder: the drop lands where the pointer crosses a neighbour's middle.
  const drag = useRef<{ id: string; startX: number; moved: boolean } | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const shownIds = useMemo(() => shown.map((tab) => tab.id), [shown]);
  const tabIds = useMemo(() => tabs.map((tab) => tab.id), [tabs]);
  useTabStripMotion(listRef, shownIds, tabIds, dragging);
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
      <div
        ref={listRef}
        role="tablist"
        aria-label="Workspace tabs"
        className={cn(
          "flex h-full min-w-0 items-center gap-0.5",
          // Tabs behind the count: the strip fades out over its last 40px,
          // unless the tab there is the one on screen.
          hidden.length > 0 && shown[shown.length - 1]?.id !== activeId &&
            "[mask-image:linear-gradient(90deg,#000_calc(100%-40px),transparent)]",
        )}
        data-tauri-drag-region
        onKeyDown={onTabListKeyDown}
      >
        {shown.map((tab) => (
          <ShellTabItem
            key={tab.id}
            tab={tab}
            number={shellTabNumber(tabs.indexOf(tab), tabs.length)}
            active={tab.id === activeId}
            dragging={dragging === tab.id}
            workspaces={workspaces}
            bot={tab.destination.kind === "bots" ? bot : null}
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
              className={cn(STRIP_BUTTON_CLS, "w-auto gap-0.5 px-1.5 text-3xxs font-semibold tabular-nums")}
              data-shell-tab-overflow=""
            >
              {hidden.length}
              <ChevronDown strokeWidth={1.75} />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-60">
            <DropdownMenuRadioGroup value={activeId ?? ""} onValueChange={showShellTab}>
              {tabs.map((tab) => (
                <DropdownMenuRadioItem key={tab.id} value={tab.id}>
                  <ShellTabName tab={tab} workspaces={workspaces} bot={tab.destination.kind === "bots" ? bot : null} projectName={projects.find((project) => project.id === tabRepositoryProjectId(tab))?.name ?? null} />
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
          aria-keyshortcuts={newTabAriaKeys}
          className={STRIP_BUTTON_CLS}
          onClick={newTab}
        >
          <Plus strokeWidth={1.75} />
        </IconButton>
      </Tooltip>
    </div>
  );
}

/** Another computer's workspaces are in no list of this Mac's: each has its own, under its key. */
function useTabWorkspace({ destination }: ShellTab, workspaces: readonly Workspace[]): Workspace | null {
  const folder = destination.kind === "workspace" ? destination.folder : null;
  const remote = useWorkspaceRowsFor(folder && isRemoteDestinationValue(folder) ? folder : null);
  return folder ? findWorkspaceForFolder(folder, isRemoteDestinationValue(folder) ? remote.workspaces : workspaces) : null;
}

export function tabTitle({ destination }: ShellTab, workspace: Workspace | null, projectName: string | null): string {
  if (destination.kind === "workspace") {
    if (workspace) return workspaceLabel(workspace);
    // The end of another computer's key is an id, not a name.
    const { folder } = destination;
    return isRemoteDestinationValue(folder) ? "Workspace" : (folder as string).split(/[\\/]/).pop() || "Workspace";
  }
  if (destination.kind === "repo") return projectName ?? "Repository";
  return PAGE_TABS[destination.kind].label;
}

/** A start brings another computer's tab back at once, and its name a moment later. */
function useTabTitle(tab: ShellTab, workspace: Workspace | null, projectName: string | null, bot: BotSummary | null): string {
  const unnamed = useRemoteUnnamedLabel(workspace && remoteRowIsUnnamed(workspace) ? workspace.path : null);
  if (bot) return bot.name;
  return workspace && remoteRowIsUnnamed(workspace) ? unnamed : tabTitle(tab, workspace, projectName);
}

function ShellTabName({ tab, workspaces, projectName, bot }: { tab: ShellTab; workspaces: readonly Workspace[]; projectName: string | null; bot: BotSummary | null }) {
  const workspace = useTabWorkspace(tab, workspaces), title = useTabTitle(tab, workspace, projectName, bot);
  return <><ShellTabMark tab={tab} workspace={workspace} bot={bot} /><span className="truncate">{title}</span></>;
}

const ShellTabItem = memo(function ShellTabItem({
  tab,
  number,
  active,
  dragging,
  workspaces,
  projectName,
  bot,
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
  /** The Bot the Bots page shows, on its tab. */
  bot: BotSummary | null;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>, id: string) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLDivElement>, id: string) => void;
  onDragEnd: () => void;
}) {
  const workspace = useTabWorkspace(tab, workspaces);
  const title = useTabTitle(tab, workspace, projectName, bot);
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
      style={{ width: TAB_MAX_PX, minWidth: TAB_MIN_PX }}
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
      <ShellTabMark tab={tab} workspace={workspace} bot={bot} />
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

/** A tab's leading mark: a workspace's state, the open Bot's face, else the page's icon. */
function ShellTabMark({ tab, workspace, bot }: { tab: ShellTab; workspace: Workspace | null; bot: BotSummary | null }) {
  const destination = tab.destination;
  return (
    <span className="text-fg3 flex size-3.5 shrink-0 items-center justify-center" aria-hidden={destination.kind !== "workspace" || undefined}>
      {destination.kind === "workspace" ? (
        <WorkspaceTabMark workspace={workspace} folder={destination.folder} />
      ) : bot ? (
        <BotAvatar avatar={bot.avatar} size={14} motion="still" />
      ) : destination.kind === "repo" ? (
        <FolderGit2 className="size-3.5" strokeWidth={1.5} />
      ) : (
        (() => {
          const Icon = PAGE_TABS[destination.kind].icon;
          return <Icon className="size-3.5" strokeWidth={1.5} />;
        })()
      )}
    </span>
  );
}

/** The tab's state mark: the agent loader, a status dot, a check once a
 * finished run is read, else where it runs. */
function WorkspaceTabMark({ workspace, folder }: { workspace: Workspace | null; folder: string }) {
  const chats = useWorkspaceStore((state) => state.chats);
  const chatIds = useMemo(
    () => (workspace ? sidebarChatIdsByWorkspace(chats, [workspace]).get(workspace.id) ?? [] : []),
    [chats, workspace],
  );
  const cloud = isCloudWorkspace(folder);
  const liveTurn = useCloudLiveTurn(folder), remote = useRemoteActivity(folder);
  const activity = useAnyChatWorkingActivity(chatIds) ?? (liveTurn === "working" || remote === "working" ? "running" : null);
  const awaiting = useAnyChatAwaitingKind(chatIds) ?? (liveTurn === "waiting" ? "input" : remote === "working" ? null : remote);
  const chatUnread = useAnyChatUnread(chatIds), unread = useRemoteWorkspaceUnread(folder) || chatUnread;
  const setupAcknowledged = useSetupFailureAcknowledged(workspace?.id ?? "");
  const runFailed = useRunFailureShown(workspace ? folder : null);
  const cloudStatus = useCloudWorkspaceStatus(cloud ? folder : null);
  const cloudAsleep = useCloudWorkspaceAsleep(cloud ? folder : null);
  const cloudSending = useAnyChatCloudSendInFlight(chatIds);
  const finished = useAnyChatFinished(chatIds);
  const note = useStatusNoteOf(chatIds, folder);
  const status = sidebarRowStatus({
    archiving: false,
    setupFailed: workspace ? setupFailureShown(workspace, setupAcknowledged) : false,
    runFailed,
    cloudStatus,
    awaiting,
    // As the sidebar row: a stopped machine runs nothing unless this Mac is waking it or holds a send.
    working: activity !== null && (!cloudAsleep || cloudSending),
    unread,
    note,
  });
  const dot = sidebarStatusDot(status);
  if (status?.tone === "working" && activity) return <ActivityScope.Provider value={true}><AgentActivityIndicator activity={activity} /></ActivityScope.Provider>;
  if (dot) return <span className={cn(STATUS_DOT_BASE_CLS, dot)} role="img" aria-label={status ? sidebarStatusText(status) : undefined} data-shell-tab-mark="status" />;
  // Finished and read: the unread dot has gone, the check stays.
  if (!status && finished) {
    return <Check className="text-green-text size-3.5 shrink-0" strokeWidth={1.75} role="img" aria-label="Done" data-shell-tab-mark="done" />;
  }
  if (isRemoteDestinationValue(folder)) return <Server className="size-3 shrink-0" strokeWidth={1.5} role="img" aria-label="Another computer" />;
  return <SidebarPlacementIcon cloud={cloud} cloudStatus={cloudStatus} />;
}
