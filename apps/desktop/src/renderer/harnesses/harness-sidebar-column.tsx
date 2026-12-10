import type { ReactNode } from "react";
import { useAppSidebarWidthCss } from "../shell/app-sidebar-width";

/** The sidebar column ShellFrame gives AppSidebar, for harnesses that mount
 *  the sidebar without the title bar and island. */
export function HarnessSidebarColumn({ children }: { children: ReactNode }) {
  const width = useAppSidebarWidthCss();
  return <div className="flex min-h-0 shrink-0" style={{ width }}>{children}</div>;
}
