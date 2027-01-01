import { RepositoryBehaviorSchema, type CloudV2ControlFrame, type RepositoryBehavior } from "./contract.js";
// A project workspace's repositories as its worker is configured with them.
import type pg from "pg";
import { withSystemTx, type Tx } from "../db.js";
import type { CloudV2Workspace } from "./store.js";
import { CLOUD_V2_HOME_PATH, workspaceCheckoutPath } from "./workspace-layout.js";

export type WorkerRepositoryConfig = {
  repository: string; checkoutPath: string; branch: string; baseBranch: string; baseCommit?: string;
  github?: { repositoryId: string; repository: string; previousRepositories: string[] };
  setup?: string; setupScript?: string; builtCommit?: string; behavior?: RepositoryBehavior;
};
const GITHUB_NAME = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
type Row = { position: number; repository: string; repository_id: string | null; folder: string | null; branch: string; base_branch: string;
  base_commit: string | null; setup: string | null; setup_script: string | null;
  /** C4: this repository's planned submodules (cloud_v2_workspace_submodules 'fetch' rows), parents first; null without any. */
  submodules: Omit<WorkerSubmodule, "position">[] | null };
/** One planned submodule as the worker gets it (workspace-submodules-v1). */
export type WorkerSubmodule = { position: number; path: string; repository: string; commit: string; gitDir: string; public?: true };

/** Repository r of a workspace with the name GitHub was last seen to give its number (known.name), and every name it is
 * known to have had (known.names). Names are ASCII by schema and compared as GitHub does, ignoring case. */
const KNOWN_NAMES = `LEFT JOIN cloud_v2_github_workspaces named ON r.position=0 AND named.workspace_id=r.workspace_id AND named.repository_id=coalesce(r.repository_id, s.repository_id)
    LEFT JOIN cloud_v2_github_workspace_repositories other ON r.position>0 AND other.workspace_id=r.workspace_id AND other.repository_id=coalesce(r.repository_id, s.repository_id)
    CROSS JOIN LATERAL (SELECT coalesce(named.canonical_repository, other.canonical_repository, r.repository) AS name,
      coalesce(named.repository_aliases, '{}') || r.repository AS names) known`;
/** Whether, since this workspace was created, a member's GitHub check found another repository under that name. */
const nameTaken = (name: string, repositoryId: string, except = "false") => `EXISTS (SELECT 1 FROM cloud_github_source_verifications v
      WHERE v.org_id=w.org_id AND v.repository_id<>${repositoryId} AND v.verified_at>w.created_at AND lower(v.canonical_repository)=lower(${name}) AND NOT (${except}))`;

/** GitHub now gives this name to this repository: the workspaces that still take it for an earlier name of another of their
 * repositories are configured again, without it. Once per name, by the first member's check that finds it. */
export async function repositoryNameTaken(tx: Tx, organizationId: string, userId: string, repositoryId: string, repository: string): Promise<void> {
  await tx.query(`WITH told AS (UPDATE cloud_v2_workspaces w SET login_revision=login_revision+1
      WHERE w.org_id=$1 AND w.folder IS NOT NULL AND w.state NOT IN ('deleting','deleted') AND EXISTS (SELECT 1 FROM cloud_v2_workspace_repositories r
        LEFT JOIN cloud_v2_github_sources s ON s.workspace_id=r.workspace_id AND s.source_repository=lower(r.repository)
        ${KNOWN_NAMES}
        WHERE r.workspace_id=w.id AND coalesce(r.repository_id, s.repository_id)<>$3::bigint AND lower(known.name)<>lower($4)
          AND EXISTS (SELECT 1 FROM unnest(known.names) earlier WHERE lower(earlier)=lower($4))
          AND NOT ${nameTaken("$4", "coalesce(r.repository_id, s.repository_id)", "v.owner_user_id=$2 AND v.repository_id=$3::bigint")})
      RETURNING w.creator_user_id)
    SELECT pg_notify('zeros_cloud_v2_logins', json_build_object('organizationId', $1::uuid, 'ownerUserId', creator_user_id)::text)
    FROM (SELECT DISTINCT creator_user_id FROM told) told`, [organizationId, userId, repositoryId, repository]);
}

/** Each repository's checkout, branch, GitHub identity and setup. In a ready-copy fork the build already ran it, but for
 * repositories it found empty: there it comes with the build's commit, for code that is newer. */
