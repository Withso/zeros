import type Database from "better-sqlite3";
import { withImmediate } from "./host-db";

/**
 * The host-owned transcript (host.db schema 6). Each chat's entries are kept
 * under the remote workspace id and the binding generation the turn ran
 * under, appended in one immediate transaction, so a restart reloads them
 * from the host and a remapped workspace never shows an older mapping's
 * entries. Nothing here names a native id or a host path.
 */

export type HostTranscriptEntry =
  | { seq: number; turnId: string; kind: "text"; text: string; recordedAt: number }
  | { seq: number; turnId: string; kind: "done"; stopReason: string; recordedAt: number };

export interface HostTranscriptWindow {
  entries: HostTranscriptEntry[];
  /** Entries older than the first one returned remain. */
  hasOlder: boolean;
}

/** The most entries one read returns, and the most text it carries. */
export const TRANSCRIPT_WINDOW_LIMIT = 200;
export const TRANSCRIPT_WINDOW_MAX_BYTES = 256 * 1024;

type Row = { seq: number; turn_id: string; kind: "text" | "done"; body: string; recorded_at: number };

export class HostTranscript {
  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now) {}

  append(input: {
    workspaceId: string; bindingGeneration: number; chatId: string; turnId: string;
  } & ({ kind: "text"; text: string } | { kind: "done"; stopReason: string })): number {
    const body = input.kind === "text" ? input.text : input.stopReason;
    return withImmediate(this.db, () => {
      const last = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM host_transcript WHERE workspace_id = ? AND chat_id = ?")
        .get(input.workspaceId, input.chatId) as { seq: number };
      const seq = last.seq + 1;
      this.db.prepare(`INSERT INTO host_transcript
        (workspace_id, binding_generation, chat_id, seq, turn_id, kind, body, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(input.workspaceId, input.bindingGeneration, input.chatId, seq, input.turnId, input.kind, body, this.now());
      return seq;
    });
  }

  /**
   * The newest entries before `before` (all when absent), oldest first,
   * bounded by count and by bytes. Only the binding generation given counts.
   */
  window(input: { workspaceId: string; bindingGeneration: number; chatId: string; before?: number; limit?: number }): HostTranscriptWindow {
    const limit = Math.min(Math.max(1, input.limit ?? TRANSCRIPT_WINDOW_LIMIT), TRANSCRIPT_WINDOW_LIMIT);
    const rows = this.db.prepare(`SELECT seq, turn_id, kind, body, recorded_at FROM host_transcript
      WHERE workspace_id = ? AND chat_id = ? AND binding_generation = ? AND seq < ?
      ORDER BY seq DESC LIMIT ?`)
      .all(input.workspaceId, input.chatId, input.bindingGeneration, input.before ?? Number.MAX_SAFE_INTEGER, limit + 1) as Row[];
    const picked: Row[] = [];
    let bytes = 0;
    for (const row of rows.slice(0, limit)) {
      bytes += Buffer.byteLength(row.body, "utf8");
      // The newest entry is always returned; older ones stop at the byte cap.
      if (picked.length && bytes > TRANSCRIPT_WINDOW_MAX_BYTES) break;
      picked.push(row);
    }
    const hasOlder = rows.length > picked.length;
    return {
      entries: picked.reverse().map(row => row.kind === "text"
        ? { seq: row.seq, turnId: row.turn_id, kind: "text" as const, text: row.body, recordedAt: row.recorded_at }
        : { seq: row.seq, turnId: row.turn_id, kind: "done" as const, stopReason: row.body, recordedAt: row.recorded_at }),
      hasOlder,
    };
  }
}

/** Receipt-backed records of the one controlled edit a fixture turn may make. */
export class HostFixtureEdits {
  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now) {}

  /** Claims the edit for the operation that started the turn; false when that operation already claimed one. */
  claim(input: { operationId: string; turnId: string; workspaceId: string; path: string }): boolean {
    return withImmediate(this.db, () => {
      if (this.db.prepare("SELECT 1 FROM host_fixture_edits WHERE operation_id = ?").get(input.operationId)) return false;
      this.db.prepare(`INSERT INTO host_fixture_edits (operation_id, turn_id, workspace_id, path, state, claimed_at, settled_at)
        VALUES (?, ?, ?, ?, 'claimed', ?, NULL)`).run(input.operationId, input.turnId, input.workspaceId, input.path, this.now());
      return true;
    });
  }

  settle(operationId: string, state: "written" | "refused"): void {
    withImmediate(this.db, () => {
      this.db.prepare("UPDATE host_fixture_edits SET state = ?, settled_at = ? WHERE operation_id = ? AND state = 'claimed'")
        .run(state, this.now(), operationId);
    });
  }

  get(operationId: string): { turnId: string; workspaceId: string; path: string; state: "claimed" | "written" | "refused" } | undefined {
    const row = this.db.prepare("SELECT turn_id, workspace_id, path, state FROM host_fixture_edits WHERE operation_id = ?")
      .get(operationId) as { turn_id: string; workspace_id: string; path: string; state: "claimed" | "written" | "refused" } | undefined;
    return row ? { turnId: row.turn_id, workspaceId: row.workspace_id, path: row.path, state: row.state } : undefined;
  }
}
