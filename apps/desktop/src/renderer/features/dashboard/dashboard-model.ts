import type { Workspace, WorkspaceStatus } from "../../platform/git";
import type { Project } from "../../state/projects-store";
import type { MachineWorkspace } from "../../shell/sidebar-machine-workspace";
import { parsePrSearch, workspaceMatchesPr } from "../../shell/pr/pr-url-match";
import { workspaceProjectKey } from "../../state/workspace-resolution";
import { projectDisplayName } from "../../state/project-identity";
import type { PendingWorkspaceCreate } from "../../state/pending-workspaces";
import type { ChatThread } from "../../state/store";
import { isLocalMainWorkspace } from "../../state/local-main-workspace";
import type { WorkspaceStatusChanges } from "../../state/workspace-status-change";
import { branchDisplayName } from "../../shared/lib/branch-name";
import { workspaceNumberName } from "../../shared/lib/workspace-name";
import { statusMeta } from "../../shared/lib/workspace-status";
import type { DashboardArchive, DashboardSort } from "./preferences";
import { NO_CREATOR } from "../../state/no-creator";

export interface DashboardRow {
  workspace: Workspace;
  project: Project | null;
  repoName: string;
  title: string;
  branch: string;
  lastActiveAt: number;
  hidden?: boolean;
  /** The other computer it is on, and whose it is there. */
  machine?: Pick<MachineWorkspace["machine"], "name" | "connected" | "paused">;
  ownerId?: string | null;
}

const collator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});
const timestamp = (value: number | null | undefined): number =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= 8_640_000_000_000_000
    ? value
    : 0;

/** A pending create's repository, named and drawn as its row will be once it lands. */
export function dashboardPendingRepository(
  pending: Pick<PendingWorkspaceCreate, "repoRoot" | "repoSlug" | "repository">,
  projectByOwner: ReadonlyMap<string, Project>,
  projectGroupOf?: (projectId: string) => readonly Project[] | undefined,
): { project: Project | null; repoName: string } {
  const own = projectByOwner.get(workspaceProjectKey(pending));
  const project = own ? (projectGroupOf?.(own.id)?.[0] ?? own) : null;
  return {
    project,
    repoName: project ? projectDisplayName(project, projectGroupOf) : pending.repository?.name ?? pending.repoSlug,
  };
}

type TitledChat = Pick<ChatThread, "folder" | "title" | "updatedAt" | "archived">;

/** What a list calls a workspace: its newest titled open chat's title, else its own, else its newest closed chat's, else its branch. */
export function workspaceTitles(chats: readonly TitledChat[]): (workspace: Workspace) => string {
  const open = new Map<string, { title: string; updatedAt: number }>(), closed: typeof open = new Map();
  for (const chat of chats) {
    const title = (chat.title ?? "").trim(), updatedAt = timestamp(chat.updatedAt), titles = chat.archived ? closed : open;
    if (!chat.folder || !title || title === "Untitled") continue;
    const previous = titles.get(chat.folder);
    if (!previous || updatedAt > previous.updatedAt) titles.set(chat.folder, { title, updatedAt });
  }
  return (workspace) => (isLocalMainWorkspace(workspace) ? ""
    : open.get(workspace.path)?.title || workspace.title?.trim() || closed.get(workspace.path)?.title) || branchDisplayName(workspace.branch);
}

/** One aggregate join shared by the board and list; no per-row reads. */
export function dashboardRowBuilder(
  projects: readonly Project[],
  chats: readonly TitledChat[],
  activity: ReadonlyMap<string, number>,
  /** unified-workspaces: a repository's sides read as its default folder. */
  projectGroupOf?: (projectId: string) => readonly Project[] | undefined,
): (workspace: Workspace) => DashboardRow {
  const projectByOwner = new Map(projects.map(project => [workspaceProjectKey(project), project]));
  const titleOf = workspaceTitles(chats);
  return (workspace) => {
    const branch = branchDisplayName(workspace.branch);
    const own = projectByOwner.get(workspaceProjectKey(workspace));
    const project = own ? (projectGroupOf?.(own.id)?.[0] ?? own) : null;
    return {
      workspace,
      project,
      repoName: project ? projectDisplayName(project, projectGroupOf) : workspace.repoSlug,
      title: titleOf(workspace),
      branch,
      lastActiveAt: Math.max(
        timestamp(workspace.createdAt),
        timestamp(workspace.lastActiveAt),
        timestamp(workspace.archivedAt),
        timestamp(activity.get(workspace.id)),
      ),
    };
  };
}

/** A workspace on another computer, under the project its GitHub repository belongs to here. */
export function dashboardMachineRow(
  row: MachineWorkspace,
  toRow: (workspace: Workspace) => DashboardRow,
  projects: readonly Project[],
  projectGroupOf?: (projectId: string) => readonly Project[] | undefined,
): DashboardRow {
  const own = projects.find((project) => project.id === row.projectId) ?? null;
  const project = own ? (projectGroupOf?.(own.id)?.[0] ?? own) : null;
  return {
    ...toRow(row.workspace),
    project,
    repoName: project ? projectDisplayName(project, projectGroupOf) : row.repository.name,
    machine: row.machine,
    ownerId: row.ownerId ?? null,
  };
}

/** A workspace whose new status is still being saved is shown with it, whatever a list read meanwhile says. A change
 * here counts as activity from the start, as the list will count it; another computer's own list doesn't. */
