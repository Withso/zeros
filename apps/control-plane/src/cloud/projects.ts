// Cloud projects (CLOUD_V2_READY_COPIES_ENABLED): a named set of one or more
// repositories, each with its own branch and setup in that project. An
// organization project is created and edited by owners and admins and used by
// every member; its repositories must be reachable through an organization
// GitHub connection, which builds its ready copy. A personal project is its
// member's alone: nobody else sees it, its copy or its workspaces, admins
// included, at any time. There is no step that adds a repository to the cloud:
// a project picks repositories from what its connections can read.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import { HttpError } from "../authz.js";
import { withSystemTx, type Tx } from "../db.js";
import { RepositorySetupPathSchema } from "./repository-setup-contract.js";
import { recipeChanged } from "./computer.js";

/** Projects one member may keep for themselves; organization projects are unlimited. */
export const PERSONAL_PROJECT_LIMIT = 20;
/**
 * Repositories per project. A copy clones each in full and runs each setup in
 * turn inside one background build, and a create checks each repository's
 * access for the member (in parallel, a few at a time). Ten keeps a cold build
 * of typical repositories with dependencies (2-3 GB each) within a few hours
 * and a disk Boat's machines hold, and is the old Cloud Computer's own limit.
 */
export const PROJECT_REPOSITORY_LIMIT = 10;

export type CloudProjectLevel = "organization" | "personal";
export type CloudProjectRepository = {
  repository: string; repositoryId: string; connectionId: string | null; defaultBranch: string | null;
  setup: string | null; setupScript: string | null; position: number;
  /** Its builds and creates fetch its submodules (cloud/submodules.ts). */
  fetchSubmodules: boolean;
};
export type CloudProject = {
  id: string; organizationId: string; name: string; level: CloudProjectLevel; ownerUserId: string | null;
  repositories: CloudProjectRepository[]; createdAt: string; updatedAt: string;
};
/** `canShare`: "Share with <organization>" can succeed now: an admin's own personal
 * project whose every repository an active organization connection reaches. */
export type CloudProjectView = CloudProject & { canEdit: boolean; canShare: boolean };
export type CloudProjectRepositoryInput = { repository: string; repositoryId: string; connectionId?: string | null | undefined;
  defaultBranch?: string | null | undefined; setup?: string | null | undefined; setupScript?: string | null | undefined;
  /** Absent keeps the repository's current value, so a client that never sends it changes nothing. */
  fetchSubmodules?: boolean | undefined };

const name = z.string().trim().min(1).max(100);
const repositoryName = z.string().max(201).regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/);
const repositoryId = z.string().regex(/^[1-9][0-9]{0,19}$/);
const branch = z.string().min(1).max(255).refine(value => !value.startsWith("-"), "Invalid branch or tag");
export const CloudProjectRepositoryInputSchema = z.object({
  repository: repositoryName, repositoryId, connectionId: z.string().uuid().nullable().optional(),
  defaultBranch: branch.nullable().optional(), setup: z.string().max(8_000).nullable().optional(),
  setupScript: RepositorySetupPathSchema.nullable().optional(),
  fetchSubmodules: z.boolean().optional(),
}).strict();

type ProjectRow = { id: string; org_id: string; name: string; level: CloudProjectLevel; owner_user_id: string | null; created_at: Date; updated_at: Date };
type RepositoryRow = { project_id: string; position: number; repository: string; repository_id: string; connection: string | null;
  default_branch: string | null; setup: string | null; setup_script: string | null; fetch_submodules: boolean };
const owner = (repository: string) => repository.split("/")[0]!.toLowerCase();

export const personalProjectsForbidden = () =>
  new HttpError(403, "personal_projects_forbidden", "This organization does not allow projects for one member.");
export const personalProjectLimit = () =>
  new HttpError(409, "personal_project_limit", `You can keep up to ${PERSONAL_PROJECT_LIMIT} projects for yourself.`);
export const projectRepositoryLimit = () =>
  new HttpError(422, "project_repository_limit", `A project holds up to ${PROJECT_REPOSITORY_LIMIT} repositories.`);
export const projectNameTaken = () => new HttpError(409, "project_name_taken", "A project with this name already exists.");
/** One without a repository only places an organization's own machines, so Cloud neither lists nor opens it. */
const IN_CLOUD = "EXISTS (SELECT 1 FROM cloud_project_repositories r WHERE r.project_id=cloud_projects.id)";
export const PROJECT_USER = "u.auth_status='active' AND u.deleted_at IS NULL";
export const PROJECT_ORGANIZATION = "o.deleted_at IS NULL AND o.lifecycle_status='active' AND cloud_organization_enabled(o)";
const PROJECT_MEMBERS = `FROM organization_members m
       JOIN users u ON u.id=m.user_id AND ${PROJECT_USER}
       JOIN organizations o ON o.id=m.org_id AND ${PROJECT_ORGANIZATION}`;
export const visibleProject = (user: "$2" | "$3" | "m.user_id" | "NULL") =>
  `(cloud_projects.level='organization' OR cloud_projects.owner_user_id=${user}) AND ${IN_CLOUD}`;
