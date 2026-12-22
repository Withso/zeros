import { SqlitePromptStore, SqliteTranscriptSenders } from "../prompt-store";
import { latestHostSchemaVersion } from "../host-db";
import type Database from "better-sqlite3";
import type { HostPromptStore, HostSender, PromptStatus, QueueState } from "../prompt-queue";

export function promptStore(db: Database.Database): HostPromptStore {
  if (latestHostSchemaVersion() >= 21) return new SqlitePromptStore(db);
  db.exec("CREATE TABLE IF NOT EXISTS test_prompt_state (id TEXT PRIMARY KEY, value TEXT)");
  const write = db.prepare("INSERT OR REPLACE INTO test_prompt_state VALUES (?, ?)");
  const get = db.prepare<[string], { value: string }>("SELECT value FROM test_prompt_state WHERE id = ?");
  return {
    load: () => db.prepare<[], { value: string }>("SELECT value FROM test_prompt_state WHERE id LIKE 'chat:%'")
      .all().map(row => JSON.parse(row.value) as QueueState),
    status(id) {
      const row = get.get(id);
      return row && JSON.parse(row.value) as PromptStatus;
    },
    save: db.transaction((key: string, state: QueueState | null, changes: PromptStatus[]) => {
      if (state) write.run("chat:" + key, JSON.stringify(state));
      else db.prepare("DELETE FROM test_prompt_state WHERE id = ?").run("chat:" + key);
      for (const change of changes) write.run(change.sender.operationId, JSON.stringify(change));
    }),
  };
}

export function transcriptSenders(db: Database.Database) {
  if (latestHostSchemaVersion() >= 21) return new SqliteTranscriptSenders(db);
  db.exec("CREATE TABLE IF NOT EXISTS test_senders (turn_id TEXT, seq INTEGER, sender TEXT, PRIMARY KEY(turn_id, seq))");
  return {
    set(turnId: string, seq: number, sender: HostSender) {
      db.prepare("INSERT INTO test_senders VALUES (?, ?, ?)").run(turnId, seq, JSON.stringify(sender));
    },
    get(turnId: string, seq: number) {
      const row = db.prepare<[string, number], { sender: string }>("SELECT sender FROM test_senders WHERE turn_id = ? AND seq = ?").get(turnId, seq);
      return row ? JSON.parse(row.sender) as HostSender : null;
    },
  };
}
