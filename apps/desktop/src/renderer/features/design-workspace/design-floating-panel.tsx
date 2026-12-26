// ============================================
// COMPONENT: DesignFloatingPanel
// PURPOSE: The floating right panel of the Design canvas: the inspector
//          or, under its Layers tab, the Layers tree, with a draggable width
// USED IN: DesignWorkspaceColumn
// ============================================

import React, { useCallback, useLayoutEffect, useRef, useState } from "react";

import { popoverBoundaryProps } from "../../shared/ui/popover-boundary";
import { cn } from "../../shared/ui/cn";

import { DesignPanelResizeHandle } from "./design-panel-resize-handle";
import {
  DESIGN_WORKSPACE_STYLE_WIDTH_DEFAULT,
  DESIGN_WORKSPACE_STYLE_WIDTH_KEY,
  DESIGN_WORKSPACE_STYLE_WIDTH_MAX,
  DESIGN_WORKSPACE_STYLE_WIDTH_MIN,
  DESIGN_WORKSPACE_STYLE_WIDTH_VAR,
  clampDesignWorkspaceStyleWidth,
  persistDesignWorkspaceStyleWidth,
  readPersistedDesignWorkspaceStyleWidth,
  sanitizeDesignWorkspaceStyleWidth,
} from "./design-workspace-width";

/** The Layers tab lives in the inspector's tab strip, its panel here. */
export function designLayersTabIds(workspaceId: string | null | undefined) {
  const base = workspaceId ? `design-panel-${workspaceId}` : "design-panel";
  return { tab: `${base}-layers-tab`, panel: `${base}-layers`, actions: `${base}-layers-actions` };
}

interface DesignFloatingPanelProps {
  workspaceId: string | null;
  active: boolean;
  /** Hidden stays mounted and inert: the inspector owns the document's save
   * and undo shortcuts, which must keep working with the panel put away. */
  visible: boolean;
  /** Shown as the small style card at a frame, which design-style-card-place.tsx
   * puts in its place. It is one element with the panel, so either one is
   * there, and saving, undo and the field keys have one owner. */
  card?: boolean;
  /** Its rows open cards beside it, so its parts end at its edge on their own. */
  calm?: boolean;
  /** The Layers tab is shown in place of the inspector's panels. */
  layersExpanded: boolean;
  layers: React.ReactNode;
  inspector: React.ReactNode;
  /** The frame info panel, at the inspector's foot; null mounts nothing. */
  info?: React.ReactNode;
}

export const DesignFloatingPanel = React.forwardRef<
  HTMLElement,
  DesignFloatingPanelProps
