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
// x 71), and the button is nudged up 1px onto their ~19px midline.

import { PanelLeft } from "lucide-react";

import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { Tooltip } from "../shared/ui/primitives/tooltip";
import { toggleSidebarCollapsed } from "./sidebar-collapsed";

/** The sidebar root's id, so the toggle can name what it controls. */
export const APP_SIDEBAR_ID = "app-sidebar";

/** Clears the native traffic lights; the toggle follows after a 4px gap. */
export const TRAFFIC_LIGHT_RESERVE_CLS = "h-full w-[var(--traffic-light-reserve,80px)] shrink-0";

const TOGGLE_CLS =
  "-translate-y-px h-7 w-7 shrink-0 rounded-md text-fg2 hover:bg-bg1-raised-hover hover:text-fg1";

export function SidebarToggleButton({ collapsed }: { collapsed: boolean }) {
  const label = collapsed ? "Show sidebar" : "Hide sidebar";
  return (
    <Tooltip label={label} side="bottom">
      <IconButton
        type="button"
        size="standard"
        className={TOGGLE_CLS}
        label={label}
        aria-expanded={!collapsed}
        aria-controls={APP_SIDEBAR_ID}
        onClick={toggleSidebarCollapsed}
      >
        <PanelLeft className="size-4" strokeWidth={1.5} />
      </IconButton>
    </Tooltip>
  );
}
