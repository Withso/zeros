// ============================================
// COMPONENT: DesignDirectoryPill
// PURPOSE: Secondary Design toolbar: the directory switcher on the left; zoom,
//          Design system and the Properties toggle on the right. The page
//          picker follows the directory as "/ <page>". The
//          component name and DOM hooks remain compatible.
// USED IN: DesignWorkspaceColumn
// ============================================

import React from "react";
import { BookOpen, SlidersHorizontal } from "lucide-react";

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
import { cn } from "../../shared/ui/cn";
import { WorkbenchTabToolbar } from "../../shell/workbench/tab-status";

export function DesignDirectoryPill({
  workspace,
  active,
  panelVisible,
  onTogglePanel,
  findings,
  designSystemOpen,
  onToggleDesignSystem,
  zoomActionsRef,
  onActionsSlot,
  page,
}: {
  workspace: Workspace;
  /** Hidden retained surfaces keep their directory read and menu inert. */
  active: boolean;
  panelVisible: boolean;
  onTogglePanel: () => void;
  /** Lint findings on the active page's frames. */
  findings?: { total: number; errors: number };
  designSystemOpen: boolean;
  onToggleDesignSystem: () => void;
  zoomActionsRef: React.MutableRefObject<DesignCanvasZoomActions | null>;
  /** Where the canvas mounts the tools it owns: their state lives with it. */
  onActionsSlot: (slot: HTMLElement | null) => void;
  /** The active page's picker; absent until the directory's pages load. */
  page?: React.ReactNode;
}) {
  const directory = useDesignDirectoryTarget(
    designDirectoryTargetKeyForWorkspace(workspace.id),
    { enabled: active },
  );
  return (
    <WorkbenchTabToolbar>
      <PanelHeader
        size="window"
        role="group"
        aria-label="Design directory"
        data-design-directory-header=""
        data-design-directory-workspace={workspace.id}
        data-design-controls=""
        className="zd-design-directory-pill min-w-0"
      >
        <DesignDirectoryMenu
          key={isCloudWorkspace(workspace.id) ? workspace.id : undefined}
          workspace={workspace}
          active={active}
          name={directory.data?.directory ?? "Design"}
        />
        {page ? (
          <>
            <span aria-hidden="true" className="zd-design-breadcrumb-separator">/</span>
            {page}
          </>
        ) : null}
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {/* The design system has no zoom; the canvas keeps its own. */}
          {designSystemOpen ? null : (
            <DesignZoomMenu
              workspaceId={workspace.id}
              disabled={!active}
              zoomActionsRef={zoomActionsRef}
            />
          )}
          <Tooltip label={designSystemOpen ? "Back to canvas" : "Design system"} shortcut={designSystemOpen ? "Esc" : undefined} side="bottom">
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
          </Tooltip>
          <span ref={onActionsSlot} data-design-header-actions="" className="contents" />
          <Tooltip
            label={
              (panelVisible ? "Hide properties · ⌘\\" : "Properties · ⌘\\") +
              (findings?.total ? ` · ${findings.total} ${findings.total === 1 ? "finding" : "findings"} on this page` : "")
            }
            side="bottom"
          >
            <IconButton
              label="Toggle properties panel"
              size="standard"
              className="relative hover:bg-bg1-hover"
              aria-pressed={panelVisible}
              aria-controls={`design-panel-${workspace.id}`}
              disabled={!active}
              aria-keyshortcuts={"Meta+\\ Control+\\"}
              onClick={onTogglePanel}
            >
              <SlidersHorizontal />
              {findings?.total ? (
                <span
                  data-design-page-findings={findings.errors ? "error" : "warning"}
                  aria-hidden="true"
                  className={cn(
                    "pointer-events-none absolute top-1 right-1 size-1.5 rounded-full",
                    findings.errors ? "bg-red-text" : "bg-yellow-text",
                  )}
                />
              ) : null}
            </IconButton>
          </Tooltip>
        </div>
      </PanelHeader>
    </WorkbenchTabToolbar>
  );
}
