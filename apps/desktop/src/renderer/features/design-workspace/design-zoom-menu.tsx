// ============================================
// COMPONENT: DesignZoomMenu
// PURPOSE: The canvas zoom percentage and its menu, in the Design toolbar
// USED IN: DesignDirectoryPill
// ============================================

import React, { useEffect, useRef, useState } from "react";

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
  Input,
} from "../../shared/ui/primitives";

import {
  DEFAULT_DESIGN_WORKSPACE_VIEW,
  DESIGN_MAX_ZOOM,
  DESIGN_MIN_ZOOM,
  useDesignWorkspaceUiStore,
} from "./state/design-workspace-ui";
import type { DesignCanvasZoomActions } from "./design-workspace-types";

const DESIGN_ZOOM_MENU_STEPS = [0.5, 1, 2] as const;

/** Shift+0/1/2 are handled on the canvas, not by this menu. */
export function DesignZoomMenu({
  workspaceId,
  disabled,
  zoomActionsRef,
  cameraZoom,
}: {
  cameraZoom?: number;
  workspaceId: string | null;
  disabled: boolean;
  zoomActionsRef: React.MutableRefObject<DesignCanvasZoomActions | null>;
}) {
  const savedZoom = useDesignWorkspaceUiStore((state) =>
    workspaceId
      ? (state.byWorkspace[workspaceId]?.zoom ?? DEFAULT_DESIGN_WORKSPACE_VIEW.zoom)
      : DEFAULT_DESIGN_WORKSPACE_VIEW.zoom,
  );
  const zoom = cameraZoom ?? savedZoom;
  const historyOwner = workspaceId ?? undefined;
  const percentage = Math.round(zoom * 100);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(String(percentage));
  const inputRef = useRef<HTMLInputElement>(null);
  // As in Figma, the menu opens with its percentage selected for typing; the
  // menu focuses itself on mount, so the field takes focus a frame later.
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => inputRef.current?.select());
    return () => cancelAnimationFrame(frame);
  }, [open]);
  const commitDraft = () => {
    const match = /^(\d+(?:[.,]\d*)?|[.,]\d+)\s*%?$/.exec(draft.trim());
    const value = match ? Number(match[1]!.replace(",", ".")) : NaN;
    if (Number.isFinite(value) && value > 0) zoomActionsRef.current?.zoomTo(value / 100);
    setOpen(false);
  };
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        if (next) setDraft(String(percentage));
        setOpen(next);
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          className="text-fg2 h-7 min-w-12 px-2 text-xs tabular-nums"
          disabled={disabled}
          aria-label={`Canvas zoom ${percentage}%`}
        >
          {percentage}%
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        data-design-history-owner={historyOwner}
        align="end"
        className="w-48"
      >
        <div className="p-1">
          <Input
            ref={inputRef}
            size="compact"
            aria-label="Zoom percentage"
            inputMode="decimal"
            className="text-xs tabular-nums"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              // The menu's typeahead and arrow keys must not take the field's keys.
              if (event.key !== "Escape") event.stopPropagation();
              if (event.key === "Enter") {
                event.preventDefault();
                commitDraft();
              } else if (
                event.key === "ArrowDown" &&
                !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey
              ) {
                event.preventDefault();
                event.currentTarget
                  .closest('[role="menu"]')
                  ?.querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled])')
                  ?.focus();
              }
            }}
          />
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={zoom >= DESIGN_MAX_ZOOM}
          aria-label="Zoom in"
          onSelect={() => zoomActionsRef.current?.zoomIn()}
        >
          <span>Zoom in</span>
          <DropdownMenuShortcut>+</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={zoom <= DESIGN_MIN_ZOOM}
          aria-label="Zoom out"
          onSelect={() => zoomActionsRef.current?.zoomOut()}
        >
          <span>Zoom out</span>
          <DropdownMenuShortcut>−</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem aria-label="Zoom to fit" onSelect={() => zoomActionsRef.current?.zoomToFit()}>
          <span>Zoom to fit</span>
          <DropdownMenuShortcut>⇧1</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem aria-label="Zoom to selection" onSelect={() => zoomActionsRef.current?.zoomToSelection()}>
          <span>Zoom to selection</span>
          <DropdownMenuShortcut>⇧2</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {DESIGN_ZOOM_MENU_STEPS.map((step) => (
          <DropdownMenuItem
            key={step}
            aria-label={`Zoom to ${step * 100}%`}
            onSelect={() => zoomActionsRef.current?.zoomTo(step)}
          >
            <span>Zoom to {step * 100}%</span>
            {step === 1 ? <DropdownMenuShortcut>⇧0</DropdownMenuShortcut> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
