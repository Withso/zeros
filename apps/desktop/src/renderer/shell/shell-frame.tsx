// ============================================
// COMPONENT: ShellFrame
// PURPOSE: The window's frame: a 38pt title bar on the ground, the sidebar
//          column, and the island panel that holds the page.
// USED IN: MainShellBody (app-shell.tsx) and the app sidebar harness
// ============================================
//
//   ┌──────────────────────────────────────────────────────┐
//   │ ● ● ● [▯]          [←][→] │ (workspace tabs)          │  title bar, 38pt, --nav-bg
//   │ sidebar (or Settings nav) ┃ ╭──────────────────────╮  │
//   │                           ┃ │ island panel          │  │  --bg1, --border1
//   │                           ┃ ╰──────────────────────╯  │  6px inset right + bottom
//   └──────────────────────────────────────────────────────┘
//
// The sidebar and Settings' section nav share one column: one width, one
// collapse, one seam. Each fills it through a portal into the slots below, so
// the sidebar keeps owning its own state while the frame owns the geometry.

import {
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
import { useAppSidebarWidthCss } from "./app-sidebar-width";
import { isEditableHotkeyTarget } from "./editable-target";
import { HOME_SIDEBAR_DEFAULT_PX, setHomeSidebarWidth } from "./home-sidebar-width";
import { sidebarCollapseAnimates, toggleSidebarCollapsed, useSidebarCollapsed } from "./sidebar-collapsed";
import { beginContinuousLayoutResize } from "./terminal/continuous-layout-resize";
import { useHomeSidebarResizeDrag } from "./use-home-sidebar-drag";
import { useResizeHint } from "./use-resize-hint";

interface ShellSlots {
  /** The title bar's leading segment: traffic lights, sidebar toggle, history. */
  windowControls: HTMLElement | null;
  /** The sidebar column, for a page that replaces the sidebar (Settings). */
  sidebarNav: HTMLElement | null;
}

const NO_SLOTS: ShellSlots = { windowControls: null, sidebarNav: null };
const ShellSlotsContext = createContext<ShellSlots>(NO_SLOTS);

export function useShellSlots(): ShellSlots {
  return useContext(ShellSlotsContext);
}

/** Matches --duration-slow; the fallback ends a collapse whose transitionend
 *  never arrives (Reduce Motion, or a hidden window). */
const COLLAPSE_SETTLE_MS = 260;

export function ShellFrame({
  sidebar,
  sidebarNavActive,
  tabStrip,
  children,
}: {
  sidebar: ReactNode;
  /** The workspace tabs, after the window controls. */
  tabStrip?: ReactNode;
  /** A page has taken the sidebar column (the sidebar itself is hidden). */
  sidebarNavActive: boolean;
  children: ReactNode;
}) {
  const collapsed = useSidebarCollapsed();
  const animates = sidebarCollapseAnimates();
  const widthCss = useAppSidebarWidthCss();
  const [windowControls, setWindowControls] = useState<HTMLElement | null>(null);
  const [sidebarNav, setSidebarNav] = useState<HTMLElement | null>(null);
  const slots = useMemo(() => ({ windowControls, sidebarNav }), [windowControls, sidebarNav]);
  const railRef = useRef<HTMLDivElement | null>(null);
  const [resizing, setResizing] = useState(false);
  const onResizePointerDown = useHomeSidebarResizeDrag(railRef, setResizing);
  const { hintHandlers, hint } = useResizeHint("Drag to resize · Double-click to reset");

  // The slide resizes the island every frame: pin heavy retained views the
  // way a seam drag does until it settles.
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    if (!sidebarCollapseAnimates()) return;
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
  }, [collapsed]);

  // ⌘B toggles the sidebar. A surface that claims the chord first (the Design
  // canvas bolds selected text) has already prevented its default.
  useEffect(() => {
    const controller = new AbortController();
    const handler = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.defaultPrevented) return;
      if (isEditableHotkeyTarget(e.target)) return;
      handleShortcutLetter(e, "b", toggleSidebarCollapsed, controller.signal);
    };
    window.addEventListener("keydown", handler);
    return () => {
      controller.abort();
      window.removeEventListener("keydown", handler);
    };
  }, []);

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
        <div className="flex min-h-0 min-w-0 flex-1 flex-row">
          <div className="flex shrink-0 overflow-hidden" data-sidebar-column="">
            <div
              ref={railRef}
              {...(collapsed ? { inert: "" } : {})}
              className={cn(
                "relative flex min-h-0 shrink-0",
                !resizing && animates && "transition-[margin-left,visibility] duration-slow ease-move motion-reduce:transition-none",
                collapsed && "invisible",
              )}
              style={{
                width: widthCss,
                marginLeft: collapsed ? `calc(-1 * ${widthCss})` : 0,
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
          {!collapsed && (
            <div className="relative z-2 w-0 shrink-0">
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize sidebar"
                data-resizing={resizing || undefined}
                className="group absolute inset-y-0 -left-[3px] w-[7px] cursor-col-resize select-none"
                onPointerDown={onResizePointerDown}
                onMouseDown={(e) => e.preventDefault()}
                onDoubleClick={(e) => {
                  e.preventDefault();
                  setHomeSidebarWidth(HOME_SIDEBAR_DEFAULT_PX);
                }}
                {...hintHandlers}
              >
                <div
                  aria-hidden="true"
                  className="bg-border4 duration-fast absolute inset-y-0 left-[3px] w-px opacity-0 transition-opacity group-hover:opacity-100 group-data-[resizing]:opacity-100"
                />
              </div>
              {hint}
            </div>
          )}
          <div
            data-island-panel=""
            className={cn(
              "border-border1 bg-bg1 relative mr-1.5 mb-1.5 flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-panel border",
              animates && "duration-slow ease-move transition-[margin-left] motion-reduce:transition-none",
              collapsed && "ml-1.5",
            )}
          >
            {children}
          </div>
        </div>
      </div>
    </ShellSlotsContext.Provider>
  );
}