const projectNotFound = () => new HttpError(404, "not_found", "Project not found");
const repositoryUnreachable = (repository: string) =>
  new HttpError(409, "organization_connection_required", `Connect ${owner(repository)} on GitHub for projects to use ${repository}.`);

/** What changed in a project's repositories, so only that project's copy is rebuilt. */
/** submodules_changed: only the "fetch submodules" switch; its copy rebuilds as setup_changed, named finer in the history. */
export type CloudProjectChange = "project_created" | "repositories_changed" | "setup_changed" | "submodules_changed" | "branch_changed" | null;

export class CloudProjects {
  constructor(private readonly pool: pg.Pool) {}

  private tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> { return withSystemTx(this.pool, work); }
  /** In the caller's transaction when given one (a recipe save is one transaction), else a new one. */
  private within<T>(tx: Tx | undefined, work: (tx: Tx) => Promise<T>): Promise<T> { return tx ? work(tx) : this.tx(work); }

  /** A released desktop saves its recipe against the Cloud Computer's revision, and that
   * recipe is the organization's one-repository projects. Every change to the
   * organization's projects moves the revision in the same transaction, under the
   * organization lock a save also holds, so a save made from an older list is refused
   * instead of undoing the change. Personal projects never reach that recipe: their
   * writes leave it alone, so a member's private edits never show to admins as conflicts. */
  private async moved(tx: Tx, organizationId: string): Promise<void> {
    await tx.query(`INSERT INTO cloud_v2_computers (org_id, recipe_revision, recipe_updated_at) VALUES ($1, 1, clock_timestamp())
      ON CONFLICT (org_id) DO UPDATE SET recipe_revision=cloud_v2_computers.recipe_revision+1`, [organizationId]);
  }

  /** The caller's role; not found once they have left, and for deleted organizations or ones without cloud. */
  private async member(tx: Tx, organizationId: string, userId: string, lock: "" | "FOR UPDATE OF o" | "FOR NO KEY UPDATE OF o" = ""): Promise<{ role: string; name: string; personalAllowed: boolean }> {
    const row = (await tx.query<{ role: string; name: string; personal: boolean }>(
      `SELECT m.role, o.name, o.cloud_personal_projects_allowed AS personal ${PROJECT_MEMBERS} WHERE m.org_id=$1 AND m.user_id=$2 ${lock}`, [organizationId, userId])).rows[0];
    if (!row) throw new HttpError(404, "not_found", "Organization not found");
    return { role: row.role, name: row.name, personalAllowed: row.personal };
  }
  private admin(role: string) { return role === "owner" || role === "admin"; }

  private async read(tx: Tx, rows: ProjectRow[], userId: string, role: string): Promise<CloudProjectView[]> {
    if (!rows.length) return [];
    const repositories = (await tx.query<RepositoryRow>(
      "SELECT * FROM cloud_project_repositories WHERE project_id = ANY($1::uuid[]) ORDER BY project_id, position", [rows.map(row => row.id)])).rows;
    const shareable = this.admin(role) && rows.some(row => row.level === "personal" && row.owner_user_id === userId);
    const reachable = shareable ? new Set((await tx.query<{ login: string }>(`SELECT lower(account_login) AS login FROM cloud_github_installations
      WHERE org_id=$1 AND level='organization' AND state='active'`, [rows[0]!.org_id])).rows.map(row => row.login)) : null;
    return rows.map(row => ({
      id: row.id, organizationId: row.org_id, name: row.name, level: row.level, ownerUserId: row.owner_user_id,
      createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
      canEdit: row.level === "personal" ? row.owner_user_id === userId : this.admin(role),
      canShare: !!reachable && row.level === "personal" && row.owner_user_id === userId
        && repositories.filter(entry => entry.project_id === row.id).every(entry => reachable.has(owner(entry.repository))),
      repositories: repositories.filter(entry => entry.project_id === row.id).map(entry => ({
        repository: entry.repository, repositoryId: entry.repository_id, connectionId: entry.connection, defaultBranch: entry.default_branch,
        setup: entry.setup, setupScript: entry.setup_script, position: entry.position, fetchSubmodules: entry.fetch_submodules })),
    }));
  }

  /** The organization's projects, then the caller's own; nobody else's personal ones. */
  async list(organizationId: string, userId: string): Promise<CloudProjectView[]> {
    return this.tx(async tx => {
      const { role } = await this.member(tx, organizationId, userId);
      const { rows } = await tx.query<ProjectRow>(`SELECT * FROM cloud_projects WHERE org_id=$1 AND ${visibleProject("$2")}
        ORDER BY (level='personal'), lower(name), id`, [organizationId, userId]);
      return this.read(tx, rows, userId, role);
    });
  }

  /** One project as the caller may see it; not found for another member's personal project. */
  async get(organizationId: string, userId: string, projectId: string): Promise<CloudProjectView> {
    return this.tx(async tx => {
      const { role } = await this.member(tx, organizationId, userId);
      const rows = (await tx.query<ProjectRow>(`SELECT * FROM cloud_projects WHERE id=$1 AND org_id=$2 AND ${visibleProject("$3")}`,
        [projectId, organizationId, userId])).rows;
      const [project] = await this.read(tx, rows, userId, role);
      if (!project) throw projectNotFound();
      return project;
    });
  }

