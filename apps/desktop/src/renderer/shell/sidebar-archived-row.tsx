// An archived workspace in the sidebar: the live row's layout in every density
// (Compact, two lines, three), with the name in fg3 to set it apart. It carries
// no agent loader, status word or dot, so line 2 shows the archive time and
// pull requests. Choosing it opens its read-only history; hover offers Unarchive.
import { Folder, PenTool, RotateCcw } from "lucide-react";
import type { Workspace } from "../platform/git";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { formatCompactAge } from "../features/agent/format-age";
import { localWorkShowsEverywhere } from "../features/team/organization-capabilities";
import { isLocalMainWorkspace } from "../state/local-main-workspace";
import type { Project } from "../state/projects-store";
import { NOT_CONNECTED } from "../features/remote-hosts/remote-chat-words";
import type { RemoteMachine } from "../features/remote-hosts/remote-workspaces-sync";
import { cn } from "../shared/ui/cn";
import { ZerosSpinner } from "../shared/ui/loading";
import { Button } from "../shared/ui/primitives/button";
import { IconButton } from "../shared/ui/primitives/icon-button";
import { Tooltip } from "../shared/ui/primitives/tooltip";
import { prMarkGroups, prMarkLayout, workspacePullRequests } from "./sidebar-view-model";
import { SIDEBAR_ROW_META_TEXT_CLS, SidebarPlacementIcon, machineAway, SidebarPrMarks, SidebarWorkspaceRowMeta } from "./sidebar-workspace-row-meta";
import {
  COMPACT_PR_END_CLS,
  GLYPH_BOX_CLS,
  SIDEBAR_WORKSPACE_ACTION_OVERLAY_CLS,
  SIDEBAR_WORKSPACE_COMPACT_ROW_CLS,
  SIDEBAR_WORKSPACE_CONTENT_CLS,
  SIDEBAR_WORKSPACE_FLAT_INSET_CLS,
  SIDEBAR_WORKSPACE_GROUPED_INSET_CLS,
  SIDEBAR_WORKSPACE_OPEN_BUTTON_CLS,
  SIDEBAR_WORKSPACE_ROW_CLS,
  SIDEBAR_WORKSPACE_TRAILING_CLS,
  SIDEBAR_WORKSPACE_TWO_LINE_ACTION_CLS,
  SIDEBAR_WORKSPACE_TWO_LINE_ROW_CLS,
  WorkspaceProjectIcon,
} from "./sidebar-workspace-row";
import { workspaceLabel } from "./workspace-tabs";

// Dim at rest to set it apart from live rows; hover lifts it a tier and the
// open row reads fg1, like any selected navigation row.
const ARCHIVED_NAME_CLS =
  "min-w-0 truncate text-fg3 group-hover/workspace:text-fg2 group-focus-within/workspace:text-fg2 group-data-[active=true]/workspace:text-fg1";

