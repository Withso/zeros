// The owner's archived workspaces, read from the same keyed archive list as
// Home, plus any whose archive is still running: a section under the live ones
// with View › Show archived, or Group › Status's last group. Mounted only while
// one of those shows it, so the archive request never runs for users who keep
// both off.
import { useMemo, useState } from "react";
import type { Workspace } from "../platform/git";
import {
  archivedWorkspaceListCompleteForOrganization,
  filterRowsForOrganization,
  type PersonalCloudApplicability,
} from "../features/team/organization-capabilities";
import { restoreWorkspaceWithFeedback } from "../state/archive-actions";
import { selectArchivingRows, usePendingWorkspacesStore } from "../state/pending-workspaces";
import { findProjectForFolder, folderIsWithinRoot } from "../state/workspace-resolution";
import { selectActiveFolder, useWorkspaceStore } from "../state/store";
import { useArchivedWorkspaces, useProjects } from "../state/use-projects";
import { useOpenWorkspace } from "../state/use-open-workspace";
import { useWarmWorkspaceHistory } from "../state/use-warm-workspace-history";
import { SidebarArchivedWorkspaceRow } from "./sidebar-archived-row";
import { workspaceLabel } from "./workspace-tabs";
import { SidebarGroupHeader } from "./sidebar-group-header";

const ARCHIVED_LIMIT = 20;

/** Confirmed archives and archives still in flight, newest first. A confirmed
 * row replaces its in-flight one. */
export function sidebarArchivedRows(
  confirmed: readonly Workspace[],
  archiving: readonly Workspace[],
): Workspace[] {
  const ids = new Set(confirmed.map((row) => row.id));
  return [...archiving.filter((row) => !ids.has(row.id)), ...confirmed]
    .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))
    .slice(0, ARCHIVED_LIMIT);
}

export function SidebarArchivedSection({
  variant,
  organization,
  personalCloudApplicability,
  collapsed,
  compact,
  showProjectName = false,
  onToggle,
}: {
  /** A section after the live ones, or the last group inside My workspaces. */
  variant: "section" | "group";
  organization: Parameters<typeof filterRowsForOrganization>[1];
  personalCloudApplicability: PersonalCloudApplicability;
  collapsed: boolean;
  compact: boolean;
  showProjectName?: boolean;
  onToggle: (collapsed: boolean) => void;
}) {
  const { workspaces, localComplete, cloudComplete } = useArchivedWorkspaces();
  const resolved = archivedWorkspaceListCompleteForOrganization(
    localComplete,
    cloudComplete,
    organization,
    personalCloudApplicability,
  );
  const archivingRows = usePendingWorkspacesStore((state) => state.archivingRows);
  const archiving = useMemo(() => selectArchivingRows({ archivingRows }), [archivingRows]);
  const { projects } = useProjects();
  const openWorkspace = useOpenWorkspace();
  const warmHistory = useWarmWorkspaceHistory();
  const activeFolder = useWorkspaceStore((state) => state.activePage === "workspace" ? selectActiveFolder(state) : null);
  const [restoring, setRestoring] = useState<ReadonlySet<string>>(() => new Set());
  const rows = useMemo(
    () => sidebarArchivedRows(
      filterRowsForOrganization(workspaces, organization),
      filterRowsForOrganization(archiving, organization),
    ),
    [archiving, organization, workspaces],
  );
  // Group › Status drops empty groups; Archived is one of them. The section
  // stays, since the user turned View › Show archived on to see it.
  if (variant === "group" && resolved && rows.length === 0) return null;
  const listId = variant === "section" ? "sidebar-section-archived" : "sidebar-group-archived";
  const unarchive = (workspace: Workspace) => {
    if (restoring.has(workspace.id)) return;
    setRestoring((prev) => new Set(prev).add(workspace.id));
    void restoreWorkspaceWithFeedback(workspace, {
      label: workspaceLabel(workspace),
      onSettled: () => setRestoring((prev) => {
        const next = new Set(prev);
        next.delete(workspace.id);
        return next;
      }),
      onRestored: (result) => openWorkspace(result.workspace),
    });
  };
  return (
    <>
      <SidebarGroupHeader
        level={variant}
        label="Archived"
        count={resolved ? rows.length : undefined}
        expanded={!collapsed}
        controls={listId}
        onToggle={() => onToggle(!collapsed)}
        className={variant === "section" ? "mt-1" : undefined}
        {...(variant === "section" ? { "data-sidebar-section": "archived" } : { "data-sidebar-group": "group:archived" })}
      />
      <div id={listId} role="group" aria-label="Archived workspaces" className="flex flex-col gap-0.5 empty:hidden">
        {!collapsed && rows.map((workspace) => (
          <SidebarArchivedWorkspaceRow
            key={workspace.id}
            workspace={workspace}
            project={projects.find((project) => project.repoSlug === workspace.repoSlug) ??
              findProjectForFolder(workspace.repoRoot, projects)}
            active={!!activeFolder && folderIsWithinRoot(activeFolder, workspace.path)}
            grouped={variant === "group"}
            compact={compact}
            showProjectName={showProjectName}
            restoring={restoring.has(workspace.id)}
            onOpen={openWorkspace}
            onWarm={warmHistory}
            onUnarchive={unarchive}
          />
        ))}
        {!collapsed && resolved && rows.length === 0 && (
          <div className="text-fg3 px-2 py-1.5 text-xs" role="status">No archived workspaces</div>
        )}
      </div>
    </>
  );
}