>(function DesignFloatingPanel(
  { workspaceId, active, visible, card = false, calm = card, layersExpanded, layers, inspector, info = null },
  forwardedRef,
) {
  const panelRef = useRef<HTMLElement | null>(null);
  const [width, setWidth] = useState(readPersistedDesignWorkspaceStyleWidth);
  const panelId = workspaceId ? `design-panel-${workspaceId}` : "design-panel";
  const layersTab = designLayersTabIds(workspaceId);

  const setPanelRef = useCallback(
    (element: HTMLElement | null) => {
      panelRef.current = element;
      if (typeof forwardedRef === "function") forwardedRef(element);
      else if (forwardedRef) forwardedRef.current = element;
    },
    [forwardedRef],
  );

  // The width is published on the Design surface itself, so the chrome that
  // ends beside the panel (the canvas tools and activity chip) resolves
  // the same clamped width from one variable.
  useLayoutEffect(() => {
    panelRef.current?.parentElement?.style.setProperty(
      DESIGN_WORKSPACE_STYLE_WIDTH_VAR,
      `${width}px`,
    );
  }, [width]);

  // Retained workspaces share this app-wide preference. Storage events cover
  // other windows; same-window commits also notify panels that stay mounted.
  useLayoutEffect(() => {
    const synchronize = (event: Event) => {
      if (
        event instanceof StorageEvent &&
        event.key !== DESIGN_WORKSPACE_STYLE_WIDTH_KEY &&
        event.key !== null
      ) {
        return;
      }
      const next =
        event instanceof CustomEvent
          ? sanitizeDesignWorkspaceStyleWidth(event.detail)
          : readPersistedDesignWorkspaceStyleWidth();
      panelRef.current?.parentElement?.style.setProperty(
        DESIGN_WORKSPACE_STYLE_WIDTH_VAR,
        `${next}px`,
      );
      setWidth(next);
      document.documentElement.style.setProperty(
        DESIGN_WORKSPACE_STYLE_WIDTH_VAR,
        `${next}px`,
      );
    };
    window.addEventListener("storage", synchronize);
    window.addEventListener(DESIGN_WORKSPACE_STYLE_WIDTH_KEY, synchronize);
    return () => {
      window.removeEventListener("storage", synchronize);
      window.removeEventListener(DESIGN_WORKSPACE_STYLE_WIDTH_KEY, synchronize);
    };
  }, []);

  const persistWidth = useCallback((next: number) => {
    const committed = persistDesignWorkspaceStyleWidth(next);
    setWidth(committed);
    panelRef.current?.parentElement?.style.setProperty(
      DESIGN_WORKSPACE_STYLE_WIDTH_VAR,
      `${committed}px`,
    );
    document.documentElement.style.setProperty(
      DESIGN_WORKSPACE_STYLE_WIDTH_VAR,
      `${committed}px`,
    );
    window.dispatchEvent(
      new CustomEvent(DESIGN_WORKSPACE_STYLE_WIDTH_KEY, { detail: committed }),
    );
  }, []);

  // While the width seam is held, the chrome that ends beside the panel
  // follows every frame; a cancelled drag returns to the committed width.
  const paintLiveWidth = useCallback(
    (next: number | null) => {
      panelRef.current?.parentElement?.style.setProperty(
        DESIGN_WORKSPACE_STYLE_WIDTH_VAR,
        `${next ?? width}px`,
      );
    },
    [width],
  );
  return (
    <aside
      ref={setPanelRef}
      id={panelId}
      data-design-floating-panel=""
      data-design-controls=""
      aria-label={card ? "Style" : "Properties"}
      data-design-card={card ? "style" : undefined}
      data-aside={card ? "" : undefined}
      data-design-panel-view={layersExpanded ? "layers" : "properties"}
      // A menu of the small card may be higher than the card, and one of a card
      // beside the panel is outside of the panel.
      {...(calm ? null : popoverBoundaryProps)}
      {...(!visible && !card ? { inert: "", "aria-hidden": true } : {})}
      className={cn(
        card ? "zd-design-card" : "zd-design-floating-panel",
        "bg-bg1 absolute flex min-h-0 flex-col",
        !calm && "overflow-hidden",
        !visible && !card && "hidden",
      )}
    >
      {card ? null : <DesignPanelResizeHandle
        active={active && visible}
        panelRef={panelRef}
        edge="left"
        value={width}
        defaultValue={DESIGN_WORKSPACE_STYLE_WIDTH_DEFAULT}
        minimum={DESIGN_WORKSPACE_STYLE_WIDTH_MIN}
        maximum={DESIGN_WORKSPACE_STYLE_WIDTH_MAX}
        clampValue={clampDesignWorkspaceStyleWidth}
        onCommit={persistWidth}
        onLivePaint={paintLiveWidth}
        ariaLabel="Resize properties panel"
        controlsId={panelId}
      />}
      {/* The inspector's tab strip names Layers too: under that tab the
          inspector folds to its tabs and selection header, and Layers
          takes the rest. */}
      <div
        data-design-inspector-slot=""
        className={cn("flex min-h-0 flex-col", layersExpanded ? "shrink-0" : "flex-1")}
      >
        {inspector}
      </div>
      {layersExpanded ? null : info}
      <div
        id={layersTab.panel}
        role="tabpanel"
        aria-labelledby={layersTab.tab}
        data-design-layers-slot=""
        className={cn("relative min-h-0 flex-1 flex-col", layersExpanded ? "flex" : "hidden")}
      >
        {layers}
      </div>
    </aside>
  );
});