  /** Projects whose repositories include one of these, as the caller sees them (a connection's "used by"). */
  async usedBy(organizationId: string, userId: string, repositoryIds: readonly string[]): Promise<Map<string, { id: string; name: string }[]>> {
    return this.tx(async tx => {
      await this.member(tx, organizationId, userId);
      const { rows } = await tx.query<{ repository_id: string; id: string; name: string }>(
        `SELECT r.repository_id, p.id, p.name FROM cloud_project_repositories r JOIN cloud_projects p ON p.id=r.project_id
         WHERE p.org_id=$1 AND (p.level='organization' OR p.owner_user_id=$2) AND r.repository_id = ANY($3::text[]) ORDER BY lower(p.name)`,
        [organizationId, userId, [...repositoryIds]]);
      const used = new Map<string, { id: string; name: string }[]>();
      for (const row of rows) used.set(row.repository_id, [...used.get(row.repository_id) ?? [], { id: row.id, name: row.name }]);
      return used;
    });
  }

  async create(organizationId: string, userId: string, input: { name: string; level: CloudProjectLevel; repositories: CloudProjectRepositoryInput[] },
    inside?: Tx): Promise<CloudProjectView> {
    const projectName = name.parse(input.name), repositories = this.repositories(input.repositories);
    return this.within(inside, async tx => {
      const member = await this.member(tx, organizationId, userId, "FOR UPDATE OF o");
      if (input.level === "organization") {
        if (!this.admin(member.role)) throw new HttpError(403, "forbidden", "Requires an owner or admin");
      } else {
        if (!member.personalAllowed) throw personalProjectsForbidden();
        const count = Number((await tx.query<{ n: string }>(
          "SELECT count(*) AS n FROM cloud_projects WHERE org_id=$1 AND level='personal' AND owner_user_id=$2", [organizationId, userId])).rows[0]!.n);
        if (count >= PERSONAL_PROJECT_LIMIT) throw personalProjectLimit();
      }
      const connections = await this.connections(tx, organizationId, userId, input.level, repositories);
      const id = randomUUID();
      try {
        await tx.query("SAVEPOINT project_name");
        await tx.query(`INSERT INTO cloud_projects (id, org_id, name, level, owner_user_id, created_by) VALUES ($1,$2,$3,$4,$5,$6)`,
          [id, organizationId, projectName, input.level, input.level === "personal" ? userId : null, userId]);
      } catch (error) {
        if ((error as { code?: string }).code === "23505") throw projectNameTaken();
        throw error;
      }
      await this.writeRepositories(tx, id, repositories, connections);
      if (input.level === "organization") await this.moved(tx, organizationId);
      return (await this.read(tx, [(await tx.query<ProjectRow>("SELECT * FROM cloud_projects WHERE id=$1", [id])).rows[0]!], userId, member.role))[0]!;
    });
  }

  /** Owners and admins edit an organization project; only its member edits a personal one. */
  async update(organizationId: string, userId: string, projectId: string, input: { name?: string; repositories?: CloudProjectRepositoryInput[] },
    inside?: Tx): Promise<{ project: CloudProjectView; change: CloudProjectChange }> {
    const projectName = input.name === undefined ? undefined : name.parse(input.name);
    const repositories = input.repositories === undefined ? undefined : this.repositories(input.repositories);
    return this.within(inside, async tx => {
      const member = await this.member(tx, organizationId, userId, "FOR UPDATE OF o");
      const row = await this.editable(tx, organizationId, userId, projectId, member.role);
      let change: CloudProjectChange = null;
      if (projectName !== undefined && projectName !== row.name) {
        try {
          await tx.query("SAVEPOINT project_name");
          await tx.query("UPDATE cloud_projects SET name=$2, updated_at=clock_timestamp() WHERE id=$1", [projectId, projectName]);
        } catch (error) {
          if ((error as { code?: string }).code === "23505") throw projectNameTaken();
          throw error;
        }
      }
      if (repositories) {
        const before = (await tx.query<RepositoryRow>("SELECT * FROM cloud_project_repositories WHERE project_id=$1 ORDER BY position", [projectId])).rows;
        const connections = await this.connections(tx, organizationId, userId, row.level, repositories);
        const same = (a: RepositoryRow, b: CloudProjectRepositoryInput) => a.repository_id === b.repositoryId;
        // A repository's submodule setting rides with it; a client that never sends it keeps it.
        const previous = new Map(before.map(entry => [entry.repository_id, entry.fetch_submodules]));
        for (const entry of repositories) entry.fetchSubmodules ??= previous.get(entry.repositoryId) ?? false;
        if (before.length !== repositories.length || before.some((entry, index) => !same(entry, repositories[index]!))) change = "repositories_changed";
        else if (before.some((entry, index) => (entry.setup ?? null) !== (repositories[index]!.setup ?? null)
          || (entry.setup_script ?? null) !== (repositories[index]!.setupScript ?? null))) change = "setup_changed";
        else if (before.some((entry, index) => entry.fetch_submodules !== repositories[index]!.fetchSubmodules)) change = "submodules_changed";
        else if (before.some((entry, index) => (entry.default_branch ?? null) !== (repositories[index]!.defaultBranch ?? null))) change = "branch_changed";
        await tx.query("DELETE FROM cloud_project_repositories WHERE project_id=$1", [projectId]);
        await this.writeRepositories(tx, projectId, repositories, connections);
        await tx.query("UPDATE cloud_projects SET updated_at=clock_timestamp() WHERE id=$1", [projectId]);
      }
      if (row.level === "organization") await this.moved(tx, organizationId);
      const fresh = (await tx.query<ProjectRow>("SELECT * FROM cloud_projects WHERE id=$1", [projectId])).rows[0]!;
      return { project: (await this.read(tx, [fresh], userId, member.role))[0]!, change };
    });
  }

