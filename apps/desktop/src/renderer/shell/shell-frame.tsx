// ============================================
// COMPONENT: ShellFrame
// PURPOSE: The window's frame: a 38pt title bar on the ground, the icon rail,
//          the sidebar column, and the island panel that holds the page.
// USED IN: MainShellBody (app-shell.tsx) and the app sidebar harness
// ============================================
//
//   ┌──────────────────────────────────────────────────────┐
//   │ ● ● ● [▯]               [←][→] │ (workspace tabs)        │  title bar, 38pt, --nav-bg
//   │ rail │ sidebar (or Settings nav) ┃ ╭────────────────────╮ │
//   │ 48px │                           ┃ │ island panel        │ │  --bg1, --border1
//   │      │                           ┃ ╰────────────────────╯ │  6px inset right + bottom
//   └──────────────────────────────────────────────────────────┘
//
// The rail never hides (Shell-Icon-Rail, 16 Dec). The sidebar and Settings'
// section nav share one column: one width, one collapse, one seam. Home and
// Customize have no sidebar: there the island takes the width from the rail.
// The rail, the sidebar and Settings' nav fill their places through portals
// into the slots below, so the sidebar keeps owning its own state while the
// frame owns the geometry.

import React, {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { handleShortcutLetter } from "../shared/lib/shortcut-letter";
import { cn } from "../shared/ui/cn";
import { useAppSidebarMinPx, useAppSidebarWidthCss } from "./app-sidebar-width";
import { HOME_SIDEBAR_DEFAULT_PX, setHomeSidebarWidth } from "./home-sidebar-width";
import { sidebarCollapseAnimates, toggleSidebarCollapsed, useSidebarCollapsed } from "./sidebar-collapsed";
import {
  closeSidebarPeek,
  dockSidebarPeek,
  enterPeekPanel,
  leavePeekPanel,
  sidebarPeekShown,
  useSidebarPeekPhase,
} from "./sidebar-peek";
import { beginContinuousLayoutResize } from "./terminal/continuous-layout-resize";
import { useHomeSidebarResizeDrag } from "./use-home-sidebar-drag";
import { useResizeHint } from "./use-resize-hint";
import { SHELL_RAIL_PX } from "./shell-rail";
import { RestingSeamLine, SEAM_HANDLE_CLS, SeamLine } from "./seam-line";

/** A row or repository opened from the peek: the peek closes at once, once
 * the row's own click has opened it (an earlier close hides the list first,
 * and the row's open then never lands). */
function closePeekOnOpen(event: React.MouseEvent): void {
  const target = event.target as Element | null;
  if (target?.closest("[data-workspace-id], [data-sidebar-folder]")) {
    window.setTimeout(() => closeSidebarPeek({ instant: true }), 0);
  }
}

interface ShellSlots {
  /** The title bar's leading segment: traffic lights, sidebar toggle, history. */
  windowControls: HTMLElement | null;
  /** The sidebar column, for a page that replaces the sidebar (Settings). */
  sidebarNav: HTMLElement | null;
  /** The icon rail on the window's left edge. */
  rail: HTMLElement | null;
  /** The page on screen has a sidebar column (not Home or Customize). */
  sidebarAvailable: boolean;
}

const NO_SLOTS: ShellSlots = { windowControls: null, sidebarNav: null, rail: null, sidebarAvailable: true };
const ShellSlotsContext = createContext<ShellSlots>(NO_SLOTS);

/** For harnesses that mount AppSidebar without ShellFrame. */
export const ShellSlotsProvider = ShellSlotsContext.Provider;

export function useShellSlots(): ShellSlots {
  return useContext(ShellSlotsContext);
}

/** Matches --duration-slow; the fallback ends a collapse whose transitionend
 *  never arrives (Reduce Motion, or a hidden window). */
const COLLAPSE_SETTLE_MS = 260;

export function ShellFrame({
  sidebar,
  sidebarNavActive,
  sidebarAvailable = true,
  tabStrip,
  children,
}: {
  sidebar: ReactNode;
  /** False on pages without a sidebar column (Home, Customize): the island
   * takes the width and ⌘B does nothing there. */
  sidebarAvailable?: boolean;
  /** The workspace tabs, after the window controls. */
  tabStrip?: ReactNode;
  /** A page has taken the sidebar column (the sidebar itself is hidden). */
  sidebarNavActive: boolean;
  children: ReactNode;
}) {
  const preferenceCollapsed = useSidebarCollapsed();
  // A page without a sidebar shows none; the preference waits for the next
  // page that has one, so it comes back as it was left.
  const collapsed = preferenceCollapsed || !sidebarAvailable;
  // Changing page in or out of the sidebar's pages swaps the layout at once.
  const availableBefore = useRef(sidebarAvailable);
  const pageSwap = availableBefore.current !== sidebarAvailable;
  useEffect(() => {
    availableBefore.current = sidebarAvailable;
  }, [sidebarAvailable]);
  const animates = sidebarCollapseAnimates() && !pageSwap;
  const peek = useSidebarPeekPhase();
  const peeking = sidebarPeekShown(peek);
  const docking = peek === "docking-start" || peek === "docking";
  // A closed peek drops back to the collapsed column at once: its margin was
  // 0 while it floated, so a transition would slide the island in again.
  const peekingBefore = useRef(peeking);
  const leavingPeek = peekingBefore.current && !peeking;
  useEffect(() => {
    peekingBefore.current = peeking;
  }, [peeking]);
  const widthCss = useAppSidebarWidthCss();
  const [windowControls, setWindowControls] = useState<HTMLElement | null>(null);
  const [sidebarNav, setSidebarNav] = useState<HTMLElement | null>(null);
  const [rail, setRail] = useState<HTMLElement | null>(null);
  const slots = useMemo(
    () => ({ windowControls, sidebarNav, rail, sidebarAvailable }),
    [windowControls, sidebarNav, rail, sidebarAvailable],
  );
  const railRef = useRef<HTMLDivElement | null>(null);
  const [resizing, setResizing] = useState(false);
  const sidebarMinPx = useAppSidebarMinPx();
  const onResizePointerDown = useHomeSidebarResizeDrag(railRef, setResizing, sidebarMinPx, SHELL_RAIL_PX, widthCss);
  const { hintHandlers, hint } = useResizeHint("Drag to resize · Double-click to reset");

  // The slide resizes the island every frame: pin heavy retained views the
  // way a seam drag does until it settles.
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    if (!animates) return;
    const rail = railRef.current;
    const finish = beginContinuousLayoutResize();
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      rail?.removeEventListener("transitionend", onEnd);
      window.clearTimeout(timer);
      finish();
    };
    const onEnd = (event: TransitionEvent) => {
      if (event.target === rail && event.propertyName === "margin-left") end();
    };
    rail?.addEventListener("transitionend", onEnd);
    const timer = window.setTimeout(end, COLLAPSE_SETTLE_MS);
    return end;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs per collapse change; `animates` is read in that render
  }, [collapsed]);

  const sidebarAvailableRef = useRef(sidebarAvailable);
  useEffect(() => {
    sidebarAvailableRef.current = sidebarAvailable;
  }, [sidebarAvailable]);
  // ⌘B toggles the sidebar from anywhere, text fields included (Shell
  // decision 7, 16 Dec). A surface that claims the chord first (the Design
  // canvas bolds selected text) has already prevented its default.
  useEffect(() => {
    const controller = new AbortController();
    const handler = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.defaultPrevented) return;
      if (!sidebarAvailableRef.current) return;
      handleShortcutLetter(e, "b", () => {
        if (!dockSidebarPeek()) toggleSidebarCollapsed();
      }, controller.signal);
    };
    window.addEventListener("keydown", handler);
    return () => {
      controller.abort();
      window.removeEventListener("keydown", handler);
    };
  }, []);

  // The list docked by other means, or Settings took the column: a peek ends.
  useEffect(() => {
    if ((!collapsed || sidebarNavActive) && (peek === "open" || peek === "entering")) closeSidebarPeek({ instant: true });
  }, [collapsed, sidebarNavActive, peek]);

  // Pointer over the peeking list keeps it open. Native listeners: the rail
  // is a React portal out of this column, so React's synthetic enter/leave
  // would treat a move from Workspaces into the list as never entering it.
  useEffect(() => {
    const panel = railRef.current;
    if (!peeking || !panel) return;
    panel.addEventListener("pointerenter", enterPeekPanel);
    panel.addEventListener("pointerleave", leavePeekPanel);
    return () => {
      panel.removeEventListener("pointerenter", enterPeekPanel);
      panel.removeEventListener("pointerleave", leavePeekPanel);
    };
  }, [peeking]);

  // Esc closes a peek and gives focus back to Workspaces.
  useEffect(() => {
    if (peek !== "open" && peek !== "entering") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      closeSidebarPeek({ instant: true });
      document.querySelector<HTMLElement>("[data-rail-workspaces]")?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [peek]);

  return (
    <ShellSlotsContext.Provider value={slots}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-shell-frame="">
        <div
          data-tauri-drag-region
          data-title-bar=""
          className="flex h-[var(--title-bar-height,38px)] shrink-0 items-center"
        >
          <div ref={setWindowControls} className="flex h-full shrink-0" data-window-controls-slot="" />
          {tabStrip}
        </div>
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-row">
          {/* Above the peeking list, which slides out from under it. */}
          <div className="bg-nav-bg relative z-chrome flex w-12 shrink-0">
            <div ref={setRail} className="flex min-w-0 flex-1" data-rail-slot="" />
            {/* The rail's edge beside the docked column: the seam's faded
                line, always shown there (17 Dec). The island's own border
                is the edge where no column is docked. */}
            <RestingSeamLine shown={!collapsed} className="inset-y-0 right-0" />
          </div>
          <div className="flex shrink-0 overflow-hidden" data-sidebar-column="">
            {/* Docking a peek: this spacer opens the column under the list,
                so the island slides right and the list does not slide again. */}
            {docking && (
              <div
                aria-hidden="true"
                className="duration-slow ease-move shrink-0 transition-[width] motion-reduce:transition-none"
                style={{ width: peek === "docking" ? widthCss : 0 }}
              />
            )}
            <div
              ref={railRef}
              {...(collapsed && !peeking ? { inert: "" } : {})}
              data-sidebar-peek={peeking ? peek : undefined}
              onClickCapture={peeking ? closePeekOnOpen : undefined}
              className={cn(
                "relative flex min-h-0 shrink-0",
                peeking
                  ? cn(
                      // Over the island at the rail's edge, 6px off the bottom.
                      "rounded-panel absolute top-0 bottom-1.5 left-12 z-panel overflow-hidden border ease-move transition-[translate,background-color,border-color,box-shadow] motion-reduce:transition-none",
                      peek === "closing" ? "duration-base" : "duration-slow",
                      docking ? "bg-nav-bg border-transparent shadow-none" : "border-border2 bg-bg1-raised",
                      peek === "open" && "shadow-(--shadow-dropdown)",
                      peek === "entering" || peek === "closing" ? "-translate-x-full" : "translate-x-0",
                    )
                  : cn(
                      !resizing && animates && !leavingPeek && "transition-[margin-left,visibility] duration-slow ease-move motion-reduce:transition-none",
                      collapsed && "invisible",
                    ),
              )}
              style={{
                width: widthCss,
                marginLeft: collapsed && !peeking ? `calc(-1 * ${widthCss})` : 0,
              }}
            >
              {sidebar}
              <div
                ref={setSidebarNav}
                data-sidebar-nav-slot=""
                className={sidebarNavActive ? "absolute inset-0 flex min-w-0" : "hidden"}
              />
            </div>
          </div>
          {/* 7px hit area on the island's left edge; the line shows only
              while hovered or dragged, since the island's border is the edge. */}
          {!collapsed && !peeking && (
            <div className="relative z-2 w-0 shrink-0">
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize sidebar"
                data-resizing={resizing || undefined}
                className={cn(SEAM_HANDLE_CLS, "absolute inset-y-0 -left-[3px] w-[7px] cursor-col-resize select-none")}
                onPointerDown={onResizePointerDown}
                onMouseDown={(e) => e.preventDefault()}
                onDoubleClick={(e) => {
                  e.preventDefault();
                  setHomeSidebarWidth(HOME_SIDEBAR_DEFAULT_PX);
                }}
                {...hintHandlers}
              >
                <SeamLine orientation="vertical" className="inset-y-0 left-[3px]" />
              </div>
              {hint}
            </div>
          )}
          <div
            data-island-panel=""
            className={cn(
              "border-border1 bg-bg1 relative mr-1.5 mb-1.5 flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-panel border",
            )}
          >
            {children}
          </div>
        </div>
      </div>
    </ShellSlotsContext.Provider>
  );
}
