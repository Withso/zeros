// ============================================
// COMPONENT: DesignDirectoryPill
// PURPOSE: Secondary Design toolbar: the directory switcher on the left; zoom,
//          Design system and the Properties toggle on the right. The page
//          picker follows the directory as "/ <page>". The
//          component name and DOM hooks remain compatible. In the new Design
//          tab the same stands in the two upper corners of the canvas.
// USED IN: DesignWorkspaceColumn
// ============================================

import { DesignPanelToggle } from "./design-canvas-controls";
import React, { useEffect, useRef } from "react";
import { BookOpen, Search } from "./design-icons";

import type { Workspace } from "../../platform/git";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import {
  designDirectoryTargetKeyForWorkspace,
  useDesignDirectoryTarget,
} from "../../state/design-directory-target";
import { useShortcutAriaKeys, useShortcutText } from "../../state/shortcuts";

import { observeDesignCanvasPaint } from "./design-canvas-camera";
import type { DesignCanvasRect, DesignViewport } from "./design-canvas-math";
import { DesignDirectoryMenu } from "./design-directory-menu";
import { DesignZoomMenu } from "./design-zoom-menu";
import { DESIGN_FRAME_NAME_LINE } from "./design-selection-placement";
import type { DesignCanvasZoomActions } from "./design-workspace-types";
import { IconButton, PanelHeader, Tooltip } from "../../shared/ui/primitives";
import { WorkbenchTabToolbar } from "../../shell/workbench/tab-status";

function RegisteredDirectory({ workspace, active, changeable }: { workspace: Workspace; active: boolean; changeable: boolean }) {
  const directory = useDesignDirectoryTarget(
    designDirectoryTargetKeyForWorkspace(workspace.id),
    { enabled: active },
  );
  return (
    <DesignDirectoryMenu
      key={isCloudWorkspace(workspace.id) ? workspace.id : undefined}
      workspace={workspace}
      active={active}
      name={directory.data?.directory ?? "Design"}
      changeable={changeable && !!directory.data?.exists}
    />
  );
}

export interface DesignNavigation {
  directory: { workspace: Workspace } | { menu: React.ReactNode };
  page?: React.ReactNode;
  afterPage?: React.ReactNode;
  actions?: React.ReactNode;
  findings?: { total: number; errors: number };
  designSystemOpen?: boolean;
  onToggleDesignSystem?: () => void;
  zoomActionsRef: React.MutableRefObject<DesignCanvasZoomActions | null>;
  cameraZoom?: number;
  onActionsSlot?: (slot: HTMLElement | null) => void;
  /** The new Design tab: words in the corners of the canvas, over these frames. */
  corners?: { frames: readonly (DesignCanvasRect & { file: string })[]; ownBackground: boolean };
  onCommands?: () => void;
}

/** Plain words, which get a ground where a frame lies under them, or where the
 * canvas has a color of its own they might not be read on. */
function DesignCorners({ frames, ownBackground, left, right, ...header }: NonNullable<DesignNavigation["corners"]> & {
  left: React.ReactNode;
  right: React.ReactNode;
} & React.HTMLAttributes<HTMLDivElement>) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const header = ref.current;
    const world = header?.closest("[data-design-workspace-surface]")?.querySelector<HTMLDivElement>("[data-design-canvas-world]");
    if (!header || !world) return;
    const corners = [...header.querySelectorAll<HTMLElement>("[data-design-corner]")];
    // Measured only when a word or the tab changes its size: while the canvas
    // moves nothing here may ask for a new layout.
    let places: { x: number; y: number; right: number; bottom: number }[] = [];
    let camera: DesignViewport | null = null;
    // A frame in a hand is ahead of its saved place, until that is known here.
    const moved = new Map<string, HTMLElement>();
    const update = () => {
      if (!camera) return;
      const { zoom, panX, panY } = camera;
      const rects = frames.map((frame) => {
        const style = moved.get(frame.file)?.style;
        return style ? { x: parseFloat(style.left), y: parseFloat(style.top), width: parseFloat(style.width), height: parseFloat(style.height) } : frame;
      });
      places.forEach(({ x, y, right, bottom }, index) => corners[index]!.toggleAttribute("data-ground", ownBackground || rects.some((frame) => {
        const left = frame.x * zoom + panX, top = frame.y * zoom + panY;
        return left < right && left + frame.width * zoom > x && top - DESIGN_FRAME_NAME_LINE < bottom && top + frame.height * zoom > y;
      })));
    };
    const sizes = new ResizeObserver(() => {
      places = corners.map((corner) => {
        const x = header.offsetLeft + corner.offsetLeft, y = header.offsetTop + corner.offsetTop;
        return { x, y, right: x + corner.offsetWidth, bottom: y + corner.offsetHeight };
      });
      update();
    });
    for (const part of [header, ...corners]) sizes.observe(part);
    const moves = new MutationObserver((records) => {
      for (const { target, attributeName } of records) if (attributeName !== "style") follow(target as HTMLElement);
      update();
    });
    const follow = (frame: HTMLElement) => {
      moved.set(frame.dataset.designFrame ?? "", frame);
      moves.observe(frame, { attributeFilter: ["style"] });
    };
    moves.observe(world, { subtree: true, attributeFilter: ["data-design-frame-gesture"] });
    world.querySelectorAll<HTMLElement>("[data-design-frame-gesture]").forEach(follow);
    const stop = observeDesignCanvasPaint(world, (next) => {
      camera = next;
      update();
    });
    return () => {
      stop();
      moves.disconnect();
      sizes.disconnect();
    };
  }, [frames, ownBackground]);
  return (
    <div ref={ref} {...header} className="zd-design-corners pointer-events-none absolute z-chrome flex items-start justify-between">
      <div data-design-corner="left" className="zd-design-corner pointer-events-auto flex min-w-0 items-center">{left}</div>
      <div data-design-corner="right" className="zd-design-corner pointer-events-auto flex shrink-0 items-center">{right}</div>
    </div>
  );
}

