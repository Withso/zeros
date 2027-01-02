// ============================================
// COMPONENT: ShellRail
// PURPOSE: The always-visible 48px icon rail on the window's left edge:
//          organization, Home, Customize, Create, Workspaces and Search, then
//          Settings and the profile menu at the bottom.
// USED IN: AppSidebar, portalled into ShellFrame's rail slot
// ============================================
//
// Shell-Icon-Rail (approved 16 Dec): 32px items with 16px Lucide icons, 4px
// apart, centred in the 48px rail under the first traffic light. One item is
// selected, the page on screen; Create is an action and never selects. Only
// Workspaces owns the extended sidebar: it docks or collapses it on a page
// that has one, and returns to the last workspace tab from one that does not.

import { forwardRef, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Bot, HardDrive, House, Plus, Search, Settings } from "lucide-react";
import { AutomationsIcon } from "../shared/ui/automations-icon";
import { CustomizeIcon } from "../shared/ui/customize-icon";

import { cn } from "../shared/ui/cn";
import { IconButton } from "../shared/ui/primitives/icon-button";
import { useShortcutAriaKeys, useShortcutText } from "../state/shortcuts";
import { Tooltip } from "../shared/ui/primitives/tooltip";

/** The rail's width; the island's left edge when the sidebar is not docked. */
export const SHELL_RAIL_PX = 48;

/** A rail item: 32px, radius 6, fg2 at rest, nav hover, selected fill. The
 * hover fill holds while its menu is open. Focus is a 1px inset accent ring. */
export const RAIL_ITEM_CLS =
  "relative inline-flex size-8 shrink-0 items-center justify-center rounded-md border-0 bg-transparent p-0 text-fg2 outline-none transition-colors duration-fast ease-out hover:bg-nav-bg-hover hover:text-fg1 data-[state=open]:bg-nav-bg-hover data-[state=open]:text-fg1 data-[selected]:bg-selected-bg data-[selected]:text-fg1 focus-visible:ring-1 focus-visible:ring-accent focus-visible:ring-inset [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:pointer-events-none";

/** The 6px badge in an item's top-right corner. */
const BADGE_CLS = "pointer-events-none absolute top-1 right-1 size-1.5 rounded-full";

/** Rail tooltips wait 500ms, then open at once while the pointer moves along
 * the rail, until it has been off the rail for a moment. */
const RAIL_TOOLTIP_DELAY_MS = 500;
const RAIL_WARM_MS = 300;

/** Workspaces' glyph: a pointer, as Arun drew it (16 Dec). */
export function WorkspacesIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" className={className}>
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M4.07132 3.8283C4.04394 3.81721 4.01406 3.81379 3.98488 3.8184C3.95566 3.82301 3.92826 3.83551 3.90561 3.85453C3.88297 3.87356 3.86594 3.8984 3.85636 3.92639C3.84678 3.95437 3.84501 3.98443 3.85124 4.01335L5.80802 13.1405C5.81898 13.1915 5.83884 13.2155 5.85542 13.2298C5.87605 13.2476 5.9078 13.2631 5.94754 13.268C5.98728 13.2729 6.0217 13.2654 6.04578 13.2532C6.06507 13.2434 6.08993 13.2252 6.11273 13.1784L7.83779 9.64746C8.05513 9.20258 8.45077 8.87059 8.92663 8.73378L12.7035 7.64791C12.7535 7.63353 12.776 7.61215 12.789 7.59475C12.8052 7.57307 12.8186 7.54044 12.8207 7.50049C12.8228 7.46054 12.813 7.42669 12.7992 7.40342C12.788 7.38476 12.7681 7.36116 12.7199 7.34158L4.07132 3.8283ZM3.75083 2.33677C4.04945 2.2896 4.35527 2.32474 4.63541 2.43841L13.2843 5.95183C14.747 6.54596 14.6351 8.65343 13.1179 9.08953L9.34109 10.1754C9.27311 10.1949 9.21659 10.2424 9.18554 10.3059L7.46077 13.8363C6.76755 15.2562 4.67275 14.9979 4.34147 13.4555L2.38492 4.3294C2.32134 4.03401 2.33935 3.72642 2.43722 3.44054C2.53514 3.15452 2.70919 2.90061 2.94065 2.70612C3.17211 2.51164 3.45221 2.38394 3.75083 2.33677Z"
      />
    </svg>
  );
}