export async function workerRepositories(tx: Tx, workspace: CloudV2Workspace, options: { forked: boolean }):
  Promise<{ root?: string; repositories?: WorkerRepositoryConfig[]; firstSetup?: Pick<WorkerRepositoryConfig, "setup" | "setupScript" | "builtCommit">; repositoryNames?: { repositoryId: string; names: string[] }[]; submodules?: WorkerSubmodule[] }> {
  if (!workspace.checkoutFolder) return {};
  // The submodules ride in this same statement: a workspace's hello costs no more for them (and a workspace with
  // none costs nothing at all). Removed projects leave their setup on the workspace checkout rows.
  type SetupRow = Row & { empty_in_copy: boolean; built_commit: string | null; behavior?: unknown; name_now: string; earlier_names: string[] | null };
  const { rows } = await tx.query<SetupRow>(`SELECT r.position, r.repository, coalesce(r.repository_id, s.repository_id)::text AS repository_id, r.folder,
      (b.settings - 'run') AS behavior, r.branch, r.base_branch, r.base_commit, coalesce(p.setup, r.setup) AS setup, coalesce(p.setup_script, r.setup_script) AS setup_script,
      coalesce(coalesce(r.repository_id, s.repository_id)::text=ANY(restored.ready_copy_restore_empty_repository_ids), false)
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(c.result) AS built(entry)
        WHERE built.entry->>'repositoryId'=coalesce(r.repository_id, s.repository_id)::text
          AND built.entry->'commit'='null'::jsonb) AS empty_in_copy,
      (SELECT built.entry->>'commit' FROM jsonb_array_elements(c.result) AS built(entry)
        WHERE built.entry->>'repositoryId'=coalesce(r.repository_id, s.repository_id)::text LIMIT 1) AS built_commit,
      (SELECT jsonb_agg(jsonb_build_object('path', m.path, 'repository', m.repository, 'commit', m.commit, 'gitDir', m.git_dir, 'public', m.public)
          ORDER BY char_length(m.git_dir), m.path)
        FROM cloud_v2_workspace_submodules m WHERE m.workspace_id=r.workspace_id AND m.position=r.position AND m.status='fetch') AS submodules,
      known.name AS name_now, (SELECT array_agg(DISTINCT lower(earlier)) FROM unnest(known.names) earlier
        WHERE lower(earlier)<>lower(known.name) AND NOT ${nameTaken("earlier", "coalesce(r.repository_id, s.repository_id)")}) AS earlier_names
    FROM cloud_v2_workspace_repositories r JOIN cloud_v2_workspaces w ON w.id=r.workspace_id
    LEFT JOIN cloud_v2_github_sources s ON s.workspace_id=r.workspace_id AND s.source_repository=lower(r.repository)
    LEFT JOIN cloud_repository_behavior b ON b.org_id=$4 AND b.owner_user_id=(SELECT creator_user_id FROM cloud_v2_workspaces WHERE id=r.workspace_id) AND b.repository_id=coalesce(r.repository_id,s.repository_id)
    LEFT JOIN cloud_project_repositories p ON p.project_id=$2 AND p.repository_id=coalesce(r.repository_id, s.repository_id)::text
    LEFT JOIN cloud_v2_ready_copy_forks f ON f.workspace_id=r.workspace_id AND f.sandbox_id=$3
    LEFT JOIN cloud_v2_ready_copies c ON c.id=f.copy_id
    LEFT JOIN cloud_v2_workspaces restored ON restored.id=r.workspace_id AND restored.ready_copy_restore_sandbox_id=$3
    ${KNOWN_NAMES}
    WHERE r.workspace_id=$1 ORDER BY r.position`, [workspace.id, workspace.projectId ?? null, options.forked ? workspace.boatSandboxId ?? null : null, workspace.organizationId]);
  const setupOf = (row: SetupRow) => {
    const setup = { ...(row.setup ? { setup: row.setup } : {}), ...(row.setup_script ? { setupScript: row.setup_script } : {}) };
    if (!options.forked || row.empty_in_copy) return setup;
    return (row.setup || row.setup_script) && /^[0-9a-f]{40}$/.test(row.built_commit ?? "") ? { ...setup, builtCommit: row.built_commit! } : {};
  };
  const planned: WorkerSubmodule[] = rows.flatMap(row => (row.submodules ?? []).slice(0, 32).map(({ public: isPublic, ...entry }) =>
    ({ position: row.position, ...entry, ...(isPublic ? { public: true as const } : {}) })));
  const submodules = planned.length ? { submodules: planned } : {};
  const first = rows[0];
  if (!workspace.folder || rows.length < 2) return first ? { firstSetup: setupOf(first), ...submodules } : {};
  const renamed = rows.filter(row => row.repository_id && GITHUB_NAME.test(row.name_now)
    && (row.earlier_names || row.name_now.toLowerCase() !== row.repository.toLowerCase()))
    .map(row => ({ repositoryId: row.repository_id!, names: [row.name_now, ...(row.earlier_names ?? []).filter(name => GITHUB_NAME.test(name))] }));
  return {
    root: `${CLOUD_V2_HOME_PATH}/${workspace.folder}`,
    ...(renamed.length ? { repositoryNames: renamed } : {}),
    firstSetup: setupOf(first!), ...submodules,
    repositories: rows.map((row, index) => ({
      repository: index === 0 ? workspace.repository : row.repository,
      checkoutPath: index === 0 ? workspaceCheckoutPath(workspace) : `${CLOUD_V2_HOME_PATH}/${workspace.folder}/${row.folder}`,
      branch: index === 0 ? workspace.branch : row.branch, baseBranch: index === 0 ? workspace.baseBranch : row.base_branch,
      ...(row.base_commit ? { baseCommit: row.base_commit } : {}),
      ...(row.repository_id && GITHUB_NAME.test(row.repository)
        ? { github: { repositoryId: row.repository_id, repository: row.repository, previousRepositories: [row.repository] } } : {}),
      ...setupOf(row), ...(row.behavior ? { behavior: RepositoryBehaviorSchema.parse(row.behavior) } : {}),
    })),
  };
}

