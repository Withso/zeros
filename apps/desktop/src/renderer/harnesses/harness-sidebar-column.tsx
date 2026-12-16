import { useMemo, useState, type ReactNode } from "react";
import { useAppSidebarWidthCss } from "../shell/app-sidebar-width";
import { ShellSlotsProvider } from "../shell/shell-frame";

/** The icon rail and sidebar column ShellFrame gives AppSidebar, for harnesses
 *  that mount the sidebar without the title bar and island. */
export function HarnessSidebarColumn({ children }: { children: ReactNode }) {
  const width = useAppSidebarWidthCss();
  const [rail, setRail] = useState<HTMLElement | null>(null);
  const slots = useMemo(
    () => ({ windowControls: null, sidebarNav: null, rail, sidebarAvailable: true }),
    [rail],
  );
  return (
    <ShellSlotsProvider value={slots}>
      <div ref={setRail} className="bg-nav-bg flex w-12 shrink-0" data-rail-slot />
      <div className="flex min-h-0 shrink-0" style={{ width }}>{children}</div>
    </ShellSlotsProvider>
  );
}
