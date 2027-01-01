import { openBoundedDirectorySync } from "@zeros/drive-machine/directory";
import { readdirSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { finderName, pathKey } from "@zeros/protocol/drive/names";
import type { Repository, Discovery } from "../../../shared/drive-control";
import { openZerosDb } from "../db/database";
import { githubRemoteIdentity, projectForRoot } from "../db/projects";
import { worktreesRoot } from "../git/state";
import { githubName } from "./projects";

export interface Binding {
  account: string;
  repository: string;
  scope: string;
  project: string;
  organization: string;
  organization_name: string;
  project_name: string;
  shared: number;
  drive: string;
  private_drive: string;
  origin: string;
  folder: string;
  private_folder: string;
  last_used: number;
  revoked: number;
  chosen: number;
}
export const finderRoot = () => join(dirname(worktreesRoot()), "drive");
export const identity = (q: Repository) => q.repository + ":" + (q.organization ?? "");
export function query(row: Binding): Repository {
  return {
    repository: row.repository,
    organization: row.scope || undefined,
    project: row.chosen ? row.project : undefined,
  };
}
function disk(root: string) {
  try {
    const dir = openBoundedDirectorySync(root);
    try {
      return new Set(readdirSync(dir.path).map(pathKey));
    } finally {
      dir.close();
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return new Set<string>();
    throw e;
  }
}
export class MacCatalog {
  private db = openZerosDb();
  constructor(readonly account: string) {}
  repository(repoRoot: string, organization?: string | null): Repository | undefined {
    const p = projectForRoot(repoRoot);
    if (!p?.originUrl) return;
    const repository = githubRemoteIdentity(repoRoot, "origin", p.originUrl)?.repositoryId;
    if (!repository || !/^[1-9][0-9]{0,19}$/.test(repository)) return;
    const scope = organization ?? "";
    const choice = this.db
      .prepare("SELECT project FROM drive_rooms WHERE account=? AND repository=? AND scope=? AND chosen=1")
      .pluck()
      .get(this.account, repository, scope) as string | null | undefined;
    // Bun's SQLite answers null where Node's says undefined, and the request has no place for null.
    return { repository, organization: organization ?? undefined, project: choice ?? undefined };
  }
  local(root: string, q: Repository) {
    if (q.organization) return;
    const project = projectForRoot(root);
    if (!project?.originUrl) return;
    return this.db
      .prepare(
        `SELECT d.id,d.finder_name,EXISTS(
       SELECT 1 FROM drive_files WHERE drive_id=d.id) AS occupied
       FROM drives d LEFT JOIN drive_projects p ON p.drive_id=d.id
       WHERE d.organization_id IS NULL AND (p.canonical_id=? OR d.github_id=? OR (d.github_id IS NULL AND d.repository=?))
       ORDER BY occupied DESC, (p.canonical_id=?) DESC LIMIT 1`,
      )
      .get(project.canonicalId, q.repository, githubName(project.originUrl) ?? null, project.canonicalId) as
      | { id: string; finder_name: string; occupied: number }
      | undefined;
  }
  prior(q: Repository) {
    return this.db
      .prepare(
        "SELECT * FROM drive_rooms WHERE account=? AND repository=? AND scope=? ORDER BY chosen DESC,revoked,last_used DESC LIMIT 1",
      )
      .get(this.account, q.repository, q.organization ?? "") as Binding | undefined;
  }
  known(q: Repository) {
    return !!this.db.prepare("SELECT 1 FROM drive_rooms WHERE repository=? LIMIT 1").get(q.repository);
  }
  all() {
    return this.db.prepare("SELECT * FROM drive_rooms ORDER BY last_used DESC").all() as Binding[];
  }
  removed(drive: string) {
    this.db.prepare("UPDATE drive_rooms SET revoked=revoked|1 WHERE account=? AND drive=?").run(this.account, drive);
    this.db
      .prepare("UPDATE drive_rooms SET revoked=revoked|2 WHERE account=? AND private_drive=?")
      .run(this.account, drive);
  }
  touch(row: Binding) {
    if (Date.now() - row.last_used < 60_000) return;
    row.last_used = Date.now();
    this.db
      .prepare("UPDATE drive_rooms SET last_used=? WHERE account=? AND project=?")
      .run(row.last_used, this.account, row.project);
  }
  revoke(q: Repository) {
    this.db
      .prepare("UPDATE drive_rooms SET revoked=3 WHERE account=? AND repository=? AND scope=?")
      .run(this.account, q.repository, q.organization ?? "");
  }
  private names(match: Discovery["matches"][number]) {
    const used = this.db
      .prepare("SELECT account,project,organization,folder,private_folder FROM drive_rooms")
      .all() as Binding[];
    const existing = used.find((row) => row.account === this.account && row.project === match.project);
    if (existing) return existing;
    const taken = disk(finderRoot());
    for (const key of this.db
      .prepare(
        "SELECT finder_key FROM drives UNION SELECT finder_key FROM drive_redirects WHERE finder_key IS NOT NULL",
      )
      .pluck()
      .all())
      taken.add(String(key));
    for (const row of used) taken.add(pathKey(dirname(row.folder)));
    const org = used.find((row) => row.account === this.account && row.organization === match.organization);
    const parent = org ? dirname(org.folder) : finderName(match.organizationName, (key) => taken.has(key));
    const files = disk(join(finderRoot(), parent));
    for (const row of used)
      if (dirname(row.folder) === parent) {
        files.add(pathKey(basename(row.folder)));
        files.add(pathKey(basename(row.private_folder)));
      }
    const name = finderName(match.projectName, (key) => files.has(key));
    files.add(pathKey(name));
    const personal = finderName("Private - " + match.projectName, (key) => files.has(key));
    return { folder: join(parent, name), private_folder: join(parent, personal) };
  }
  register(q: Repository, match: Discovery["matches"][number], grant: NonNullable<Discovery["grant"]>) {
    const drives = grant.drives.filter((d) => d.project === match.project);
    const drive = drives.find((d) => d.kind === "project")?.id,
      personal = drives.find((d) => d.kind === "private")?.id;
    if (
      !drive ||
      !personal ||
      drive === personal ||
      (q.organization && match.organization !== q.organization) ||
      (q.project && q.project !== match.project)
    )
      throw Error("Incomplete Drive grant");
    const { folder, private_folder } = this.names(match);
    const previous = this.prior(q);
    this.db.transaction(() => {
      this.revoke(q);
      this.db
        .prepare(
          `INSERT OR REPLACE INTO drive_rooms(account,repository,scope,project,organization,organization_name,project_name,
        shared,drive,private_drive,origin,folder,private_folder,parent_key,last_used,revoked,chosen)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)`,
        )
        .run(
          this.account,
          q.repository,
          q.organization ?? "",
          match.project,
          match.organization,
          match.organizationName,
          match.projectName,
          Number(match.shared),
          drive,
          personal,
          grant.origin,
          folder,
          private_folder,
          pathKey(dirname(folder)),
          previous?.last_used ?? Date.now(),
          Number(!!q.project),
        );
    })();
    return this.prior(q)!;
  }
}