type WorkerWorkspace = Extract<CloudV2ControlFrame, { t: "config" }>["workspace"];
/** For a worker without setup-newer-code-v1: it would run a build's setup at once, and refuse the commit beside it. */
export function withoutNewerCodeSetup(workspace: WorkerWorkspace): WorkerWorkspace {
  const plain = <T extends { setup?: string | undefined; setupScript?: string | undefined; builtCommit?: string | undefined }>(entry: T): T => {
    const { setup: _setup, setupScript: _setupScript, builtCommit, ...rest } = entry;
    return builtCommit === undefined ? entry : rest as T;
  };
  return { ...plain(workspace), ...(workspace.repositories ? { repositories: workspace.repositories.map(plain) } : {}) };
}

/** The repositories after the first, as the direct clone path prepares them:
 * each with its verified identity and its folder inside the project folder. */
export async function otherRepositories(tx: Tx, workspace: CloudV2Workspace): Promise<{ repository: string; repositoryId: string; checkoutFolder: string; baseBranch: string }[]> {
  if (!workspace.folder) return [];
  const { rows } = await tx.query<{ repository: string; repository_id: string; folder: string; base_branch: string }>(`SELECT r.repository, s.repository_id::text, r.folder, r.base_branch
    FROM cloud_v2_workspace_repositories r JOIN cloud_v2_github_sources s ON s.workspace_id=r.workspace_id AND s.source_repository=lower(r.repository)
    WHERE r.workspace_id=$1 AND r.position > 0 AND r.folder IS NOT NULL ORDER BY r.position`, [workspace.id]);
  return rows.map(row => ({ repository: row.repository, repositoryId: row.repository_id, checkoutFolder: `${workspace.folder}/${row.folder}`, baseBranch: row.base_branch }));
}

/** The source a workspace's GitHub token is minted for: its first repository
 * without a name, else the named one, which must be one of the workspace's own
 * repositories and one of its sources (GitHub compares names case-insensitively;
 * names are ASCII by schema). Null for anything else, so a token request never
 * reaches another workspace's repository or a source outside its repositories. */
export async function workspaceTokenSource(tx: Tx, workspaceId: string, repository: string | null): Promise<{ repository: string; repositoryId: string } | null> {
  const { rows } = await tx.query<{ repository: string; repositoryId: string }>(`SELECT s.source_repository AS repository, s.repository_id::text AS "repositoryId"
    FROM cloud_v2_workspaces w JOIN cloud_v2_github_sources s ON s.workspace_id=w.id
    WHERE w.id=$1 AND s.source_repository=lower(coalesce($2::text, w.repository))
      AND ($2::text IS NULL OR lower($2::text)=lower(w.repository)
        OR EXISTS (SELECT 1 FROM cloud_v2_workspace_repositories r WHERE r.workspace_id=w.id AND lower(r.repository)=lower($2::text)))`,
    [workspaceId, repository]);
  return rows[0] ?? null;
}

