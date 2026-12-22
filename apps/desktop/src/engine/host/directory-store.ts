import type Database from "better-sqlite3";
import { RemoteDirectorySchema, type RemoteDirectory } from "@zeros/protocol/remote-directory";
import type { SavedAge } from "./directory-age";
import type { DirectoryTrust } from "./directory-trust";
import { withImmediate } from "./host-db";

export interface HostEnrollment { machineId: string; trust: DirectoryTrust; directory: RemoteDirectory | null; age: SavedAge }
type Row = { machine_id: string; key_sequence: number; key: string; document: string | null; age_ms: number | null; age_at: number | null };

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
      machineId: row.machine_id, trust: { sequence: row.key_sequence, key: row.key },
      directory: readable(row.document), age: { ageMs: row.age_ms, at: row.age_at },
    } : null;
  }

  enroll(input: { machineId: string; trust: DirectoryTrust }, at: number): void {
    this.db.prepare("INSERT INTO host_directory (singleton, machine_id, key_sequence, key, enrolled_at) VALUES (1, ?, ?, ?, ?)")
      .run(input.machineId, input.trust.sequence, input.trust.key, at);
  }

  /** The key, the directory it signed and the answer's age, together or not at all. */
  saveAnswer({ trust, directory, age }: Omit<HostEnrollment, "machineId"> & { directory: RemoteDirectory }): void {
    withImmediate(this.db, () => this.db.prepare(
      "UPDATE host_directory SET key_sequence = ?, key = ?, revision = ?, document = ?, age_ms = ?, age_at = ?",
    ).run(trust.sequence, trust.key, directory.revision, JSON.stringify(directory), age.ageMs, age.at));
  }

  saveAge(age: SavedAge): void {
    this.db.prepare("UPDATE host_directory SET age_ms = ?, age_at = ?").run(age.ageMs, age.at);
  }
}