export function SidebarArchivedWorkspaceRow({
  workspace,
  machine,
  project,
  repositoryName,
  active,
  grouped,
  compact,
  showProjectName,
  restoring,
  onOpen,
  onWarm,
  onUnarchive,
}: {
  workspace: Workspace;
  /** The other computer it is on, which can bring it back only while it is connected. */
  machine?: RemoteMachine;
  project: Project | null;
  /** Its repository's name there, for one that no project here stands for. */
  repositoryName?: string;
  /** Its history is the open view. */
  active: boolean;
  grouped: boolean;
  compact: boolean;
  /** The project name as a third line (never in Compact). */
  showProjectName: boolean;
  restoring: boolean;
  onOpen: (workspace: Workspace) => void;
  /** Pointer or focus intent warms its history before the click. */
  onWarm: (workspace: Workspace) => void;
  onUnarchive: (workspace: Workspace) => void;
}) {
  const twoLine = !compact;
  const label = workspaceLabel(workspace);
  const cloud = isCloudWorkspace(workspace.path);
  const pulls = workspacePullRequests(workspace);
  const groups = prMarkGroups(pulls);
  const at = workspace.archivedAt ?? workspace.lastActiveAt ?? workspace.createdAt;
  const projectName = showProjectName && twoLine ? (workspace.project?.name ?? project?.name ?? repositoryName ?? null) : null;
  const lead = isLocalMainWorkspace(workspace)
    ? <Folder className="size-3.5" strokeWidth={1.25} />
    : workspace.kind === "design"
      ? <PenTool className="size-3.5" strokeWidth={1.25} />
      : project
        ? <WorkspaceProjectIcon project={project} />
        : <Folder className="size-3.5" strokeWidth={1.25} />;
  return (
    <div
      className={cn(
        SIDEBAR_WORKSPACE_ROW_CLS,
        compact ? SIDEBAR_WORKSPACE_COMPACT_ROW_CLS : SIDEBAR_WORKSPACE_TWO_LINE_ROW_CLS,
        grouped ? SIDEBAR_WORKSPACE_GROUPED_INSET_CLS : SIDEBAR_WORKSPACE_FLAT_INSET_CLS,
      )}
      data-active={active}
      data-compact={compact}
      data-sidebar-archived={workspace.id}
      data-workspace-id={workspace.id}
      onPointerEnter={() => { if (!machine) onWarm(workspace); }}
      onFocus={() => { if (!machine) onWarm(workspace); }}
    >
      <Button
        type="button"
        variant="ghost"
        className={SIDEBAR_WORKSPACE_OPEN_BUTTON_CLS}
        aria-current={active ? "page" : undefined}
        aria-label={machine ? `${label}, archived, ${machine.name}` : `${label}, archived`}
        onClick={() => onOpen(workspace)}
      />
      <span className={cn(SIDEBAR_WORKSPACE_CONTENT_CLS, twoLine && "h-auto items-start")}>
        <span className={GLYPH_BOX_CLS} aria-hidden="true" data-sidebar-lead="logo">{lead}</span>
        <span className={twoLine ? "flex min-w-0 flex-1 flex-col gap-0.5" : "contents"}>
          <span className={twoLine ? "flex h-4.5 min-w-0 items-center gap-2" : "contents"}>
            <span className={ARCHIVED_NAME_CLS} data-sidebar-archived-name>{label}</span>
            {compact && (!!machine || localWorkShowsEverywhere()) && (
              <span className="text-fg3 inline-flex shrink-0">
                <SidebarPlacementIcon cloud={cloud} cloudStatus={null} machine={!!machine} />
              </span>
            )}
            {compact && (
              <span className={cn(SIDEBAR_WORKSPACE_TRAILING_CLS, "ml-auto")}>
                {pulls.length > 0 && (
                  <span className="text-3xxs inline-flex shrink-0 items-center">
                    <SidebarPrMarks groups={groups} layout={prMarkLayout(groups, 0, true)} />
                  </span>
                )}
                <span className={pulls.length > 0 ? COMPACT_PR_END_CLS : "contents"}>
                  <span className={cn(SIDEBAR_ROW_META_TEXT_CLS, "text-3xxs shrink-0 tabular-nums")}>{machineAway(machine) ?? formatCompactAge(at)}</span>
                </span>
              </span>
            )}
          </span>
          {twoLine && (
            <SidebarWorkspaceRowMeta
              workspace={workspace}
              machine={machine}
              pulls={pulls}
              status={null}
              cloud={cloud}
              cloudStatus={null}
              updatedAt={at}
            />
          )}
          {projectName && (
            <span className={cn(SIDEBAR_ROW_META_TEXT_CLS, "truncate text-3xxs leading-4")} data-sidebar-project-name>{projectName}</span>
          )}
        </span>
      </span>
      <span
        className={cn(
          SIDEBAR_WORKSPACE_ACTION_OVERLAY_CLS,
          twoLine && SIDEBAR_WORKSPACE_TWO_LINE_ACTION_CLS,
          restoring && "opacity-100",
        )}
      >
        <Tooltip label={machine && !machine.connected ? NOT_CONNECTED : "Unarchive"} side="right">
          <IconButton
            type="button"
            size="compact"
            className="pointer-events-auto shrink-0"
            label={`Unarchive ${label}`}
            disabled={restoring}
            aria-disabled={machine && !machine.connected ? true : undefined}
            onClick={(event) => {
              event.stopPropagation();
              onUnarchive(workspace);
            }}
            onKeyDown={(event) => event.stopPropagation()}
          >
            {restoring ? <ZerosSpinner size={12} /> : <RotateCcw className="size-3.5" strokeWidth={1.25} />}
          </IconButton>
        </Tooltip>
      </span>
    </div>
  );
}
