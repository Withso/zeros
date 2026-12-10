import { isInternalFeatureEnabled, useInternalFeatureActive } from "../features/settings/internal-features";
import { HOME_SIDEBAR_MIN_PX, useHomeSidebarWidth } from "./home-sidebar-width";
import { useSidebarResourceSummaryHint } from "./sidebar-resource-summary-eligibility";

/** The Internal resource summary needs a wider title segment; this floor
 *  never rewrites the saved preference. */
const RESOURCE_SUMMARY_MIN_PX = 280;
/** The island keeps its column floors: chat 360 + side column 200 + seams. */
const WORKSPACE_FLOOR_PX = 580;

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

/** One width for the sidebar column and the title bar segment above it. */
export function useAppSidebarWidthCss(): string {
  const width = useHomeSidebarWidth();
  const { live, cached } = useAppSidebarResourceSlot();
  return appSidebarWidthCss(width, live || cached ? RESOURCE_SUMMARY_MIN_PX : HOME_SIDEBAR_MIN_PX);
}
