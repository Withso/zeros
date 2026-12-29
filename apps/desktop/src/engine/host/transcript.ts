import { remoteTurnNoticeText } from "../../../shared/remote-turn-notice";
import type { RemoteSender } from "@zeros/protocol/remote-authority";
import { AGENT_HANDOVER_SERVER_LIMITS } from "@zeros/protocol/agent-handover-server";
import type { HostSender } from "./prompt-queue";
import type Database from "better-sqlite3";
import { REMOTE_REFUSAL_FALLBACK_TEXT } from "@zeros/protocol/remote-pairing";
import { withImmediate } from "./host-db";
import { TAKEN_BACK } from "./rewinds";
import { TRANSCRIPT_ENTRY_MAX_BYTES, TRANSCRIPT_WINDOW_LIMIT } from "./operation-params";
import {
  REMOTE_HISTORY_REPLY_BYTES,
  RemoteAgentUpdateSchema, remoteUpdateText, REMOTE_SEARCH_DEFAULT_LIMIT, REMOTE_SEARCH_MAX_BYTES,
  type RemoteAgentUpdate, type RemoteMessageSearchResult,
} from "@zeros/protocol/remote-agents";
import { MessageSearchError, MessageSearchIndex, messageSearchInput, type AgentTextMessage } from "@zeros/protocol/agent-messages";
import { openSqlite } from "../db/sqlite";

/**
 * The host-owned transcript (host.db schema 6; refusals from schema 8; provider session updates from schema 15). Each chat's entries are kept
 * under the remote workspace id and the binding generation the turn ran
 * under, appended in one immediate transaction, so a restart reloads them
 * from the host and a remapped workspace never shows an older mapping's
 * entries. Nothing here names a native id or a host path.
 */

export type HostInterruption = "restart" | "recovered" | "unknown";

export type HostTranscriptEntry =
  | { seq: number; turnId: string; kind: "user"; text: string; sender?: RemoteSender | null; recordedAt: number }
  | { seq: number; turnId: string; kind: "text"; text: string; recordedAt: number }
  | { seq: number; turnId: string; kind: "done"; interruption?: HostInterruption; stopReason: string; recordedAt: number }
  /** The agent asked for a capability its turn's owner isn't granted, so the host never offered it (schema 8). */
  | { seq: number; turnId: string; kind: "refused"; capability: "edit"; reason: "capability-not-granted"; recordedAt: number }
  /** A provider session's activity in full (schema 15); sessions that don't speak agent sessions see its text or nothing. */
  | { seq: number; turnId: string; kind: "update"; update: RemoteAgentUpdate; recordedAt: number }
  /** Entries that were reported live but could not be recorded before this point. */
  | { seq: number; turnId: string; kind: "gap"; missing: number; recordedAt: number };

/** One entry's content, as the adapter hands it over. */
export type HostTranscriptEntryInput =
  | { kind: "user"; text: string; sender?: HostSender }
  | { kind: "text"; text: string }
  | { kind: "done"; interruption?: HostInterruption; stopReason: string }
  | { kind: "update"; update: RemoteAgentUpdate }
  | { kind: "refused"; capability: "edit"; reason: "capability-not-granted" };

export type HostTranscriptAppend = {
  workspaceId: string; bindingGeneration: number; chatId: string; turnId: string;
} & HostTranscriptEntryInput;

export interface HostTranscriptWindow {
  entries: HostTranscriptEntry[];
  /** Entries older than the first one returned remain. */
  hasOlder: boolean;
}

export { TRANSCRIPT_ENTRY_MAX_BYTES, TRANSCRIPT_WINDOW_LIMIT };

export const TRANSCRIPT_WINDOW_MAX_BYTES = 256 * 1024;

type Row = { seq: number; turn_id: string; kind: HostTranscriptEntry["kind"]; body: string; recorded_at: number };

/**
 * What one row costs against the window's byte cap. A version 2 session is
 * sent the fixed fallback text in a refusal's place, so a refusal costs the
 * larger of its stored body and that text: one window fits every recipient.
 */
