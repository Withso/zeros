import { useNativeRuntime } from "../platform/runtime";
import { HOME_SIDEBAR_MAX_PX, HOME_SIDEBAR_MIN_PX, useHomeSidebarWidth } from "./home-sidebar-width";

/** The native resource summary prefers a wider title segment. This floor
 *  never rewrites the saved preference. */
const RESOURCE_SUMMARY_MIN_PX = 280;
/** What the island keeps beside the sidebar. At the smallest window (840 wide,
 *  Shell-States #9) the sidebar is at its 220 floor and the island holds the
 *  chat's 360 plus the rest for the side column, so the sidebar narrows from
 *  its saved width as the window does, rather than taking the side column's
 *  room. */
const WORKSPACE_FLOOR_PX = 620;

/** The summary can still fit at 220. Give chat and the side panel their
 *  space first, then apply the wider preference when there is room. */
export function appSidebarWidthCss(widthPx: number, minPx: number): string {
  return `clamp(${HOME_SIDEBAR_MIN_PX}px, ${Math.max(widthPx, minPx)}px, calc(100vw - ${WORKSPACE_FLOOR_PX}px))`;
}

export function useAppSidebarResourceSlot(): { live: boolean; cached: boolean } {
  const { ready, expectedElectron } = useNativeRuntime();
  return { live: ready, cached: !ready && expectedElectron };
}

/** The range a seam drag may move through: the same floor and window cap
 * the column's CSS applies, so a released drag never jumps to another width. */
export function appSidebarDragBounds(minPx: number, viewportWidth: number): { min: number; max: number } {
  const max = Math.max(HOME_SIDEBAR_MIN_PX, Math.min(HOME_SIDEBAR_MAX_PX, viewportWidth - WORKSPACE_FLOOR_PX));
  return { min: Math.min(minPx, max), max };
}

/** The column's floor: wider while the native resource summary shows. */
export function useAppSidebarMinPx(): number {
  const { live, cached } = useAppSidebarResourceSlot();
  return live || cached ? RESOURCE_SUMMARY_MIN_PX : HOME_SIDEBAR_MIN_PX;
}

/** One width for the sidebar column and the title bar segment above it. */
export function useAppSidebarWidthCss(): string {
  const width = useHomeSidebarWidth();
  return appSidebarWidthCss(width, useAppSidebarMinPx());
}
