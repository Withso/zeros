import type { Workspace } from "../../platform/git";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { isLocalMainWorkspace } from "../../state/local-main-workspace";
import type { Project } from "../../state/projects-store";
import { isRemoteWorkspaceRow } from "../../state/remote-destination";
import { workspaceBelongsToProject } from "../../state/workspace-resolution";

export interface RemovalPreview {
  workspaces: Workspace[];
  counts: ReadonlyMap<string, number | null>;
  checking: boolean;
}

const CHECK_DEADLINE_MS = 5000;
const PARALLEL_CHECKS = 4;

export function inspectRemoval(
  project: Pick<Project, "repoSlug" | "repoRoot">,
  cached: Workspace[],
  order: readonly string[],
  list: () => Promise<{ workspaces: Workspace[]; aliases?: string[] }>,
  check: (id: string) => Promise<number>,
  publish: (preview: RemovalPreview) => void,
): () => void {
  const positions = new Map(order.map((id, index) => [id, index]));
  function owned(rows: Workspace[], aliases: string[] = []) {
    const unique = new Map<string, Workspace>();
    for (const row of rows) {
      if (!row.repoRoot?.startsWith("/") || !row.path?.startsWith("/") || !row.id ||
          isLocalMainWorkspace(row) || isRemoteWorkspaceRow(row) ||
          row.placement === "cloud" || isCloudWorkspace(row.id) ||
          !(workspaceBelongsToProject(row, project) || aliases.includes(row.repoRoot))) continue;
      unique.set(row.id, row);
    }
    return [...unique.values()].sort((a, b) =>
      (positions.get(a.id) ?? Infinity) - (positions.get(b.id) ?? Infinity) ||
      Number(a.archivedAt != null) - Number(b.archivedAt != null) ||
      (b.archivedAt ?? 0) - (a.archivedAt ?? 0));
  }

  let workspaces = owned(cached);
  const counts = new Map<string, number | null>();
  let retired = false;
  function finish() {
    if (retired) return;
    retired = true;
    clearTimeout(timer);
    for (const row of workspaces) if (!counts.has(row.id)) counts.set(row.id, null);
    publish({ workspaces, counts, checking: false });
  }
  const timer = setTimeout(finish, CHECK_DEADLINE_MS);
  let next = 0;
  async function worker() {
    while (!retired && next < workspaces.length) {
      const { id } = workspaces[next++];
      const count = await check(id).catch(() => null);
      if (retired) return;
      counts.set(id, count !== null && Number.isSafeInteger(count) && count >= 0 ? count : null);
      publish({ workspaces, counts: new Map(counts), checking: true });
    }
  }
  void list().then(result => {
    if (!retired) workspaces = owned(result.workspaces, result.aliases);
  }).catch(() => {
    // A failed list leaves the exact-root cache in place. The engine checks
    // ownership again inside the delete flight before stopping any process.
  }).then(async () => {
    if (retired) return;
    publish({ workspaces, counts: new Map(counts), checking: true });
    await Promise.all(Array.from({ length: Math.min(PARALLEL_CHECKS, workspaces.length) }, worker));
    finish();
  });
  return () => {
    retired = true;
    clearTimeout(timer);
  };
}
