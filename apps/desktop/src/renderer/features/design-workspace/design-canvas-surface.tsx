import React, { useCallback, useRef } from "react";
import { DesignDirectoryPill, type DesignNavigation } from "./design-directory-pill";
import { DesignFloatingPanel } from "./design-floating-panel";
import { useDesignSurfaceChord } from "./design-canvas-controls";
import "./design-workspace-ui.css";

type Panel = Pick<React.ComponentProps<typeof DesignFloatingPanel>, "inspector" | "card" | "calm" | "layersExpanded" | "layers" | "info">;

/** One workbench layout. The document owner supplies the available actions,
 * inspector content and painting backend. */
export function DesignCanvasSurface({
  workspaceId, active, surfaceRef, navigation, panelVisible, onTogglePanel, panel,
  children, cards, overlay, dialogs, onlyCanvas = false, ...events
}: React.HTMLAttributes<HTMLElement> & {
  workspaceId: string | null;
  active: boolean;
  surfaceRef: React.RefObject<HTMLElement>;
  navigation: DesignNavigation | null;
  panelVisible: boolean;
  onTogglePanel: () => void;
  panel: Panel | null;
  /** What floats over the canvas beside the panel. */
  cards?: React.ReactNode;
  overlay?: React.ReactNode;
  /** Everything around the design is put away. */
  onlyCanvas?: boolean;
  dialogs?: React.ReactNode;
}) {
  const panelRef = useRef<HTMLElement>(null);
  const toggle = useCallback(() => {
    if (panelVisible && panelRef.current?.contains(document.activeElement)) {
      surfaceRef.current?.querySelector<HTMLElement>("[data-design-canvas-viewport]")?.focus({ preventScroll: true });
    }
    onTogglePanel();
  }, [panelVisible, surfaceRef, onTogglePanel]);
  useDesignSurfaceChord("\\", active, workspaceId, surfaceRef, toggle);

  return (
    <section
      ref={surfaceRef}
      {...(!active ? { inert: "" } : {})}
      data-design-workspace-surface=""
      data-design-workspace-id={workspaceId ?? undefined}
      data-design-panel={panelVisible ? "open" : "closed"}
      data-design-only-canvas={onlyCanvas ? "" : undefined}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-bg1"
      aria-label="Design workspace"
      {...events}
    >
      {workspaceId && navigation && (
        <DesignDirectoryPill {...navigation} workspaceId={workspaceId} active={active}
          panelVisible={panelVisible} onTogglePanel={toggle} />
      )}
      <div data-design-canvas-area="" className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div className="contents" {...(overlay ? { inert: "" } : {})}>{children}</div>
        {panel && <DesignFloatingPanel {...panel} ref={panelRef} workspaceId={workspaceId} active={active} visible={panelVisible} />}
        {cards}
        {overlay}
      </div>
      {dialogs}
    </section>
  );
}
