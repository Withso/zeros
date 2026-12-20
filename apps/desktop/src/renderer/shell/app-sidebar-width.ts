import { isInternalFeatureEnabled, useInternalFeatureActive } from "../features/settings/internal-features";
import { HOME_SIDEBAR_MAX_PX, HOME_SIDEBAR_MIN_PX, useHomeSidebarWidth } from "./home-sidebar-width";
import { useSidebarResourceSummaryHint } from "./sidebar-resource-summary-eligibility";

/** The Internal resource summary needs a wider title segment; this floor
 *  never rewrites the saved preference. */
const RESOURCE_SUMMARY_MIN_PX = 280;
/** What the island keeps beside the sidebar. At the smallest window (840 wide,
 *  Shell-States #9) the sidebar is at its 220 floor and the island holds the
 *  chat's 360 plus the rest for the side column, so the sidebar narrows from
 *  its saved width as the window does, rather than taking the side column's
 *  room. */
const WORKSPACE_FLOOR_PX = 620;

/** The sidebar column's live width. The floor wins over the window cap, as
 *  min-width beats max-width. */
export function appSidebarWidthCss(widthPx: number, minPx: number): string {
  return `clamp(${minPx}px, ${widthPx}px, calc(100vw - ${WORKSPACE_FLOOR_PX}px))`;
}

export function useAppSidebarResourceSlot(): { live: boolean; cached: boolean } {
  const live = useInternalFeatureActive("resourceSummary");
  const cached = useSidebarResourceSummaryHint() && isInternalFeatureEnabled("resourceSummary");
  return { live, cached };
}

/** The range a seam drag may move through: the same floor and window cap
 * the column's CSS applies, so a released drag never jumps to another width. */
export function appSidebarDragBounds(minPx: number, viewportWidth: number): { min: number; max: number } {
  return { min: minPx, max: Math.max(minPx, Math.min(HOME_SIDEBAR_MAX_PX, viewportWidth - WORKSPACE_FLOOR_PX)) };
}

/** The column's floor: wider while the Internal resource summary shows. */
export function useAppSidebarMinPx(): number {
  const { live, cached } = useAppSidebarResourceSlot();
  return live || cached ? RESOURCE_SUMMARY_MIN_PX : HOME_SIDEBAR_MIN_PX;
}

/** One width for the sidebar column and the title bar segment above it. */
export function useAppSidebarWidthCss(): string {
  const width = useHomeSidebarWidth();
  return appSidebarWidthCss(width, useAppSidebarMinPx());
}