export type RailPage = "dashboard" | "customize" | "workspaces" | "bots" | "automations" | "drive" | "settings" | null;

interface RailItemProps {
  label: string;
  shortcut?: string;
  keyshortcuts?: string;
  selected?: boolean;
  badge?: "draft" | "attention" | null;
  delay: number;
  onTooltipOpen: () => void;
  tooltipDisabled?: boolean;
  onClick?: () => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
  children: ReactNode;
  [data: `data-${string}`]: string | undefined;
}

/** One 32px rail action with its right-side tooltip. */
const RailItem = forwardRef<HTMLButtonElement, RailItemProps>(function RailItem(
  { label, shortcut, keyshortcuts, selected, badge, delay, onTooltipOpen, tooltipDisabled, onClick, onPointerEnter, onPointerLeave, children, ...data },
  ref,
) {
  return (
    <Tooltip
      label={label}
      shortcut={shortcut}
      side="right"
      sideOffset={8}
      delayDuration={delay}
      disabled={tooltipDisabled}
      onOpenChange={(open) => open && onTooltipOpen()}
    >
      <IconButton
        ref={ref}
        label={label}
        size="standard"
        aria-current={selected ? "page" : undefined}
        aria-keyshortcuts={keyshortcuts}
        aria-description={badge === "draft" ? "Unsent draft" : badge === "attention" ? "A workspace needs input" : undefined}
        data-selected={selected ? "" : undefined}
        className={RAIL_ITEM_CLS}
        onClick={onClick}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        {...data}
      >
        {children}
        {badge && (
          <span
            aria-hidden="true"
            data-rail-badge={badge}
            data-composer-draft={badge === "draft" ? "" : undefined}
            className={cn(BADGE_CLS, badge === "draft" ? "bg-fg2" : "bg-yellow-text")}
          />
        )}
      </IconButton>
    </Tooltip>
  );
});

/** Tooltip timing shared by the rail's items. */
function useRailTooltipDelay() {
  const [warm, setWarm] = useState(false);
  const cool = useRef<number | null>(null);
  useEffect(() => () => {
    if (cool.current !== null) window.clearTimeout(cool.current);
  }, []);
  const onTooltipOpen = useCallback(() => {
    if (cool.current !== null) window.clearTimeout(cool.current);
    cool.current = null;
    setWarm(true);
  }, []);
  const onPointerEnter = useCallback(() => {
    if (cool.current !== null) window.clearTimeout(cool.current);
    cool.current = null;
  }, []);
  const onPointerLeave = useCallback(() => {
    if (cool.current !== null) window.clearTimeout(cool.current);
    cool.current = window.setTimeout(() => {
      cool.current = null;
      setWarm(false);
    }, RAIL_WARM_MS);
  }, []);
  return { delay: warm ? 0 : RAIL_TOOLTIP_DELAY_MS, onTooltipOpen, onPointerEnter, onPointerLeave };
}