  async remove(organizationId: string, userId: string, projectId: string, inside?: Tx): Promise<void> {
    await this.within(inside, async tx => {
      // Serialize project mutations while allowing a worker holding a workspace row to insert its organization hint.
      const member = await this.member(tx, organizationId, userId, "FOR NO KEY UPDATE OF o");
      const row = await this.editable(tx, organizationId, userId, projectId, member.role);
      // Its ready copies are provider receipts: retired, so cleanup deletes their machines.
      await tx.query(`UPDATE cloud_v2_ready_copies SET state=CASE WHEN state='building' THEN 'failed' ELSE 'retired' END,
        failure_reason=CASE WHEN state='building' THEN 'project_removed' ELSE failure_reason END, updated_at=clock_timestamp()
        WHERE id IN (SELECT id FROM cloud_v2_ready_copies WHERE project_id=$1 AND state IN ('building','ready') ORDER BY id FOR UPDATE)`, [projectId]);
      // Creation holds a share lock on the project until its checkouts are recorded.
      // Lock workspaces before their checkout rows, matching the first-repository trigger.
      // Detach the project and preserve setup for fresh disks in the same transaction.
      await tx.query(`WITH detached AS (
          UPDATE cloud_v2_workspaces SET project_id=NULL WHERE org_id=$1 AND project_id=$2 RETURNING id
        )
        UPDATE cloud_v2_workspace_repositories r SET setup=p.setup, setup_script=p.setup_script
        FROM detached w CROSS JOIN cloud_project_repositories p
        WHERE w.id=r.workspace_id AND p.project_id=$2
          AND (p.setup IS NOT NULL OR p.setup_script IS NOT NULL)
          AND p.repository_id=coalesce(r.repository_id, (
            SELECT s.repository_id FROM cloud_v2_github_sources s
            WHERE s.workspace_id=r.workspace_id AND s.source_repository=lower(r.repository)))::text`, [organizationId, projectId]);
      await tx.query("DELETE FROM cloud_projects WHERE id=$1", [projectId]);
      if (row.level === "organization") await this.moved(tx, organizationId);
    });
  }

  /** "Share with <organization>": an admin moves their own personal project to the
   * organization, once every repository is reachable through an organization connection.
   * Workspaces already created from it stay theirs and private. */
  async share(organizationId: string, userId: string, projectId: string): Promise<CloudProjectView> {
    return this.tx(async tx => {
      const member = await this.member(tx, organizationId, userId, "FOR UPDATE OF o");
      if (!this.admin(member.role)) throw new HttpError(403, "forbidden", "Requires an owner or admin");
      const row = (await tx.query<ProjectRow>(`SELECT * FROM cloud_projects WHERE id=$1 AND org_id=$2 AND level='personal' AND owner_user_id=$3 FOR UPDATE`,
        [projectId, organizationId, userId])).rows[0];
      if (!row) throw projectNotFound();
      const repositories = (await tx.query<RepositoryRow>("SELECT * FROM cloud_project_repositories WHERE project_id=$1 ORDER BY position", [projectId])).rows;
      const connections = await this.connections(tx, organizationId, userId, "organization", repositories.map(entry => ({
        repository: entry.repository, repositoryId: entry.repository_id, connectionId: null })));
      try {
        await tx.query("SAVEPOINT project_name");
        await tx.query("UPDATE cloud_projects SET level='organization', owner_user_id=NULL, updated_at=clock_timestamp() WHERE id=$1", [projectId]);
      } catch (error) {
        if ((error as { code?: string }).code === "23505") throw projectNameTaken();
        throw error;
      }
      for (const [index, entry] of repositories.entries())
        await tx.query("UPDATE cloud_project_repositories SET connection=$3 WHERE project_id=$1 AND repository_id=$2", [projectId, entry.repository_id, connections[index]]);
      await this.moved(tx, organizationId);
      // Its copy was its member's: rebuilt through the organization's connection.
      await tx.query(`UPDATE cloud_v2_ready_copies SET stale=true, updated_at=clock_timestamp()
        WHERE id IN (SELECT id FROM cloud_v2_ready_copies WHERE project_id=$1 AND state='ready' ORDER BY id FOR UPDATE)`, [projectId]);
      return (await this.read(tx, [(await tx.query<ProjectRow>("SELECT * FROM cloud_projects WHERE id=$1", [projectId])).rows[0]!], userId, member.role))[0]!;
    });
  }

