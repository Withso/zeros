import type Database from "better-sqlite3";
import type { HostSessionProvider } from "./agent-sessions";

/** The mode each person last chose for an agent on this host: their next chat with it starts there, on whichever of their devices. */
export class HostPersonModes {
  constructor(private readonly db: Database.Database) {}

  last(accountId: string, provider: HostSessionProvider): string | null {
    return this.db.prepare<[string, string], { mode_id: string }>("SELECT mode_id FROM host_person_modes WHERE account_id = ? AND provider = ?").get(accountId, provider)?.mode_id ?? null;
  }

  save(accountId: string, provider: HostSessionProvider, modeId: string): void {
    this.db.prepare(`INSERT INTO host_person_modes (account_id, provider, mode_id) VALUES (?, ?, ?)
      ON CONFLICT (account_id, provider) DO UPDATE SET mode_id = excluded.mode_id`).run(accountId, provider, modeId);
  }
}
