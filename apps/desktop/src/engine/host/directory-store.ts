import type Database from "better-sqlite3";
import { RemoteDirectorySchema, type RemoteDirectory } from "@zeros/protocol/remote-directory";
import type { SavedAge } from "./directory-age";
import type { DirectoryTrust } from "./directory-trust";
import { withImmediate } from "./host-db";

export interface HostEnrollment { machineId: string; origin: string; trust: DirectoryTrust; directory: RemoteDirectory | null; age: SavedAge }
type Row = { machine_id: string; origin: string; key_sequence: number; key: string; document: string | null; age_ms: number | null; age_at: number | null };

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
      directory: readable(row.document), age: { ageMs: row.age_ms, at: row.age_at },
    } : null;
  }

  /**
   * Makes this the host of `machineId`. `personalOwner`: a personal machine's
   * one person, who owns every workspace already on it from the same moment,
   * so none is lost to them. On an organization's machine nobody sees those
   * until its administrator says whose each one is.
   */
  enroll({ machineId, origin, trust, personalOwner }: { machineId: string; origin: string; trust: DirectoryTrust; personalOwner: string | null }, at: number): void {
    withImmediate(this.db, () => {
      this.db.prepare("INSERT INTO host_directory (singleton, machine_id, origin, key_sequence, key, enrolled_at) VALUES (1, ?, ?, ?, ?, ?)")
        .run(machineId, origin, trust.sequence, trust.key, at);
      if (personalOwner) this.db.prepare(`INSERT INTO remote_workspace_access (workspace_id, creator_account, owner_account)
        SELECT workspace_id, ?, ? FROM (SELECT workspace_id FROM remote_workspace_bindings
          UNION SELECT workspace_id FROM remote_workspace_reservations WHERE abandoned_at IS NULL)`).run(personalOwner, personalOwner);
    });
  }

  /** The key, the directory it signed, the names in it and the answer's age, together or not at all. */
  saveAnswer({ trust, directory, age }: Omit<HostEnrollment, "machineId" | "origin"> & { directory: RemoteDirectory }): void {
    withImmediate(this.db, () => {
      this.db.prepare("UPDATE host_directory SET key_sequence = ?, key = ?, revision = ?, document = ?, age_ms = ?, age_at = ?")
        .run(trust.sequence, trust.key, directory.revision, JSON.stringify(directory), age.ageMs, age.at);
      const name = this.db.prepare(`INSERT INTO host_people (account_id, name) VALUES (?, ?)
        ON CONFLICT (account_id) DO UPDATE SET name = excluded.name WHERE name IS NOT excluded.name`);
      for (const person of directory.members) name.run(person.accountId, person.name);
    });
  }

  saveAge(age: SavedAge): void {
    this.db.prepare("UPDATE host_directory SET age_ms = ?, age_at = ?").run(age.ageMs, age.at);
  }
}