  /** Released desktops and one-repository creates: the project that is exactly
   * this repository, the organization's first, then the caller's own. */
  async forRepository(organizationId: string, userId: string, repository: string): Promise<CloudProjectView | null> {
    return this.tx(async tx => {
      const { role } = await this.member(tx, organizationId, userId);
      const rows = (await tx.query<ProjectRow>(`SELECT p.* FROM cloud_projects p JOIN cloud_project_repositories r ON r.project_id=p.id
        WHERE p.org_id=$1 AND (p.level='organization' OR p.owner_user_id=$2) AND r.repository=lower($3)
          AND (SELECT count(*) FROM cloud_project_repositories c WHERE c.project_id=p.id) = 1
        ORDER BY (p.level='personal'), p.created_at, p.id LIMIT 1`, [organizationId, userId, repository])).rows;
      return (await this.read(tx, rows, userId, role))[0] ?? null;
    });
  }

  /** What this person can begin a workspace from, by the `repository` that a create through the workspace API takes: `owner/name`
   * where `forRepository` answers that project, else the project's ID. The project of `workspaceId` comes first. */
  async sources(organizationId: string, userId: string, workspaceId: string | null): Promise<{ repository: string; current: boolean; project: CloudProject }[]> {
    return this.tx(async tx => {
      const { role, personalAllowed } = await this.member(tx, organizationId, userId);
      const { rows } = await tx.query<ProjectRow & { named: string | null; current: boolean }>(`WITH usable AS (
          SELECT *, (SELECT min(r.repository) FROM cloud_project_repositories r WHERE r.project_id=cloud_projects.id HAVING count(*)=1) AS single
          FROM cloud_projects WHERE org_id=$1 AND (level='organization' OR owner_user_id=$2 AND $3) AND ${IN_CLOUD})
        SELECT *, CASE WHEN row_number() OVER (PARTITION BY single ORDER BY level='personal', created_at, id)=1 THEN single END AS named,
          coalesce(id=(SELECT w.project_id FROM cloud_v2_workspaces w WHERE w.id=$4), false) AS current
        FROM usable ORDER BY current DESC, level='personal', lower(name), id`, [organizationId, userId, personalAllowed, workspaceId]);
      return (await this.read(tx, rows, userId, role)).map((project, index) => ({ repository: rows[index]!.named ?? project.id, current: rows[index]!.current, project }));
    });
  }

  /** One-repository projects as the old Cloud Computer recipe: organization ones
   * for the recipe, plus the caller's own for the repository list. Multi-repository
   * projects are never offered to released desktops. */
  async oneRepositoryProjects(organizationId: string, userId: string | null, inside?: Tx): Promise<CloudProject[]> {
    return this.within(inside, async tx => {
      const rows = (await tx.query<ProjectRow>(`SELECT p.* FROM cloud_projects p WHERE p.org_id=$1 AND (p.level='organization' OR p.owner_user_id=$2)
        AND (SELECT count(*) FROM cloud_project_repositories c WHERE c.project_id=p.id) = 1 ORDER BY (p.level='personal'), p.created_at, p.id`,
        [organizationId, userId])).rows;
      return this.read(tx, rows, userId ?? "", "member");
    });
  }

  /** A released desktop's admin saved the recipe: it is the set of one-repository
   * organization projects. Entries become or update such projects; ones no longer
   * listed are removed. One transaction under the organization lock: the save is
   * checked against the revision its editor was shown, then moves it. Without a
   * revision (the oldest clients' build request) nothing is removed. Returns the
   * projects whose copy must be rebuilt and the new revision. */
  async syncRecipe(organizationId: string, userId: string, entries: readonly { repository: string; repositoryId: string; ref?: string; setup?: string; setupScript?: string }[],
    revision: number | null): Promise<{ changed: { projectId: string; change: Exclude<CloudProjectChange, null> }[]; revision: number }> {
    return this.tx(async tx => {
      const member = await this.member(tx, organizationId, userId, "FOR UPDATE OF o");
      if (!this.admin(member.role)) throw new HttpError(403, "forbidden", "Requires an owner or admin");
      const shown = async () => Number((await tx.query<{ revision: string }>(
        "SELECT recipe_revision::text AS revision FROM cloud_v2_computers WHERE org_id=$1 FOR UPDATE", [organizationId])).rows[0]?.revision ?? 0);
      if (revision !== null && await shown() !== revision) throw recipeChanged();
      const current = (await this.oneRepositoryProjects(organizationId, null, tx)).filter(project => project.level === "organization");
      const changed: { projectId: string; change: Exclude<CloudProjectChange, null> }[] = [];
      for (const entry of entries) {
        const repositories = [{ repository: entry.repository, repositoryId: entry.repositoryId, defaultBranch: entry.ref ?? null, setup: entry.setup ?? null,
          setupScript: entry.setupScript ?? null }];
        const existing = current.find(project => project.repositories[0]!.repositoryId === entry.repositoryId);
        if (existing) {
          const { change } = await this.update(organizationId, userId, existing.id, { repositories }, tx);
          if (change) changed.push({ projectId: existing.id, change });
        } else {
          const project = await this.create(organizationId, userId, { name: await this.freeName(tx, organizationId, entry.repository), level: "organization",
            repositories }, tx);
          changed.push({ projectId: project.id, change: "project_created" });
        }
      }
      if (revision !== null)
        for (const project of current)
          if (!entries.some(entry => entry.repositoryId === project.repositories[0]!.repositoryId)) await this.remove(organizationId, userId, project.id, tx);
      await this.moved(tx, organizationId);
      return { changed, revision: await shown() };
    });
  }