const REFUSAL_FALLBACK_BYTES = Buffer.byteLength(REMOTE_REFUSAL_FALLBACK_TEXT, "utf8");
const windowBytes = (row: Row) => {
  const stored = Buffer.byteLength(row.body, "utf8");
  return row.kind === "refused" ? Math.max(stored, REFUSAL_FALLBACK_BYTES) : stored;
};

export function recordMachinePayer(db: Database.Database, turnId: string, provider: string) {
  db.prepare("INSERT INTO host_turn_payers (turn_id, source, provider) VALUES (?, 'machine', ?)").run(turnId, provider);
}

export type HostTranscriptTurn = { workspaceId: string; bindingGeneration: number; chatId: string; turnId: string };

/** The sender belongs to a specific user entry. A steer can share the turn
 * with a prompt from a different device. Writes join the append transaction. */
export interface HostTranscriptSenders {
  set(turnId: string, seq: number, sender: HostSender): void;
  get(turnId: string, seq: number): RemoteSender | null;
}

export class HostTranscript {
  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now,
    private readonly senders?: HostTranscriptSenders) {}

  /**
   * Durable evidence that a turn's transcript is not yet whole, written before
   * the provider starts. It stays until the turn's `done` entry is recorded;
   * a host that starts and finds it writes a gap (see host-db's recovery).
   */
  openTurn(turn: HostTranscriptTurn, provider?: string): void {
    this.db.transaction(() => {
      if (provider) recordMachinePayer(this.db, turn.turnId, provider);
      this.db.prepare(`INSERT INTO host_transcript_turns (turn_id, workspace_id, binding_generation, chat_id, unrecorded, opened_at)
        VALUES (?, ?, ?, ?, 0, ?)`).run(turn.turnId, turn.workspaceId, turn.bindingGeneration, turn.chatId, this.now());
    }).immediate();
  }

  /** A turn that never started reported nothing, so its transcript is whole. */
  closeTurn(turnId: string): void {
    withImmediate(this.db, () => {
      this.db.prepare("DELETE FROM host_transcript_turns WHERE turn_id = ?").run(turnId);
    });
  }

  /** Counts one entry the turn reported and could not record, where host.db still takes a write. */
  noteUnrecorded(turnId: string): void {
    withImmediate(this.db, () => {
      this.db.prepare("UPDATE host_transcript_turns SET unrecorded = unrecorded + 1 WHERE turn_id = ?").run(turnId);
    });
  }

  /**
   * Appends one entry. `missingBefore` entries that could not be recorded
   * earlier are written first, in the same transaction, as one gap; that gap
   * accounts for the open turns' counts in this chat, and closes the ended
   * turns in `closeTurns` whose only loss it records. A `done` entry closes its turn.
   */
  append(input: HostTranscriptAppend, options: { missingBefore?: number; closeTurns?: readonly string[] } = {}): number {
    // A refusal's reason is fixed: only the capability is stored.
    const body = input.kind === "done" ? input.stopReason : input.kind === "refused" ? input.capability
      : input.kind === "update" ? JSON.stringify(input.update) : input.text;
    return this.db.transaction(() => {
      const last = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM host_transcript WHERE workspace_id = ? AND chat_id = ?")
        .get(input.workspaceId, input.chatId) as { seq: number };
      let seq = last.seq + 1;
      const insert = this.db.prepare(`INSERT INTO host_transcript
        (workspace_id, binding_generation, chat_id, seq, turn_id, kind, body, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      const now = this.now();
      if (options.missingBefore && options.missingBefore > 0) {
        insert.run(input.workspaceId, input.bindingGeneration, input.chatId, seq, input.turnId, "gap", String(options.missingBefore), now);
        seq += 1;
      }
      insert.run(input.workspaceId, input.bindingGeneration, input.chatId, seq, input.turnId, input.kind, body, now);
      if (input.kind === "done" && input.interruption)
        this.db.prepare("INSERT INTO host_turn_interruptions (turn_id, reason) VALUES (?, ?)").run(input.turnId, input.interruption);
      if (input.kind === "user" && input.sender) {
        if (!this.senders) throw new Error("Transcript sender storage unavailable");
        this.senders.set(input.turnId, seq, input.sender);
      }
      if (options.missingBefore && options.missingBefore > 0) {
        this.db.prepare("UPDATE host_transcript_turns SET unrecorded = 0 WHERE workspace_id = ? AND binding_generation = ? AND chat_id = ?")
          .run(input.workspaceId, input.bindingGeneration, input.chatId);
        const close = this.db.prepare("DELETE FROM host_transcript_turns WHERE turn_id = ? AND workspace_id = ? AND chat_id = ?");
        for (const turnId of options.closeTurns ?? []) close.run(turnId, input.workspaceId, input.chatId);
      }
      if (input.kind === "done") this.db.prepare("DELETE FROM host_transcript_turns WHERE turn_id = ?").run(input.turnId);
      return seq;
    }).immediate();
  }

  previews(workspaceId: string, generation: number, chatIds: readonly string[]) {
    const rows = this.db.prepare<[string, string, number], Row>(`SELECT seq, turn_id, kind, body, recorded_at
      FROM host_transcript WHERE workspace_id = ? AND chat_id = ? AND binding_generation = ? AND NOT ${TAKEN_BACK} ORDER BY seq`);
    let scanned = 0, bytes = 0, promptBytes = 0;
    const previews = [];
    for (const chatId of chatIds) {
      let first: Extract<HostTranscriptEntry, { kind: "user" }> | undefined;
      let answered = false, userMessageCount = 0, lastMessageAt = 0;
      for (const row of rows.iterate(workspaceId, chatId, generation)) {
        // A missing prompt changes both the seed and the count. Never report a partial scan as complete.
        bytes += Buffer.byteLength(row.body);
        if (++scanned > 10_000 || bytes > 8 * 1024 * 1024) return null;
        const entry = entryOf(row);
        if (entry.kind === "gap") return null;
        lastMessageAt = Math.max(lastMessageAt, entry.recordedAt);
        if (entry.kind === "user") {
          userMessageCount++;
          first ??= entry;
        } else if (first && !answered) {
          answered = (entry.kind === "done" && entry.turnId === first.turnId) ||
            (entry.kind === "text" && !!entry.text.trim()) ||
            (entry.kind === "update" && (!!remoteUpdateText(entry.update)?.trim() ||
              (entry.update.sessionUpdate === "tool_call" && !entry.update.parentToolId)));
        }
      }
      if (!first) continue;
      promptBytes += Buffer.byteLength(first.text);
      if (promptBytes > REMOTE_HISTORY_REPLY_BYTES) return null;
      previews.push({ chatId, seq: first.seq, prompt: first.text, answered, userMessageCount, lastMessageAt });
    }
    return previews;
  }

  search(input: {
    workspaceId: string; bindingGeneration: number; chatIds: ReadonlySet<string>; query: string; limit?: number;
  }): RemoteMessageSearchResult | null {
    const { workspaceId, bindingGeneration, chatIds } = input;
    const limit = input.limit ?? REMOTE_SEARCH_DEFAULT_LIMIT;
    const query = messageSearchInput(input.query, limit + 1);
    const memory = openSqlite(":memory:");
    type Hit = RemoteMessageSearchResult["hits"][number] & { sender?: RemoteSender | null };
    const index = new MessageSearchIndex<Hit>({
      exec: sql => memory.exec(sql),
      prepare: sql => memory.prepare<(string | number)[], Record<string, unknown>>(sql),
      close: () => memory.close(),
    });
    try {
      const page = this.db.prepare<[string, string, number, number], Row>(`SELECT seq, turn_id, kind, body, recorded_at
        FROM host_transcript WHERE workspace_id = ? AND chat_id = ? AND binding_generation = ? AND seq > ? AND NOT ${TAKEN_BACK}
        ORDER BY seq LIMIT 32`);
      const messages: Hit[] = [];
      let scanned = 0, bytes = 0, incomplete = false;
      index.checkBatch(chatIds.size, 0);
      for (const chatId of chatIds) {
        let seq = 0;
        const keyed = new Map<string, Hit>();
        let trailing: { turnId: string; hit: Hit } | undefined;
        for (;;) {
          index.remaining();
          const rows = page.all(workspaceId, chatId, bindingGeneration, seq);
          if (!rows.length) break;
          scanned += rows.length;
          bytes += rows.reduce((sum, row) => sum + Buffer.byteLength(row.body), 0);
          // Charge even filtered updates to the scan budget.
          index.checkBatch(scanned, bytes);
          for (const row of rows) {
            const entry = entryOf(row);
            seq = entry.seq;
            if (entry.kind === "gap") {
              incomplete = true;
              keyed.clear();
            }
            const text = entry.kind === "user" || entry.kind === "text" ? entry.text :
              entry.kind === "update" ? remoteUpdateText(entry.update) : null;
            if (!text) { trailing = undefined; continue; }
            // Keyed provider deltas can straddle tools. Unkeyed text only extends the trailing reply.
            const messageId = entry.kind === "update" && entry.update.sessionUpdate === "agent_message_chunk"
              ? entry.update.messageId : undefined;
            const key = messageId && JSON.stringify([entry.turnId, messageId]);
            const previous: Hit | undefined = key ? keyed.get(key)
              : entry.kind !== "user" && trailing?.turnId === entry.turnId ? trailing.hit : undefined;
            const hit: Hit = previous ?? { chatId, seq, recordedAt: entry.recordedAt, text: "" };
            if (entry.kind === "user" && this.senders) hit.sender = this.senders.get(entry.turnId, seq);
            hit.text += text;
            if (!previous) messages.push(hit);
            if (key) keyed.set(key, hit);
            trailing = key || entry.kind === "user" ? undefined : { turnId: entry.turnId, hit };
          }
        }
      }
      for (const hit of messages) index.add(hit, JSON.stringify({ text: hit.text }));
      const matches = index.search(query);
      const result: RemoteMessageSearchResult = { workspaceId, bindingGeneration, hits: [], incomplete, truncated: false };
      let size = Buffer.byteLength(JSON.stringify(result));
      for (const hit of matches) {
        size += Buffer.byteLength(JSON.stringify(hit)) + 1;
        if (result.hits.length >= limit || size > REMOTE_SEARCH_MAX_BYTES) {
          if (result.hits.length === 0) return null;
          result.truncated = true;
          break;
        }
        result.hits.push(hit);
      }
      index.remaining();
      return result;
    } catch (error) {
      if (error instanceof MessageSearchError && error.code === "SEARCH_LIMIT") return null;
      throw error;
    } finally {
      index.close();
    }
  }

  /**
   * The newest entries before `before` (all when absent), oldest first,
   * bounded by count and by bytes. Only the binding generation given counts.
   * `whole`: also what somebody took back, for an app that wouldn't know why entries are missing.
   */
  window(input: { workspaceId: string; bindingGeneration: number; chatId: string; before?: number; limit?: number; whole?: boolean }): HostTranscriptWindow {
    const limit = Math.min(Math.max(1, input.limit ?? TRANSCRIPT_WINDOW_LIMIT), TRANSCRIPT_WINDOW_LIMIT);
    const rows = this.db.prepare(`SELECT seq, turn_id, kind, body, recorded_at FROM host_transcript
      WHERE workspace_id = ? AND chat_id = ? AND binding_generation = ? AND seq < ? ${input.whole ? "" : `AND NOT ${TAKEN_BACK}`}
      ORDER BY seq DESC LIMIT ?`)
      .all(input.workspaceId, input.chatId, input.bindingGeneration, input.before ?? Number.MAX_SAFE_INTEGER, limit + 1) as Row[];
    const picked: Row[] = [];
    let bytes = 0;
    for (const row of rows.slice(0, limit)) {
      bytes += windowBytes(row);
      // The newest entry is always returned; older ones stop at the byte cap.
      if (picked.length && bytes > TRANSCRIPT_WINDOW_MAX_BYTES) break;
      picked.push(row);
    }
    const hasOlder = rows.length > picked.length;
    return {
      entries: picked.reverse().map(row => {
        const entry = entryOf(row);
        if (entry.kind === "done" && entry.stopReason === "interrupted") {
          const reason = this.db.prepare("SELECT reason FROM host_turn_interruptions WHERE turn_id = ?").pluck().get(entry.turnId);
          if (reason !== undefined) entry.interruption = reason === "restart" || reason === "recovered" ? reason : "unknown";
        }
        if (entry.kind === "user" && this.senders) entry.sender = this.senders.get(entry.turnId, entry.seq);
        return entry;
      }),
      hasOlder,
    };
  }

  /**
   * How a turn ended, and its last answer: the agent's own text since the last tool it started. Of a turn that ended early, all
   * it had written since a person's last message. Null while it runs. `whole` is false when that was too long to read all of it;
   * what is returned then is its newest part. What a person took back since has no answer any more.
   */
  ended(input: { workspaceId: string; chatId: string; turnId: string }): { stopReason: string; answer: string; whole: boolean; at: number } | null {
    const rows = this.db.prepare(`SELECT seq, turn_id, kind, body, recorded_at, ${TAKEN_BACK} AS taken_back FROM host_transcript
      WHERE workspace_id = ? AND chat_id = ? AND turn_id = ? ORDER BY seq DESC`).iterate(input.workspaceId, input.chatId, input.turnId) as IterableIterator<Row & { taken_back: number }>;
    let stopReason: string | null = null, at = 0, early = false, bytes = 0, scanned = 0, whole = true;
    let notice: string | null = null;
    const parts: string[] = [];
    // The parts before the last tool that split them, so that several tools in a row split them once.
    let split = 0;
    for (const row of rows) {
      const entry = entryOf(row);
      if (stopReason === null) {
        if (entry.kind !== "done") return null;
        stopReason = entry.stopReason; at = entry.recordedAt;
        if (row.taken_back) break;
        early = stopReason === "cancelled" || stopReason === "interrupted";
        continue;
      }
      if (++scanned > 10_000 || bytes > ANSWER_READ_BYTES) {
        whole = false;
        break;
      }
      if (scanned === 1 && entry.kind === "update") {
        notice = remoteTurnNoticeText(entry.turnId, entry.update);
        if (notice !== null) continue;
      }
      const text = entry.kind === "text" ? entry.text : entry.kind === "update" ? remoteUpdateText(entry.update) : null;
      if (text !== null) {
        bytes += Buffer.byteLength(text);
        // Whoever hears of it gets no more than this, and what came last says the most.
        if (early && parts.length && bytes > AGENT_HANDOVER_SERVER_LIMITS.resultBytes) {
          whole = false;
          break;
        }
        parts.push(text);
      } else if (entry.kind !== "update") break;
      else if (entry.update.sessionUpdate === "tool_call" && !entry.update.parentToolId) {
        if (!early) break;
        if (parts.length > split) {
          split = parts.push("\n\n");
          bytes += 2;
        }
      }
    }
    if (split && parts.length === split) parts.pop();
    let answer = parts.reverse().join("");
    if (notice) {
      // Reserve room for the reason before the handover cuts the answer to its first 64 KiB.
      const suffix = answer ? "\n\n" + notice : notice;
      const room = Math.max(0, AGENT_HANDOVER_SERVER_LIMITS.resultBytes - Buffer.byteLength(suffix));
      if (Buffer.byteLength(answer) > room) {
        const prefix = Buffer.alloc(room);
        answer = prefix.toString("utf8", 0, prefix.write(answer));
        whole = false;
      }
      answer += suffix;
    }
    return stopReason === null ? null : { stopReason, answer, whole, at };
  }

  /** What people and the agent said before this turn, the newest that `limit` messages hold, oldest first. `older`: there was more. */
  said(input: { workspaceId: string; bindingGeneration: number; chatId: string; turnId: string; limit: number }): { messages: AgentTextMessage[]; older: boolean } {
    const rows = this.db.prepare(`SELECT seq, turn_id, kind, body, recorded_at FROM host_transcript
      WHERE workspace_id = ? AND chat_id = ? AND binding_generation = ? AND turn_id <> ? AND NOT ${TAKEN_BACK} ORDER BY seq DESC`)
      .iterate(input.workspaceId, input.chatId, input.bindingGeneration, input.turnId) as IterableIterator<Row>;
    type Said = Pick<AgentTextMessage, "role"> & { id: string; createdAt: number; parts: string[] };
    const found: Said[] = [], keyed = new Map<string, Said>();
    let leading: { turnId: string; said: Said } | undefined, scanned = 0, bytes = 0, older = false;
    for (const row of rows) {
      bytes += Buffer.byteLength(row.body);
      if (++scanned > 10_000 || bytes > ANSWER_READ_BYTES) { older = true; break; }
      const entry = entryOf(row);
      const text = entry.kind === "user" || entry.kind === "text" ? entry.text : entry.kind === "update" ? remoteUpdateText(entry.update) : null;
      if (!text) { leading = undefined; continue; }
      const role = entry.kind === "user" ? "user" as const : "agent" as const;
      // The parts of one message share its id, or else follow each other.
      const messageId = entry.kind === "update" && entry.update.sessionUpdate === "agent_message_chunk" ? entry.update.messageId : undefined;
      const key = messageId && JSON.stringify([entry.turnId, messageId]);
      let said = key ? keyed.get(key) : role === "agent" && leading?.turnId === entry.turnId ? leading.said : undefined;
      if (!said) {
        if (found.length === input.limit) { older = true; break; }
        found.push(said = { id: `${entry.seq}`, role, createdAt: entry.recordedAt, parts: [] });
        if (key) keyed.set(key, said);
      }
      said.parts.push(text);
      leading = key || role === "user" ? undefined : { turnId: entry.turnId, said };
    }
    return { messages: found.reverse().map(({ parts, ...message }) => ({ ...message, kind: "text", text: parts.reverse().join("") })), older };
  }
}

const ANSWER_READ_BYTES = 8 * 1024 * 1024;

function entryOf(row: Row): HostTranscriptEntry {
  const base = { seq: row.seq, turnId: row.turn_id, recordedAt: row.recorded_at };
  switch (row.kind) {
    case "user":
    case "text":
      return { ...base, kind: row.kind, text: row.body };
    case "done":
      return { ...base, kind: "done", stopReason: row.body };
    case "refused":
      return { ...base, kind: "refused", capability: "edit", reason: "capability-not-granted" };
    case "update": {
      // Stored only after it was validated; one that no longer parses reads as a lost entry, never as text.
      let parsed: ReturnType<typeof RemoteAgentUpdateSchema.safeParse> | undefined;
      try {
        parsed = RemoteAgentUpdateSchema.safeParse(JSON.parse(row.body));
      } catch {
        parsed = undefined;
      }
      return parsed?.success ? { ...base, kind: "update", update: parsed.data } : { ...base, kind: "gap", missing: 1 };
    }
    default:
      return { ...base, kind: "gap", missing: Number(row.body) || 1 };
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

  /** `uncertain`: the write started and failed, so the file may have changed; it is never retried. */
  settle(operationId: string, state: "written" | "refused" | "uncertain"): void {
    withImmediate(this.db, () => {
      this.db.prepare("UPDATE host_fixture_edits SET state = ?, settled_at = ? WHERE operation_id = ? AND state = 'claimed'")
        .run(state, this.now(), operationId);
    });
  }

  get(operationId: string): { turnId: string; workspaceId: string; path: string; state: HostFixtureEditState } | undefined {
    const row = this.db.prepare("SELECT turn_id, workspace_id, path, state FROM host_fixture_edits WHERE operation_id = ?")
      .get(operationId) as { turn_id: string; workspace_id: string; path: string; state: HostFixtureEditState } | undefined;
    return row ? { turnId: row.turn_id, workspaceId: row.workspace_id, path: row.path, state: row.state } : undefined;
  }
}

export type HostFixtureEditState = "claimed" | "written" | "refused" | "uncertain";
