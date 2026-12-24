// ============================================
// COMPONENT: DesignDirectoryPill
// PURPOSE: Secondary Design toolbar: the directory switcher on the left; zoom,
//          Design system and the Properties toggle on the right. The page
//          picker follows the directory as "/ <page>". The
//          component name and DOM hooks remain compatible.
// USED IN: DesignWorkspaceColumn
// ============================================

import { DesignPanelToggle } from "./design-canvas-controls";
import React from "react";
import { BookOpen } from "./design-icons";

import type { Workspace } from "../../platform/git";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import {
  designDirectoryTargetKeyForWorkspace,
  useDesignDirectoryTarget,
} from "../../state/design-directory-target";

import { DesignDirectoryMenu } from "./design-directory-menu";
import { DesignZoomMenu } from "./design-zoom-menu";
import type { DesignCanvasZoomActions } from "./design-workspace-types";
import { IconButton, PanelHeader, Tooltip } from "../../shared/ui/primitives";
import { WorkbenchTabToolbar } from "../../shell/workbench/tab-status";

function RegisteredDirectory({ workspace, active }: { workspace: Workspace; active: boolean }) {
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
}

export function DesignDirectoryPill({
  workspaceId, active, panelVisible, onTogglePanel, directory, page, afterPage, actions,
  findings, designSystemOpen, onToggleDesignSystem, zoomActionsRef, cameraZoom, onActionsSlot,
}: DesignNavigation & {
  workspaceId: string;
  active: boolean;
  panelVisible: boolean;
  onTogglePanel: () => void;
}) {
  return (
    // The toolbar slot sits outside the Design surface, so the header names
    // its owner for Command-Z after one of its buttons takes focus.
    <WorkbenchTabToolbar>
      <PanelHeader
        size="window"
        role="group"
        aria-label="Design directory"
        data-design-directory-header=""
        data-design-directory-workspace={workspaceId}
        data-design-history-owner={workspaceId}
        data-design-controls=""
        className="zd-design-directory-pill min-w-0"
      >
        {"workspace" in directory
          ? <RegisteredDirectory workspace={directory.workspace} active={active} />
          : directory.menu}
        {page ? (
          <>
            <span aria-hidden="true" className="zd-design-breadcrumb-separator">/</span>
            {page}
          </>
        ) : null}
        {afterPage}
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {/* The design system has no zoom; the canvas keeps its own. */}
          {designSystemOpen ? null : (
            <DesignZoomMenu
              workspaceId={cameraZoom === undefined ? workspaceId : null}
              {...(cameraZoom !== undefined ? { cameraZoom } : {})}
              disabled={!active}
              zoomActionsRef={zoomActionsRef}
            />
          )}
          {onToggleDesignSystem && <Tooltip label={designSystemOpen ? "Back to canvas" : "Design system"} shortcut={designSystemOpen ? "Esc" : undefined} side="bottom">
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
          {onActionsSlot && <span ref={onActionsSlot} data-design-header-actions="" className="contents" />}
          {actions}
          <DesignPanelToggle workspaceId={workspaceId} panelVisible={panelVisible} active={active}
            findings={findings} onTogglePanel={onTogglePanel} />
        </div>
      </PanelHeader>
    </WorkbenchTabToolbar>
  );
}