export function dashboardRowsWithChanges(
  rows: readonly DashboardRow[],
  changes: WorkspaceStatusChanges,
): readonly DashboardRow[] {
  if (changes.size === 0) return rows;
  return rows.map((row) => {
    const change = changes.get(row.workspace.id);
    return change
      ? {
          ...row,
          workspace: { ...row.workspace, status: change.status },
          lastActiveAt: row.machine ? row.lastActiveAt : Math.max(row.lastActiveAt, change.at),
        }
      : row;
  });
}

/** Where a workspace's card lands among a column's, once it has that column's status. */
export function dashboardLanding(
  rows: readonly DashboardRow[],
  workspaceId: string,
  status: WorkspaceStatus,
  sort: DashboardSort,
): number {
  const moved = dashboardRowsWithChanges(rows, new Map([[workspaceId, { status, at: Date.now() }]]));
  return filterDashboardRows(moved, null, "", sort)
    .filter((row) => row.workspace.archivedAt == null && statusMeta(row.workspace.status).value === status)
    .findIndex((row) => row.workspace.id === workspaceId);
}

/** Archive is a durable flag. Missing folders and sleeping cloud VMs are not
 * archives, and remain reachable while archived workspaces are hidden. */
export function dashboardRowsForArchive(
  rows: readonly DashboardRow[],
  archive: DashboardArchive,
): DashboardRow[] {
  return rows.filter(
    (row) =>
      archive === "all" ||
      (archive === "archived"
        ? row.workspace.archivedAt != null
        : row.workspace.archivedAt == null),
  );
}

function matchesQuery(
  query: string,
  fields: readonly (string | number | null | undefined)[],
): boolean {
  const terms = query.normalize("NFC").trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const haystack = fields
    .filter((value) => value != null)
    .join(" ")
    .normalize("NFC")
    .toLocaleLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export function filterDashboardRows(
  rows: readonly DashboardRow[],
  repoSlug: string | null,
  query: string,
  sort: DashboardSort,
): DashboardRow[] {
  const pr = parsePrSearch(query);
  return rows
    .filter((row) => {
      if (repoSlug && (row.machine ? row.project?.repoSlug : row.workspace.repoSlug) !== repoSlug) return false;
      if (pr) return !row.machine && workspaceMatchesPr(pr, row.workspace, row.project?.originUrl);
      return matchesQuery(query, [
        row.title,
        row.workspace.title,
        row.branch,
        row.workspace.branch,
        row.repoName,
        // A computer's row has no slug here, only its key.
        row.machine ? row.machine.name : row.workspace.repoSlug,
        row.workspace.prNumber == null ? null : `#${row.workspace.prNumber}`,
        workspaceNumberName(row.workspace),
      ]);
    })
    .sort((a, b) => {
      const byName = () => collator.compare(a.title, b.title);
      const primary =
        sort === "name"
          ? byName()
          : sort === "repository"
            ? collator.compare(a.repoName, b.repoName) || byName()
            : sort === "newest"
              ? timestamp(b.workspace.createdAt) -
                timestamp(a.workspace.createdAt)
              : b.lastActiveAt - a.lastActiveAt;
      return (
        primary ||
        timestamp(b.workspace.createdAt) - timestamp(a.workspace.createdAt) ||
        a.workspace.id.localeCompare(b.workspace.id)
      );
    });
}

/** Team sharing's By filter. Cloud rows are judged by their current Creator;
 * Local rows always belong to this account (they count as Me, never as a teammate). */
export function filterDashboardRowsBy(
  rows: readonly DashboardRow[],
  by: "anyone" | "me" | "none" | `user:${string}`,
  me: string | null,
  creatorOf: (row: DashboardRow) => string | null,
): readonly DashboardRow[] {
  if (by === "anyone") return rows;
  if (by === "none") return rows.filter(row => creatorOf(row) === NO_CREATOR);
  const person = by === "me" ? me : by.slice("user:".length);
  return rows.filter(row => {
    const creator = creatorOf(row);
    return creator === null ? by === "me" : creator === person;
  });
}

export function dashboardPendingLabel(pending: PendingWorkspaceCreate): string {
  return (
    pending.label?.trim() ||
    (pending.branch ? branchDisplayName(pending.branch) : "New workspace")
  );
}

export function filterDashboardPending(
  pending: readonly PendingWorkspaceCreate[],
  projects: ReadonlyMap<string, Project>,
  repoSlug: string | null,
  query: string,
): PendingWorkspaceCreate[] {
  return pending
    .filter(
      (row) =>
        (!repoSlug || row.repoSlug === repoSlug) &&
        matchesQuery(query, [
          dashboardPendingLabel(row),
          row.branch,
          row.repoSlug,
          projects.get(workspaceProjectKey(row))?.name,
          row.repository?.name,
        ]),
    )
    .sort(
      (a, b) =>
        timestamp(b.startedAt) - timestamp(a.startedAt) ||
        a.token.localeCompare(b.token),
    );
}

/** Counts only a confirmed full-branch comparison, never porcelain status or
 * the sum of staged and unstaged comparisons (which double-count paths). */
export function dashboardLineChanges(
  sections:
    | readonly { files: readonly { additions: number; deletions: number }[] }[]
    | undefined,
): { additions: number; deletions: number } | null {
  if (!sections) return null;
  let additions = 0;
  let deletions = 0;
  for (const section of sections) {
    for (const file of section.files) {
      if (
        !Number.isSafeInteger(file.additions) ||
        file.additions < 0 ||
        !Number.isSafeInteger(file.deletions) ||
        file.deletions < 0
      )
        return null;
      additions += file.additions;
      deletions += file.deletions;
    }
  }
  return { additions, deletions };
}
