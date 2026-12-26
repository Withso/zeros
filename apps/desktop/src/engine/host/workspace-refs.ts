import type Database from "better-sqlite3";
import type { PublishScope } from "./publish-branch";

export type RefKind = "branch" | "tag" | "stash";
type Owner = Pick<PublishScope, "workspaceId"> & { repositoryId: string };

export class HostWorkspaceRefs {
  constructor(private readonly db: Database.Database, private readonly now: () => number) {}

  record(owner: Owner, kind: RefKind, name: string) {
    this.db.prepare(`INSERT INTO host_workspace_refs(repository_id,kind,name,workspace_id,recorded_at)
      VALUES (?,?,?,?,?) ON CONFLICT(repository_id,kind,name) DO UPDATE SET workspace_id=excluded.workspace_id, recorded_at=excluded.recorded_at`)
      .run(owner.repositoryId, kind, name, owner.workspaceId, this.now());
  }

  observe(owner: Owner, name: string, from?: string) {
    this.db.transaction(() => {
      if (from) {
        if (!this.owns(owner, "branch", from)) return;
        this.remove(owner, "branch", from);
      }
      this.db.prepare(`INSERT INTO host_workspace_refs(repository_id,kind,name,workspace_id,recorded_at)
        VALUES (?, 'branch', ?, ?, ?) ON CONFLICT DO NOTHING`).run(owner.repositoryId, name, owner.workspaceId, this.now());
    })();
  }

  /** The workspace that a name was written down for last. */
  owner({ repositoryId }: Pick<Owner, "repositoryId">, kind: RefKind, name: string): string | undefined {
    const row = this.db.prepare("SELECT workspace_id FROM host_workspace_refs WHERE repository_id=? AND kind=? AND name=?").get(repositoryId, kind, name) as { workspace_id: string } | undefined;
    return row?.workspace_id;
  }

  owns(owner: Owner, kind: RefKind, name: string) {
    return !!this.db.prepare("SELECT 1 FROM host_workspace_refs WHERE repository_id=? AND kind=? AND name=? AND workspace_id=?")
      .get(owner.repositoryId, kind, name, owner.workspaceId);
  }

  remove(owner: Owner, kind: RefKind, name: string) {
    if (!this.db.prepare("DELETE FROM host_workspace_refs WHERE repository_id=? AND kind=? AND name=? AND workspace_id=?")
      .run(owner.repositoryId, kind, name, owner.workspaceId).changes) throw new Error("Reference ownership changed");
  }

  stashes(owner: Owner) {
    return new Set(this.db.prepare("SELECT name FROM host_workspace_refs WHERE repository_id=? AND workspace_id=? AND kind='stash'")
      .pluck().all(owner.repositoryId, owner.workspaceId) as string[]);
  }
}