  /** A project name from a repository: its name, or owner/name when that is taken. */
  private async freeName(tx: Tx, organizationId: string, repository: string): Promise<string> {
    const [repoOwner, repoName] = repository.split("/") as [string, string];
    const taken = (await tx.query("SELECT 1 FROM cloud_projects WHERE org_id=$1 AND level='organization' AND lower(name)=lower($2)",
      [organizationId, repoName])).rowCount;
    return taken ? `${repoOwner}/${repoName}` : repoName;
  }

  private repositories(input: readonly CloudProjectRepositoryInput[]): CloudProjectRepositoryInput[] {
    const parsed = z.array(CloudProjectRepositoryInputSchema).min(1).parse(input);
    if (parsed.length > PROJECT_REPOSITORY_LIMIT) throw projectRepositoryLimit();
    if (new Set(parsed.map(entry => entry.repositoryId)).size !== parsed.length)
      throw new HttpError(422, "invalid_input", "Each repository can be in a project once.");
    return parsed.map(entry => ({ ...entry, repository: entry.repository.toLowerCase() }));
  }

  /** The connection each repository is built through. An organization project's
   * must be an active organization connection for the repository's owner. */
  private async connections(tx: Tx, organizationId: string, userId: string, level: CloudProjectLevel, repositories: readonly CloudProjectRepositoryInput[]): Promise<(string | null)[]> {
    const ids: (string | null)[] = [];
    for (const entry of repositories) {
      const { rows } = await tx.query<{ id: string }>(
        `SELECT id FROM cloud_github_installations WHERE org_id=$1 AND lower(account_login)=$2
           AND (level='organization' OR ($5 AND owner_user_id=$3::uuid)) AND ($4::uuid IS NULL OR id=$4)
           AND (level='personal' OR state='active')
         ORDER BY (level='organization') DESC, (installation_id IS NOT NULL) DESC LIMIT 1`,
        [organizationId, owner(entry.repository), userId, entry.connectionId ?? null, level === "personal"]);
      if (!rows[0] && level === "organization") throw repositoryUnreachable(entry.repository);
      ids.push(rows[0]?.id ?? null);
    }
    return ids;
  }

