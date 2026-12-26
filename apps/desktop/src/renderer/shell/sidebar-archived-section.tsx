// The owner's archived workspaces, read from the same keyed archive list as
// Home, plus any whose archive is still running: a section under the live ones
// with View › Show archived, or Group › Status's last group. Mounted only while
// one of those shows it, so the archive request never runs for users who keep
// both off.
import { useEffect, useMemo, useRef, useState } from "react";
import { MoreHorizontal } from "lucide-react";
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
import type { MachineWorkspace } from "./sidebar-machine-workspace";
import { openRemoteWorkspace } from "../features/remote-hosts/open-remote-workspace";
import { NOT_CONNECTED } from "../features/remote-hosts/remote-chat-words";
import { toast } from "../shared/ui/primitives/elements";
import { Button } from "../shared/ui/primitives/button";
import { cn } from "../shared/ui/cn";

/** The section opens on the newest 20; Show more adds 10 at a time. */
export const ARCHIVED_FIRST_PAGE = 20;
export const ARCHIVED_PAGE = 10;
const NONE_ELSEWHERE: readonly MachineWorkspace[] = [];

/** Confirmed archives and archives still in flight, newest first. A confirmed
 * row replaces its in-flight one. */
export function sidebarArchivedRows(
  confirmed: readonly Workspace[],
  archiving: readonly Workspace[],
): Workspace[] {
  const ids = new Set(confirmed.map((row) => row.id));
  return [...archiving.filter((row) => !ids.has(row.id)), ...confirmed]
    .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0));
}

export function SidebarArchivedSection({
  variant,
  organization,
  personalCloudApplicability,
  elsewhere = NONE_ELSEWHERE,
  collapsed,
  compact,
  showProjectName = false,
  onToggle,
}: {
  /** A section after the live ones, or the last group inside My workspaces. */
  variant: "section" | "group";
  organization: Parameters<typeof filterRowsForOrganization>[1];
  personalCloudApplicability: PersonalCloudApplicability;
  /** Those on other computers, with the ones whose archive is still running. Nothing of them can be read, so a click unarchives. */
  elsewhere?: readonly MachineWorkspace[];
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
  const [limit, setLimit] = useState(ARCHIVED_FIRST_PAGE);
  const listRef = useRef<HTMLDivElement>(null);
  // A keyboard Show more hands focus to the first row it added; the control
  // itself may be gone.
  const [focusRow, setFocusRow] = useState<number | null>(null);
  useEffect(() => {
    if (focusRow === null) return;
    setFocusRow(null);
    listRef.current?.querySelectorAll("[data-sidebar-archived]")[focusRow]?.querySelector("button")?.focus();
  }, [focusRow]);
  const rows = useMemo(
    () => sidebarArchivedRows(
      [...filterRowsForOrganization(workspaces, organization), ...elsewhere.map((row) => row.workspace)],
      filterRowsForOrganization(archiving.filter((row) => row.placement !== "remote"), organization),
    ),
    [archiving, elsewhere, organization, workspaces],
  );
  const there = useMemo(() => new Map(elsewhere.map((row) => [row.workspace.id, row])), [elsewhere]);
  // Group › Status drops empty groups; Archived is one of them. The section
  // stays, since the user turned View › Show archived on to see it.
  if (variant === "group" && resolved && rows.length === 0) return null;
  const listId = variant === "section" ? "sidebar-section-archived" : "sidebar-group-archived";
  const shown = rows.slice(0, limit);
  const more = Math.min(ARCHIVED_PAGE, rows.length - shown.length);
  const unarchive = (workspace: Workspace) => {
    if (restoring.has(workspace.id)) return;
    const row = there.get(workspace.id);
    if (row && !row.machine.connected) {
      toast.info(NOT_CONNECTED);
      return;
    }
    setRestoring((prev) => new Set(prev).add(workspace.id));
    void restoreWorkspaceWithFeedback(workspace, {
      label: workspaceLabel(workspace),
      onSettled: () => setRestoring((prev) => {
        const next = new Set(prev);
        next.delete(workspace.id);
        return next;
      }),
      onRestored: (result) => row ? void openRemoteWorkspace(row.key) : openWorkspace(result.workspace),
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
      <div ref={listRef} id={listId} role="group" aria-label="Archived workspaces" className="flex flex-col gap-0.5 empty:hidden">
        {!collapsed && shown.map((workspace) => {
          const row = there.get(workspace.id);
          return (
            <SidebarArchivedWorkspaceRow
              key={workspace.id}
              workspace={workspace}
              machine={row?.machine}
              project={(row ? projects.find((project) => project.id === row.projectId) : projects.find((project) => project.repoSlug === workspace.repoSlug) ??
                findProjectForFolder(workspace.repoRoot, projects)) ?? null}
              repositoryName={row?.repository.name}
              active={!!activeFolder && folderIsWithinRoot(activeFolder, workspace.path)}
              grouped={variant === "group"}
              compact={compact}
              showProjectName={showProjectName}
              restoring={restoring.has(workspace.id)}
              onOpen={row ? unarchive : openWorkspace}
              onWarm={warmHistory}
              onUnarchive={unarchive}
            />
          );
        })}
        {!collapsed && more > 0 && (
          <Button
            type="button"
            variant="ghost"
            className={cn(
              "text-fg3 h-8 w-full justify-start gap-2 pr-2 font-normal hover:bg-(--surface-hover) hover:text-fg2",
              variant === "group" ? "pl-8" : "pl-2",
            )}
            data-sidebar-archived-more
            onClick={(event) => {
              if (event.detail === 0) setFocusRow(shown.length);
              setLimit(shown.length + ARCHIVED_PAGE);
            }}
          >
            <span className="inline-flex size-4 items-center justify-center" aria-hidden="true">
              <MoreHorizontal className="size-3.5" strokeWidth={1.25} />
            </span>
            {`Show ${more} more`}
          </Button>
        )}
        {!collapsed && resolved && rows.length === 0 && (
          <div className="text-fg3 px-2 py-1.5 text-xs" role="status">No archived workspaces</div>
        )}
      </div>
    </>
  );
}