export function DesignDirectoryPill({
  workspaceId, active, panelVisible, onTogglePanel, directory, page, afterPage, actions,
  findings, designSystemOpen, onToggleDesignSystem, zoomActionsRef, cameraZoom, onActionsSlot, corners, onCommands,
}: DesignNavigation & {
  workspaceId: string;
  active: boolean;
  panelVisible: boolean;
  onTogglePanel: () => void;
}) {
  const commandsKeys = useShortcutText("command-palette"), commandsAriaKeys = useShortcutAriaKeys("command-palette");
  const place = (
    <>
      {"workspace" in directory
        ? <RegisteredDirectory workspace={directory.workspace} active={active} changeable={!!corners} />
        : directory.menu}
      {page ? (
        <>
          <span aria-hidden="true" className="zd-design-breadcrumb-separator">/</span>
          {page}
        </>
      ) : null}
      {afterPage}
    </>
  );
  const tools = (
    <>
      {/* The design system has no zoom; the canvas keeps its own. */}
      {designSystemOpen ? null : (
        <DesignZoomMenu
          workspaceId={cameraZoom === undefined ? workspaceId : null}
          {...(cameraZoom !== undefined ? { cameraZoom } : {})}
          disabled={!active}
          zoomActionsRef={zoomActionsRef}
        />
      )}
      {onToggleDesignSystem && (!corners || designSystemOpen) && <Tooltip label={designSystemOpen ? "Back to canvas" : "Design system"} shortcut={designSystemOpen ? "Esc" : undefined} side="bottom">
        <IconButton
          label="Design system"
          size="standard"
          className="hover:bg-bg1-hover"
          data-design-system-trigger=""
          aria-pressed={designSystemOpen}
          disabled={!active}
          onClick={onToggleDesignSystem}
        >
          <BookOpen />
        </IconButton>
      </Tooltip>}
      {onActionsSlot && !corners && <span ref={onActionsSlot} data-design-header-actions="" className="contents" />}
      {actions}
      {corners && onCommands && !designSystemOpen && <Tooltip label="Commands" shortcut={commandsKeys} side="bottom">
        <IconButton label="Commands" size="standard" data-design-commands="" disabled={!active} aria-keyshortcuts={commandsAriaKeys} onClick={onCommands}>
          <Search />
        </IconButton>
      </Tooltip>}
      <DesignPanelToggle workspaceId={workspaceId} panelVisible={panelVisible} active={active}
        findings={corners ? undefined : findings} onTogglePanel={onTogglePanel} />
    </>
  );
  // The toolbar slot sits outside the Design surface, so the header names
  // its owner for Command-Z after one of its buttons takes focus.
  const owner = {
    role: "group",
    "aria-label": "Design directory",
    "data-design-directory-workspace": workspaceId,
    "data-design-history-owner": workspaceId,
    "data-design-controls": "",
  };
  if (corners && !designSystemOpen)
    return <DesignCorners {...corners} {...owner} data-design-directory-header="" left={place} right={tools} />;
  return (
    <WorkbenchTabToolbar>
      <PanelHeader {...owner} size="window" data-design-directory-header="" className="zd-design-directory-pill min-w-0">
        {place}
        <div className="ml-auto flex shrink-0 items-center gap-0.5">{tools}</div>
      </PanelHeader>
    </WorkbenchTabToolbar>
  );
}