/** C4: one submodule checkout a workspace fetched ('fetch' rows of cloud_v2_workspace_submodules), for its backup. */
export type WorkspaceSubmoduleCheckout = {
  /** The repository it belongs to: 0 is the first. */
  position: number;
  repository: string;
  repositoryId: string;
  /** Under /home/user: its repository's checkout folder, then its path in that repository. */
  checkoutFolder: string;
  /** Under /home/user: the checkout of the repository it belongs to (its Git directory is under that checkout's .git). */
  repositoryFolder: string;
  /** The gitlink the create recorded. */
  baseCommit: string;
  /** Its Git directory, relative to that repository's top .git ("modules/<digest>", nested at most three deep). */
  gitDir: string;
  /** Fetched with no credential; never a token target. */
  public?: true;
};
export type WorkspaceCheckouts = {
  /** Every repository after the first, as otherRepositories reads them (repositoryId is not read by the lifecycle). */
  repositories: { repository: string; repositoryId?: string; checkoutFolder: string; baseBranch: string }[];
  /** The submodules it fetched, parents before children, at most 32 per repository (as the worker fetches them). */
  submodules: WorkspaceSubmoduleCheckout[];
};

/**
 * A workspace's checkouts after the first, and the submodules it fetched, in one statement. No query without a
 * checkout folder, nor for a workspace with one repository whose loader counted no submodule. An absent count is not known,
 * never none: a workspace from a loader that does not count them is asked, so it costs a query, never its submodules.
 */
type CheckoutsWorkspace = Pick<CloudV2Workspace, "id" | "checkoutFolder" | "folder"> & { submoduleFetches?: number };
const hasCheckouts = (workspace: CheckoutsWorkspace) =>
  !!workspace.checkoutFolder && (!!workspace.folder || workspace.submoduleFetches !== 0);

export async function workspaceCheckouts(tx: Tx, workspace: CheckoutsWorkspace): Promise<WorkspaceCheckouts> {
  if (!hasCheckouts(workspace)) return { repositories: [], submodules: [] };
  const { rows } = await tx.query<{ repositories: { repository: string; repositoryId: string; folder: string; baseBranch: string }[];
    submodules: { position: number; path: string; repository: string; repositoryId: string; commit: string; gitDir: string; public: boolean; folder: string | null }[] }>(
    `SELECT coalesce((SELECT jsonb_agg(jsonb_build_object('repository', r.repository, 'repositoryId', s.repository_id::text, 'folder', r.folder,
          'baseBranch', r.base_branch) ORDER BY r.position)
        FROM cloud_v2_workspace_repositories r JOIN cloud_v2_github_sources s ON s.workspace_id=r.workspace_id AND s.source_repository=lower(r.repository)
        WHERE r.workspace_id=$1 AND r.position > 0 AND r.folder IS NOT NULL), '[]'::jsonb) AS repositories,
      coalesce((SELECT jsonb_agg(jsonb_build_object('position', m.position, 'path', m.path, 'repository', m.repository, 'repositoryId', m.repository_id,
          'commit', m.commit, 'gitDir', m.git_dir, 'public', m.public, 'folder', r.folder) ORDER BY m.position, char_length(m.git_dir), m.path)
        FROM cloud_v2_workspace_submodules m JOIN cloud_v2_workspace_repositories r ON r.workspace_id=m.workspace_id AND r.position=m.position
        WHERE m.workspace_id=$1 AND m.status='fetch'), '[]'::jsonb) AS submodules`, [workspace.id]);
  const row = rows[0]!;
  const repositories = workspace.folder ? row.repositories.map(entry => ({ repository: entry.repository, repositoryId: entry.repositoryId,
    checkoutFolder: `${workspace.folder}/${entry.folder}`, baseBranch: entry.baseBranch })) : [];
  const taken = new Map<number, number>();
  const submodules = row.submodules.flatMap(entry => {
    const count = taken.get(entry.position) ?? 0;
    const repositoryFolder = entry.position === 0 ? workspace.checkoutFolder : workspace.folder && entry.folder ? `${workspace.folder}/${entry.folder}` : null;
    if (count >= 32 || !repositoryFolder) return [];
    taken.set(entry.position, count + 1);
    return [{ position: entry.position, repository: entry.repository, repositoryId: entry.repositoryId, checkoutFolder: `${repositoryFolder}/${entry.path}`,
      repositoryFolder, baseCommit: entry.commit, gitDir: entry.gitDir, ...(entry.public ? { public: true as const } : {}) }];
  });
  return { repositories, submodules };
}

/** The lifecycle's `checkouts`: no transaction at all for a workspace with nothing after its first checkout. */
export function lifecycleCheckouts(pool: pg.Pool) {
  return async (workspace: CheckoutsWorkspace): Promise<WorkspaceCheckouts> =>
    hasCheckouts(workspace) ? withSystemTx(pool, tx => workspaceCheckouts(tx, workspace)) : { repositories: [], submodules: [] };
}
