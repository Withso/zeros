// ============================================
// COMPONENT: SidebarToggleButton
// PURPOSE: The panel-left control that hides and restores the app sidebar.
// USED IN: the title bar's leading segment (AppSidebar, via shell-frame.tsx)
// ============================================
//
// The native macOS traffic lights own the window's top-left corner
// (trafficLightPosition x=19, y=12 in electron/main.ts). The toggle follows
// an 80px traffic-light reserve and a 4px gap (x 84–112) in the 38px title
// bar whether the sidebar is open or collapsed, so toggling never moves it.
// The reserve keeps the glyph clearly apart from the lights (which end near
// x 71). It shares the title bar's centre line with Back and Forward.

import { PanelLeft } from "lucide-react";

import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { Tooltip } from "../shared/ui/primitives/tooltip";
import { useShortcutText } from "../state/shortcuts";
import { toggleSidebarCollapsed } from "./sidebar-collapsed";

/** The sidebar root's id, so the toggle can name what it controls. */
export const APP_SIDEBAR_ID = "app-sidebar";

/** Clears the native traffic lights; the toggle follows after a 4px gap. */
export const TRAFFIC_LIGHT_RESERVE_CLS = "h-full w-[var(--traffic-light-reserve,80px)] shrink-0";

const TOGGLE_CLS =
  "shrink-0 text-fg3 hover:bg-nav-bg-hover hover:text-fg1";

/** `unavailable`: the page has no sidebar (Home, Customize), so the toggle
 * is dimmed and does nothing. */
export function SidebarToggleButton({ collapsed, unavailable = false }: { collapsed: boolean; unavailable?: boolean }) {
  const label = collapsed ? "Show sidebar" : "Hide sidebar";
  const shortcut = useShortcutText("toggle-sidebar");
  return (
    <Tooltip label={unavailable ? "" : label} shortcut={shortcut} side="bottom">
      <IconButton
        type="button"
        size="dense"
        className={TOGGLE_CLS}
        label={label}
        aria-expanded={unavailable ? undefined : !collapsed}
        aria-controls={APP_SIDEBAR_ID}
        aria-disabled={unavailable || undefined}
        onClick={unavailable ? undefined : toggleSidebarCollapsed}
      >
        <PanelLeft strokeWidth={1.75} />
      </IconButton>
    </Tooltip>
  );
}
