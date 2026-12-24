import type Database from "better-sqlite3";
import { RemoteAutomationSchema, type RemoteAutomation } from "@zeros/protocol/agent-handover";

/** What each person lets agents from elsewhere start on this host, and the app that chose it last. */
export class HostAutomationChoices {
  constructor(private readonly db: Database.Database) {}

  read(accountId: string): { setting: RemoteAutomation; controllerId: string } | null {
    const row = this.db.prepare<[string], { setting: string; controller_id: string }>("SELECT setting, controller_id FROM host_automation WHERE account_id = ?").get(accountId);
    if (!row) return null;
    // A newer Zeros may have saved more than this one knows, before somebody went back to it: then each piece of work asks.
    const setting = RemoteAutomationSchema.safeParse(JSON.parse(row.setting));
    return { setting: setting.success ? setting.data : { agents: "ask" }, controllerId: row.controller_id };
  }

  save(accountId: string, controllerId: string, setting: RemoteAutomation, now: number): void {
    this.db.prepare(`INSERT INTO host_automation (account_id, setting, controller_id, chosen_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (account_id) DO UPDATE SET setting = excluded.setting, controller_id = excluded.controller_id, chosen_at = excluded.chosen_at`)
      .run(accountId, JSON.stringify(setting), controllerId, now);
  }
}
