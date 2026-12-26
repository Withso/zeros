import type Database from "better-sqlite3";
import { RemoteDirectorySchema, type RemoteDirectory } from "@zeros/protocol/remote-directory";
import type { SavedAge } from "./directory-age";
import type { DirectoryTrust } from "./directory-trust";
import { withImmediate } from "./host-db";

/** `origin`: the control plane this host was enrolled with, and the only one it asks. */
export interface HostEnrollment { machineId: string; origin: string; trust: DirectoryTrust; directory: RemoteDirectory | null; age: SavedAge; paused: boolean }
type Row = { machine_id: string; origin: string; key_sequence: number; key: string; document: string | null; age_ms: number | null; age_at: number | null; paused_at: number | null };

function readable(document: string | null): RemoteDirectory | null {
  if (document === null) return null;
  try { return RemoteDirectorySchema.parse(JSON.parse(document)); } catch { return null; }
}

/** `host_directory`: the machine this host is enrolled as, the key it trusts, and the last directory it took. */
export class HostDirectoryStore {
  constructor(private readonly db: Database.Database) {}

  /** Null: nobody enrolled this host. A document this version can't read counts as none, so the host waits for an answer. */
  read(): HostEnrollment | null {
    const row = this.db.prepare("SELECT * FROM host_directory").get() as Row | undefined;
    return row ? {
      machineId: row.machine_id, origin: row.origin, trust: { sequence: row.key_sequence, key: row.key },
      directory: readable(row.document), age: { ageMs: row.age_ms, at: row.age_at }, paused: row.paused_at !== null,
    } : null;
  }

  /**
   * Makes this the host of `machineId`. `personalOwner`: a personal machine's
   * one person, who owns every workspace already on it from the same moment,
   * so none is lost to them. On an organization's machine nobody sees those
   * until its administrator says whose each one is.
   */
  enroll({ machineId, origin, trust, personalOwner }: {
    machineId: string; origin: string; trust: DirectoryTrust; personalOwner: string | null;
  }, at: number): void {
    withImmediate(this.db, () => {
      this.db.prepare("INSERT INTO host_directory (singleton, machine_id, origin, key_sequence, key, enrolled_at) VALUES (1, ?, ?, ?, ?, ?)")
        .run(machineId, origin, trust.sequence, trust.key, at);
      if (personalOwner) this.db.prepare(`INSERT INTO remote_workspace_access (workspace_id, creator_account, owner_account)
        SELECT workspace_id, ?, ? FROM (SELECT workspace_id FROM remote_workspace_bindings
          UNION SELECT workspace_id FROM remote_workspace_reservations WHERE abandoned_at IS NULL)`).run(personalOwner, personalOwner);
    });
  }

  /**
   * This host belongs to nobody again. Every paired device's access ends with
   * it, first: without a directory each grant would reach every workspace in
   * its repositories. Whose each workspace was goes too, so the next owner
   * starts as the first did.
   */
  release(at: number): number {
    return withImmediate(this.db, () => {
      const ended = this.db.prepare("UPDATE host_controllers SET grant_epoch = grant_epoch + 1, revoked_at = ? WHERE revoked_at IS NULL").run(at).changes;
      for (const table of ["host_clone_key", "host_directory", "host_person_modes", "host_kept_approvals", "remote_workspace_shares", "remote_workspace_access", "host_repository_projects", "host_directory_devices", "host_automation", "host_github_standing"])
        this.db.prepare(`DELETE FROM ${table}`).run();
      return ended;
    });
  }

  /** The project a repository's workspaces belong to. Null takes it out: nobody but the machine's owner sees them then. */
  place(repositoryId: string, projectId: string | null, at: number): void {
    if (projectId === null) this.db.prepare("DELETE FROM host_repository_projects WHERE repository_id = ?").run(repositoryId);
    else this.db.prepare(`INSERT INTO host_repository_projects (repository_id, project_id, placed_at) VALUES (?, ?, ?)
      ON CONFLICT (repository_id) DO UPDATE SET project_id = excluded.project_id, placed_at = excluded.placed_at WHERE project_id <> excluded.project_id`)
      .run(repositoryId, projectId, at);
  }

  /** `usable`: without the repositories their owner retired. */
  placed(usable = false): Map<string, string> {
    return new Map((this.db.prepare(`SELECT p.repository_id, p.project_id FROM host_repository_projects p${usable
      ? " JOIN host_repositories r ON r.repository_id = p.repository_id AND r.retired_at IS NULL" : ""}`).all() as { repository_id: string; project_id: string }[])
      .map(row => [row.repository_id, row.project_id]));
  }

  /** The key, the directory it signed, the names in it and the answer's age, together or not at all. It ends a pause. */
  saveAnswer({ trust, directory, age }: Omit<HostEnrollment, "machineId" | "origin" | "paused"> & { directory: RemoteDirectory }): void {
    withImmediate(this.db, () => {
      this.db.prepare("UPDATE host_directory SET key_sequence = ?, key = ?, revision = ?, document = ?, age_ms = ?, age_at = ?, paused_at = NULL")
        .run(trust.sequence, trust.key, directory.revision, JSON.stringify(directory), age.ageMs, age.at);
      const name = this.db.prepare(`INSERT INTO host_people (account_id, name) VALUES (?, ?)
        ON CONFLICT (account_id) DO UPDATE SET name = excluded.name WHERE name IS NOT excluded.name`);
      const listed = this.db.prepare("INSERT INTO host_directory_devices (device_key, listed_at) VALUES (?, ?) ON CONFLICT DO NOTHING");
      for (const person of directory.members) {
        name.run(person.accountId, person.name);
        for (const key of person.devices) listed.run(key, age.at ?? 0);
      }
    });
  }

  /** Every device key a directory here ever named. */
  listedDevices(): string[] {
    return this.db.prepare("SELECT device_key FROM host_directory_devices").pluck().all() as string[];
  }

  /** Until {@link saveAnswer}. */
  pause(at: number): void {
    this.db.prepare("UPDATE host_directory SET paused_at = ? WHERE paused_at IS NULL").run(at);
  }

  saveAge(age: SavedAge): void {
    this.db.prepare("UPDATE host_directory SET age_ms = ?, age_at = ?").run(age.ageMs, age.at);
  }
}
