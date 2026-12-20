import { randomUUID } from "node:crypto";
import { WorkspaceToolError, type WorkspaceChange, type WorkspaceRecordAction } from "@zeros/protocol/workspace-tools";
import { openZerosDb } from "./index";
import { localPayloadHash } from "./local-orchestration";

export function recordChanges(chat: string, after: number): WorkspaceChange[] {
  return openZerosDb().prepare("SELECT id, kind, sequence FROM session_records WHERE chat_id=? AND sequence>? ORDER BY sequence LIMIT 20")
    .all(chat, after) as WorkspaceChange[];
}

function artifactSize(content: string, mimeType: string) {
  if (!mimeType.startsWith("image/")) {
    if (mimeType === "application/json") {
      try { JSON.parse(content); } catch { throw new WorkspaceToolError("USAGE", "Invalid JSON artifact."); }
    }
    return Buffer.byteLength(content);
  }
  const bytes = Buffer.from(content, "base64");
  const prefix = mimeType === "image/png" ? "89504e470d0a1a0a" : "ffd8ff";
  if (bytes.toString("base64") !== content || !bytes.subarray(0, 8).toString("hex").startsWith(prefix))
    throw new WorkspaceToolError("USAGE", "Image data does not match the declared type.");
  return bytes.length;
}

export function sessionRecord(actor: string, action: WorkspaceRecordAction): unknown {
  const db = openZerosDb();
  const chat = action.input.sessionId;
  if (action.operation === "artifact.get") {
    const row = db.prepare("SELECT document, content FROM session_records WHERE chat_id=? AND id=? AND kind='artifact.shared'")
      .get(chat, action.input.id) as { document: string; content: string } | undefined;
    if (!row) throw new WorkspaceToolError("NOT_FOUND", "Artifact not found.");
    return { ...JSON.parse(row.document), content: row.content };
  }
  if (action.operation === "artifact.list" || action.operation === "decision.list") {
    const { offset = 0, limit = 20 } = action.input;
    const rows = db.prepare(`SELECT coalesce(answer.document, r.document) AS document FROM session_records r
      LEFT JOIN session_records answer ON answer.chat_id=r.chat_id AND answer.id=r.id AND answer.kind='decision.resolved'
      WHERE r.chat_id=? AND r.kind=? ORDER BY r.sequence LIMIT ? OFFSET ?`)
      .all(chat, action.operation === "artifact.list" ? "artifact.shared" : "decision.created", limit + 1, offset) as { document: string }[];
    return { items: rows.slice(0, limit).map(row => JSON.parse(row.document)), hasMore: rows.length > limit };
  }

  const hash = localPayloadHash(action.operation, action.input);
  return db.transaction(() => {
    const previous = db.prepare("SELECT request_hash, document FROM session_records WHERE chat_id=? AND actor_chat_id=? AND request_id=?")
      .get(chat, actor, action.requestId) as { request_hash: string; document: string } | undefined;
    if (previous) {
      if (hash !== previous.request_hash) throw new WorkspaceToolError("REQUEST_CONFLICT", "Request ID reused for different content.");
      return JSON.parse(previous.document);
    }
    const stats = db.prepare(`SELECT coalesce(max(sequence), 0) + 1 AS next, count(*) AS count,
      coalesce(sum(length(CAST(content AS BLOB))), 0) AS bytes FROM session_records WHERE chat_id=?`)
      .get(chat) as { next: number; count: number; bytes: number };
    const insert = (kind: WorkspaceChange["kind"], data: { id: string }, content?: string) => {
      db.prepare(`INSERT INTO session_records(chat_id, sequence, id, kind, request_id, actor_chat_id, request_hash, document, content, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(chat, stats.next, data.id, kind, action.requestId, actor, hash, JSON.stringify(data), content ?? null, Date.now());
      return data;
    };
    if (action.operation === "decision.resolve") {
      const { id, optionId } = action.input;
      const row = db.prepare("SELECT document FROM session_records WHERE chat_id=? AND id=? AND kind LIKE 'decision.%' ORDER BY sequence DESC LIMIT 1")
        .get(chat, id) as { document: string } | undefined;
      if (!row) throw new WorkspaceToolError("NOT_FOUND", "Decision not found.");
      const current = JSON.parse(row.document);
      if (current.revision !== action.input.revision) throw new WorkspaceToolError("ALREADY_SETTLED", "Read the current decision.");
      if (!current.options.some((option: { id: string }) => option.id === optionId)) throw new WorkspaceToolError("USAGE", "Unknown option.");
      return insert("decision.resolved", { ...current, answer: optionId, answeredBy: "agent", revision: 2 });
    }
    if (stats.count >= 200) throw new WorkspaceToolError("UNAVAILABLE", "Session record limit reached.");
    if (action.operation === "decision.create") {
      const { question, options } = action.input;
      const record = { id: randomUUID(), question, options, revision: 1, answer: null, answeredBy: null };
      return insert("decision.created", record);
    }
    const { name, mimeType, content } = action.input;
    if (stats.bytes + Buffer.byteLength(content) > 8 * 1024 * 1024) throw new WorkspaceToolError("UNAVAILABLE", "Session artifact limit reached.");
    const record = { id: randomUUID(), name, mimeType, bytes: artifactSize(content, mimeType) };
    return insert("artifact.shared", record, content);
  })();
}