  private async writeRepositories(tx: Tx, projectId: string, repositories: readonly CloudProjectRepositoryInput[], connections: readonly (string | null)[]): Promise<void> {
    for (const [position, entry] of repositories.entries())
      await tx.query(`INSERT INTO cloud_project_repositories (project_id, position, repository, repository_id, connection, default_branch, setup, setup_script, fetch_submodules)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [projectId, position, entry.repository, entry.repositoryId, connections[position] ?? null,
        entry.defaultBranch ?? null, entry.setup || null, entry.setupScript || null, entry.fetchSubmodules === true]);
  }

  private async editable(tx: Tx, organizationId: string, userId: string, projectId: string, role: string): Promise<ProjectRow> {
    const row = (await tx.query<ProjectRow>(`SELECT * FROM cloud_projects WHERE id=$1 AND org_id=$2 AND (level='organization' OR owner_user_id=$3) FOR UPDATE`,
      [projectId, organizationId, userId])).rows[0];
    if (!row) throw projectNotFound();
    if (row.level === "organization" && !this.admin(role)) throw new HttpError(403, "forbidden", "Requires an owner or admin");
    return row;
  }
}

// ── Data migration ─────────────────────────────────────────

export type CloudProjectsMigration = { organizations: number; connections: number; projects: number };

/** Each repository on an organization's live Cloud Computer becomes a
 * one-repository organization project named after it, with the recipe's branch
 * and setup, under an organization connection for its owner that waits for its
 * installation ID. One the saved recipe no longer names gets none. Members' cloud GitHub sign-ins are untouched. Idempotent and
 * data only; every row is marked migrated, so revertProjectsMigration undoes it
 * until ready copies are on. (Task 4B's private repository entries never
 * reached a database, so there are none to carry over.) */
export async function migrateProjects(pool: pg.Pool, options: { dryRun?: boolean } = {}): Promise<CloudProjectsMigration> {
  return withSystemTx(pool, async tx => {
    const { rows } = await tx.query<{ org_id: string; created_by: string | null; recipe: { repositories?: { repository: string; ref?: string; setup?: string; setupScript?: string }[] };
      configured: { repositories?: { repository: string; ref?: string; setup?: string; setupScript?: string }[] } | null; targets: unknown }>(
      `SELECT c.org_id, b.created_by, b.recipe, c.recipe AS configured, b.source_targets AS targets FROM cloud_v2_computers c
       JOIN cloud_v2_computer_builds b ON b.id=c.active_build_id AND b.org_id=c.org_id AND b.state='succeeded' AND b.source_targets IS NOT NULL
       JOIN organizations o ON o.id=c.org_id AND o.deleted_at IS NULL ORDER BY c.org_id`);
    const result: CloudProjectsMigration = { organizations: 0, connections: 0, projects: 0 };
    for (const row of rows) {
      const targets = z.array(z.object({ repository: repositoryName, repositoryId })).safeParse(row.targets);
      if (!targets.success || !targets.data.length) continue;
      result.organizations++;
      for (const account of [...new Set(targets.data.map(target => owner(target.repository)))]) {
        const existing = (await tx.query("SELECT 1 FROM cloud_github_installations WHERE org_id=$1 AND level='organization' AND lower(account_login)=$2",
          [row.org_id, account])).rowCount;
        if (existing) continue;
        result.connections++;
        if (!options.dryRun) await tx.query(`INSERT INTO cloud_github_installations (id, org_id, account_login, level, added_by, migrated)
          VALUES ($1,$2,$3,'organization',$4,true) ON CONFLICT DO NOTHING`, [randomUUID(), row.org_id, account, row.created_by]);
      }
      const entries = row.recipe.repositories ?? [];
      for (const [index, target] of targets.data.entries()) {
        const present = (await tx.query(`SELECT 1 FROM cloud_projects p JOIN cloud_project_repositories r ON r.project_id=p.id
          WHERE p.org_id=$1 AND p.level='organization' AND r.repository_id=$2
            AND (SELECT count(*) FROM cloud_project_repositories c WHERE c.project_id=p.id)=1`, [row.org_id, target.repositoryId])).rowCount;
        const configured = row.configured?.repositories?.find(entry => entry.repository.toLowerCase() === target.repository.toLowerCase());
        if (present || (row.configured?.repositories && !configured)) continue;
        result.projects++;
        if (options.dryRun) continue;
        const entry = configured ?? entries[index];
        const [repoOwner, repoName] = target.repository.toLowerCase().split("/") as [string, string];
        const taken = (await tx.query("SELECT 1 FROM cloud_projects WHERE org_id=$1 AND level='organization' AND lower(name)=$2", [row.org_id, repoName])).rowCount;
        const id = randomUUID();
        // One timestamp for both: revertProjectsMigration reads updated_at=created_at as "nobody edited it".
        await tx.query(`INSERT INTO cloud_projects (id, org_id, name, level, created_by, migrated, created_at, updated_at)
          VALUES ($1,$2,$3,'organization',$4,true,now(),now())`,
          [id, row.org_id, taken ? `${repoOwner}/${repoName}` : repoName, row.created_by]);
        const connection = (await tx.query<{ id: string }>(`SELECT id FROM cloud_github_installations WHERE org_id=$1 AND level='organization'
          AND lower(account_login)=$2 ORDER BY (installation_id IS NOT NULL) DESC LIMIT 1`, [row.org_id, repoOwner])).rows[0];
        await tx.query(`INSERT INTO cloud_project_repositories (project_id, position, repository, repository_id, connection, default_branch, setup, setup_script)
          VALUES ($1,0,$2,$3,$4,$5,$6,$7)`, [id, target.repository.toLowerCase(), target.repositoryId, connection?.id ?? null,
          entry?.ref ?? null, entry?.setup || null, entry?.setupScript || null]);
      }
    }
    return result;
  });
}

/** What each live Cloud Computer installs: the saved recipe, else its build's. */
const RECIPES = `computer AS (
      SELECT c.org_id, coalesce(c.recipe->'repositories', b.recipe->'repositories', '[]') AS repositories
      FROM cloud_v2_computers c JOIN cloud_v2_computer_builds b ON b.id=c.active_build_id AND b.state='succeeded'
      JOIN organizations o ON o.id=c.org_id AND o.deleted_at IS NULL
    ), recipe AS (
      SELECT org_id, lower(r->>'repository') AS repository, r->>'ref' AS branch, nullif(r->>'setup','') AS setup, nullif(r->>'setupScript','') AS script
      FROM computer CROSS JOIN LATERAL jsonb_array_elements(repositories) r
    )`;

/** Organizations whose Cloud Computer says something else than its projects, which nobody sees while ready copies are
 * off. With the setting on, the projects count. */
async function differences(pool: pg.Pool): Promise<{ organizations: string[]; branch: number; setup: number; oneSide: number }> {
  return withSystemTx(pool, async tx => (await tx.query<{ organizations: string[]; branch: number; setup: number; oneSide: number }>(`WITH ${RECIPES}, project AS (
      SELECT p.org_id, lower(r.repository) AS repository, r.default_branch AS branch, r.setup, r.setup_script AS script
      FROM cloud_projects p JOIN cloud_project_repositories r ON r.project_id=p.id
      WHERE p.level='organization' AND p.org_id IN (SELECT org_id FROM computer)
        AND (SELECT count(*) FROM cloud_project_repositories every WHERE every.project_id=p.id)=1
    ), pair AS (
      SELECT coalesce(r.org_id, p.org_id) AS org_id, r.repository IS NULL OR p.repository IS NULL AS one_side,
        r.branch IS DISTINCT FROM p.branch AS branch, r.setup IS DISTINCT FROM p.setup OR r.script IS DISTINCT FROM p.script AS setup
      FROM recipe r FULL JOIN project p ON p.org_id=r.org_id AND p.repository=r.repository
    )
    SELECT coalesce(array_agg(DISTINCT org_id) FILTER (WHERE one_side OR branch OR setup), '{}') AS organizations,
      count(DISTINCT org_id) FILTER (WHERE NOT one_side AND branch)::int AS branch,
      count(DISTINCT org_id) FILTER (WHERE NOT one_side AND setup)::int AS setup,
      count(DISTINCT org_id) FILTER (WHERE one_side)::int AS "oneSide" FROM pair`)).rows[0]!);
}

/** Brings the projects migrateProjects made and nobody edited up to date with the organization's Cloud Computer. They
 * change in place and stay unedited, so the next start can follow again. Never once ready copies have been on: people
 * may have changed or removed their projects since. */
async function followComputer(pool: pg.Pool, organizationId: string): Promise<boolean> {
  return withSystemTx(pool, async tx => {
    await tx.query("SELECT 1 FROM organizations WHERE id=$1 FOR UPDATE", [organizationId]);
    // Locked in a statement of its own, so the removal below sees whatever pointed at a project by then.
    const projects = (await tx.query<{ id: string }>(`WITH ${RECIPES} SELECT p.id FROM cloud_projects p
      JOIN computer USING (org_id) JOIN cloud_v2_computers c ON c.org_id=p.org_id AND c.base_live_at IS NULL
      WHERE p.org_id=$1 AND p.level='organization' AND p.migrated AND p.updated_at=p.created_at
        AND NOT EXISTS (SELECT 1 FROM cloud_v2_ready_copies) FOR UPDATE OF p`, [organizationId])).rows.map(row => row.id);
    if (!projects.length) return false;
    const changed = await tx.query(`WITH ${RECIPES} UPDATE cloud_project_repositories r SET default_branch=e.branch, setup=e.setup, setup_script=e.script
      FROM recipe e WHERE e.org_id=$1 AND r.project_id=ANY($2::uuid[]) AND e.repository=lower(r.repository)
        AND (r.default_branch, r.setup, r.setup_script) IS DISTINCT FROM (e.branch, e.setup, e.script)`, [organizationId, projects]);
    const removed = await tx.query(`WITH ${RECIPES} DELETE FROM cloud_projects p USING cloud_project_repositories r
      WHERE p.id=ANY($2::uuid[]) AND r.project_id=p.id
        AND NOT EXISTS (SELECT 1 FROM recipe e WHERE e.org_id=$1 AND e.repository=lower(r.repository))
        AND NOT EXISTS (SELECT 1 FROM cloud_v2_workspaces x WHERE x.project_id=p.id)
        AND NOT EXISTS (SELECT 1 FROM remote_machine_projects x WHERE x.project_id=p.id)
        AND NOT EXISTS (SELECT 1 FROM cloud_agent_always x WHERE x.project_id=p.id)`, [organizationId, projects]);
    return Boolean(changed.rowCount || removed.rowCount);
  });
}

/** Include the last edits made before the first ready copy. Safe to repeat on each replica.
 * The log gets numbers only. Never rejects. */
export async function prepareProjects(pool: pg.Pool, readyCopies: boolean, log: Pick<Console, "log" | "warn">): Promise<void> {
  await migrateProjects(pool).catch(() => log.warn("[cloud-v2] projects migration will retry at the next start"));
  try {
    let updated = 0, failed = 0;
    for (const organizationId of (await differences(pool)).organizations)
      await followComputer(pool, organizationId).then(changed => { if (changed) updated++; }, () => { failed++; });
    if (failed) log.warn(`[cloud-v2] Projects of ${failed} organization(s) stay as they are until the next start`);
    if (readyCopies) return; // Projects are now authoritative. Do not compare edited projects to the old recipe.
    const { organizations: { length: all }, branch, setup, oneSide } = await differences(pool);
    log.log(`[cloud-v2] Cloud Computers that differ from their projects: ${all}${all ? ` (branch ${branch}, setup ${setup}, only on one side ${oneSide})` : ""}, brought up to date now: ${updated}`);
  } catch {
    log.warn("[cloud-v2] Cloud Computers and their projects could not be compared");
  }
}

/** Removes only what migrateProjects added and nobody changed since. */
export async function revertProjectsMigration(pool: pg.Pool): Promise<{ connections: number; projects: number }> {
  return withSystemTx(pool, async tx => {
    const projects = await tx.query("DELETE FROM cloud_projects WHERE migrated AND updated_at=created_at");
    const connections = await tx.query(`DELETE FROM cloud_github_installations i WHERE migrated AND installation_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM cloud_project_repositories r WHERE r.connection=i.id)`);
    return { connections: connections.rowCount ?? 0, projects: projects.rowCount ?? 0 };
  });
}
