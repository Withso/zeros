// ──────────────────────────────────────────────────────────
// Sidebar peek — the workspace list sliding out of the rail's Workspaces
// ──────────────────────────────────────────────────────────
//
// Shell-Icon-Rail (approved 16 Dec, decision 3 B): while the workspace list
// is not on screen (collapsed, or a page without the sidebar), resting the
// pointer on Workspaces for 150ms slides the list out over the island on a
// raised surface. Leaving both the icon and the panel closes it after a 300ms
// grace; coming back within the grace keeps it. Clicking Workspaces, or ⌘B,
// while it peeks docks it in place: the island slides right and the list does
// not slide again. Reduce Motion drops the slides but keeps the delays.
//
// Phases: closed → entering (laid out off-screen for one frame) → open →
// closing (sliding out) → closed; or open → docking (an in-flow spacer opens
// the column under the panel) → closed with the sidebar docked.

import { useSyncExternalStore } from "react";

import { setSidebarCollapsed, toggleSidebarCollapsed } from "./sidebar-collapsed";

export type SidebarPeekPhase = "closed" | "entering" | "open" | "closing" | "docking-start" | "docking";

export const PEEK_INTENT_MS = 150;
export const PEEK_GRACE_MS = 300;
/** --duration-base: the slide out. */
const PEEK_CLOSE_MS = 150;
/** --duration-slow: the island's slide while docking. */
const PEEK_DOCK_MS = 200;

let phase: SidebarPeekPhase = "closed";
const listeners = new Set<() => void>();
let intent: number | null = null;
let grace: number | null = null;
let settle: number | null = null;
let frame: number | null = null;
let overIcon = false;
let overPanel = false;
let holds = 0;

function publish(next: SidebarPeekPhase): void {
  if (phase === next) return;
  phase = next;
  for (const listener of [...listeners]) listener();
}

function clearTimers(): void {
  if (intent !== null) window.clearTimeout(intent);
  if (grace !== null) window.clearTimeout(grace);
  if (settle !== null) window.clearTimeout(settle);
  if (frame !== null) window.cancelAnimationFrame(frame);
  intent = grace = settle = frame = null;
}

function reducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Two frames: the panel paints off-screen once, then slides. */
function nextFrame(run: () => void): void {
  frame = window.requestAnimationFrame(() => {
    frame = window.requestAnimationFrame(() => {
      frame = null;
      run();
    });
  });
}

function open(): void {
  clearTimers();
  if (phase === "open" || phase === "entering") return;
  if (reducedMotion()) {
    publish("open");
    return;
  }
  publish("entering");
  nextFrame(() => publish("open"));
}

function scheduleClose(): void {
  if (grace !== null) window.clearTimeout(grace);
  grace = window.setTimeout(() => {
    grace = null;
    if (!overIcon && !overPanel && holds === 0) closeSidebarPeek();
  }, PEEK_GRACE_MS);
}

export function sidebarPeekPhase(): SidebarPeekPhase {
  return phase;
}

/** The list is out (or on its way): its column is an overlay, not in flow. */
export function sidebarPeekShown(current: SidebarPeekPhase = phase): boolean {
  return current !== "closed";
}

/** Pointer reached Workspaces: open after the intent delay. */
export function enterPeekIcon(): void {
  overIcon = true;
  if (grace !== null) window.clearTimeout(grace);
  grace = null;
  if (phase === "open" || phase === "entering") return;
  if (intent !== null) window.clearTimeout(intent);
  intent = window.setTimeout(() => {
    intent = null;
    if (overIcon) open();
  }, PEEK_INTENT_MS);
}

export function leavePeekIcon(): void {
  overIcon = false;
  if (intent !== null) window.clearTimeout(intent);
  intent = null;
  if (phase === "open" || phase === "entering") scheduleClose();
}

export function enterPeekPanel(): void {
  overPanel = true;
  if (grace !== null) window.clearTimeout(grace);
  grace = null;
}

export function leavePeekPanel(): void {
  overPanel = false;
  if (phase === "open" || phase === "entering") scheduleClose();
}

/** A menu or a list opened from the panel takes the pointer off it. The panel
 * stays out under it; the returned function lets it go, with the usual grace. */
export function holdSidebarPeek(): () => void {
  holds += 1;
  return () => {
    holds -= 1;
    if (phase === "open" || phase === "entering") scheduleClose();
  };
}

/** Slide the list away; `instant` (a row opened, Esc) skips the slide. */
export function closeSidebarPeek(options?: { instant?: boolean }): void {
  if (phase === "closed" || phase === "closing" || phase === "docking-start" || phase === "docking") return;
  clearTimers();
  overIcon = overPanel = false;
  if (options?.instant || reducedMotion()) {
    publish("closed");
    return;
  }
  publish("closing");
  settle = window.setTimeout(() => {
    settle = null;
    publish("closed");
  }, PEEK_CLOSE_MS);
}

/** Workspaces clicked or ⌘B while peeking: dock the list where it is. */
export function dockSidebarPeek(): boolean {
  if (phase !== "open" && phase !== "entering") return false;
  clearTimers();
  overIcon = overPanel = false;
  setSidebarCollapsed(false, { instant: true });
  if (reducedMotion()) {
    publish("closed");
    return true;
  }
  publish("docking-start");
  nextFrame(() => {
    publish("docking");
    settle = window.setTimeout(() => {
      settle = null;
      publish("closed");
    }, PEEK_DOCK_MS);
  });
  return true;
}

let onPage = true;
/** ShellFrame says whether the page on screen has a sidebar. */
export function setSidebarOnPage(next: boolean): void {
  if (onPage === next) return;
  onPage = next;
  for (const listener of listeners) listener();
}
export const useSidebarOnPage = (): boolean => useSyncExternalStore(subscribe, () => onPage, () => true);

/** ⌘B, View › Toggle Sidebar and ⌘K. On a page without a sidebar nothing changes, also not for the next page. */
export function toggleSidebar(): void {
  if (onPage && !dockSidebarPeek()) toggleSidebarCollapsed();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSidebarPeekPhase(): SidebarPeekPhase {
  return useSyncExternalStore(subscribe, sidebarPeekPhase, () => "closed");
}

export function resetSidebarPeekForTests(): void {
  clearTimers();
  overIcon = overPanel = false;
  holds = 0;
  phase = "closed";
  onPage = true;
  listeners.clear();
}