export function ShellRail({
  page,
  organization,
  profile,
  createDraft,
  workspacesAttention,
  workspacesTooltip = true,
  workspacesOpen = false,
  workspacesRef,
  onHome,
  onCustomize,
  onCreate,
  onWorkspaces,
  onWorkspacesPointerEnter,
  onWorkspacesPointerLeave,
  onBots,
  onAutomations,
  onDrive,
  onSearch,
  onSettings,
}: {
  page: RailPage;
  /** The organization tile (its switcher menu). */
  organization: ReactNode;
  /** The avatar and its profile menu. */
  profile: ReactNode;
  createDraft: boolean;
  /** A workspace needs input while the workspace list is not on screen. */
  workspacesAttention: boolean;
  /** Off while the workspace list is peeking out of the item. */
  workspacesTooltip?: boolean;
  /** The list is peeking: the item holds its hover fill, like an open menu. */
  workspacesOpen?: boolean;
  workspacesRef?: React.Ref<HTMLButtonElement>;
  onHome: () => void;
  onCustomize: () => void;
  onCreate: () => void;
  onWorkspaces: () => void;
  onWorkspacesPointerEnter?: () => void;
  onWorkspacesPointerLeave?: () => void;
  /** Present only where this organization offers Bots. */
  onBots?: () => void;
  onAutomations?: () => void;
  onDrive?: () => void;
  onSearch: () => void;
  onSettings: () => void;
}) {
  const tooltip = useRailTooltipDelay();
  const item = { delay: tooltip.delay, onTooltipOpen: tooltip.onTooltipOpen };
  const sidebarKeys = useShortcutText("toggle-sidebar");
  const home = { shortcut: useShortcutText("go-home"), keyshortcuts: useShortcutAriaKeys("go-home") };
  const create = { shortcut: useShortcutText("create-workspace"), keyshortcuts: useShortcutAriaKeys("create-workspace") };
  const search = { shortcut: useShortcutText("command-palette"), keyshortcuts: useShortcutAriaKeys("command-palette") };
  const settings = { shortcut: useShortcutText("open-settings"), keyshortcuts: useShortcutAriaKeys("open-settings") };
  return (
    <nav
      aria-label="App"
      data-app-rail=""
      onPointerEnter={tooltip.onPointerEnter}
      onPointerLeave={tooltip.onPointerLeave}
      className="flex h-full w-12 shrink-0 flex-col items-center pb-1.5"
    >
      {organization}
      <div className="mt-3 flex flex-col items-center gap-1">
        <RailItem {...item} label="Home" {...home} selected={page === "dashboard"} onClick={onHome}>
          <House strokeWidth={1.5} />
        </RailItem>
        <RailItem {...item} label="Customize" selected={page === "customize"} onClick={onCustomize}>
          <CustomizeIcon />
        </RailItem>
        <RailItem
          {...item}
          label="Create workspace"
          {...create}
          badge={createDraft ? "draft" : null}
          onClick={onCreate}
        >
          <Plus strokeWidth={1.5} />
        </RailItem>
        <RailItem
          {...item}
          ref={workspacesRef}
          label="Workspaces"
          shortcut={sidebarKeys}
          selected={page === "workspaces"}
          badge={workspacesAttention ? "attention" : null}
          tooltipDisabled={!workspacesTooltip}
          onClick={onWorkspaces}
          onPointerEnter={onWorkspacesPointerEnter}
          onPointerLeave={onWorkspacesPointerLeave}
          data-rail-workspaces=""
          data-state={workspacesOpen ? "open" : undefined}
        >
          <WorkspacesIcon />
        </RailItem>
        {onBots && (
          <RailItem {...item} label="Bots" selected={page === "bots"} onClick={onBots} data-rail-bots="">
            <Bot strokeWidth={1.5} />
          </RailItem>
        )}
        {onAutomations && (
          <RailItem {...item} label="Automations" selected={page === "automations"} onClick={onAutomations} data-rail-automations="">
            <AutomationsIcon />
          </RailItem>
        )}
        {onDrive && (
          <RailItem {...item} label="Drive" selected={page === "drive"} onClick={onDrive} data-rail-drive="">
            <HardDrive strokeWidth={1.5} />
          </RailItem>
        )}
        <RailItem {...item} {...search} label="Search" onClick={onSearch} data-sidebar-search="">
          <Search strokeWidth={1.5} />
        </RailItem>
      </div>
      <div className="mt-auto flex flex-col items-center gap-1">
        <RailItem {...item} {...settings} label="Settings" selected={page === "settings"} onClick={onSettings}>
          <Settings strokeWidth={1.5} />
        </RailItem>
        {profile}
      </div>
    </nav>
  );
}
