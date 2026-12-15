import { z } from "zod";
import {
  codeReviewActorSchema, codeReviewAnchorSchema, codeReviewCreateInputSchema,
  codeReviewListInputSchema, codeReviewReplyInputSchema, codeReviewSetResolvedInputSchema, codeReviewDeleteCommentInputSchema,
  codeReviewEditCommentInputSchema, CODE_REVIEW_PAGE_BYTE_LIMIT, CODE_REVIEW_FILE_REVISION,
  type CodeReviewAnchor, type CodeReviewEditCommentInput,
  type CodeReviewActor, type CodeReviewComment, type CodeReviewThread,
  type CodeReviewListInput, type CodeReviewListResult, type CodeReviewCreateInput,
  type CodeReviewReplyInput, type CodeReviewSetResolvedInput, type CodeReviewDeleteCommentInput, type CodeReviewDeleteCommentResult,
} from "./code-review-contract";
import { CodeReviewError, parseCodeReviewInput } from "./code-review-errors";
import { CODE_REVIEW_DELETION_SCHEMA, CODE_REVIEW_EDIT_SCHEMA } from "./code-review-schema";

export interface CodeReviewDatabase {
  prepare(sql: string): {
    get(...values: Array<string | number | null>): unknown;
    all(...values: Array<string | number | null>): unknown[];
    run(...values: Array<string | number | null>): { changes: number | bigint };
  };
  transaction<T>(operation: () => T): (() => T) & { immediate(): T };
}
export interface CodeReviewStoreRuntime {
  hash(value: string): string;
  uuid(): string;
  encode(value: string): string;
  decode(value: string): string;
  reviewMetadataDeferred?: boolean;
  beforeWrite?(db: CodeReviewDatabase, operation: "create" | "reply" | "setResolved", input: CodeReviewCreateInput | CodeReviewReplyInput | CodeReviewSetResolvedInput): void;
}

interface ThreadRow {
  id: string; workspace_id: string; anchor_json: string;
  resolved: number; resolved_by: string | null; resolved_at: number | null;
  version: number; created_at: number; updated_at: number;
}
interface CommentRow {
  id: string; thread_id: string; seq: number; author_json: string; body: string; created_at: number;
  edited_body?: string | null; edited_at?: number | null;
}
const COMMENT_ROW_LIMIT = 64;
const THREAD_BYTE_LIMIT = 256 * 1_024;
const cursorSchema = z.object({
  version: z.literal(1), scope: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.number().int().safe().nonnegative(), threadId: z.string().min(1).max(512),
  after: z.number().int().safe().nonnegative(),
}).strict();
type ReviewCursor = z.infer<typeof cursorSchema>;
/** Whole-file discussions are stored in the anchor shape older stores read. */
function storedAnchor(anchor: CodeReviewAnchor): CodeReviewAnchor {
  if (anchor.scope !== "file") return anchor;
  return { path: anchor.path, side: anchor.side, startLine: 1, endLine: 1, revision: CODE_REVIEW_FILE_REVISION };
}
function readAnchor(json: string): CodeReviewAnchor {
  const anchor = parseCodeReviewInput(codeReviewAnchorSchema, JSON.parse(json));
  return anchor.revision === CODE_REVIEW_FILE_REVISION ? { ...anchor, scope: "file" } : anchor;
}
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const scopeFor = (input: CodeReviewListInput, runtime: CodeReviewStoreRuntime) => runtime.hash(JSON.stringify([
  input.workspaceId, input.path ?? null, input.includeResolved !== false, input.threadId ?? null,
]));
const cursorFor = (input: CodeReviewListInput, row: ThreadRow, after: number, runtime: CodeReviewStoreRuntime) => runtime.encode(JSON.stringify({
  version: 1, scope: scopeFor(input, runtime), createdAt: row.created_at, threadId: row.id, after,
} satisfies ReviewCursor));
function readCursor(input: CodeReviewListInput, runtime: CodeReviewStoreRuntime): ReviewCursor | undefined {
  if (!input.cursor) return undefined;
  try {
    const cursor = cursorSchema.parse(JSON.parse(runtime.decode(input.cursor)));
    if (cursor.scope !== scopeFor(input, runtime)) throw new Error();
    return cursor;
  } catch { throw new CodeReviewError("CODE_REVIEW_INVALID", "Invalid code review continuation. Restart the same workspace read."); }
}

/** The engine's SQLite writer owns review state. Replies are individual rows;
 * no client ever replaces a thread's comment collection. Transactions contain
 * no async work and advance the version with the append/state decision. */
export class CodeReviewStoreCore {
  constructor(private readonly database: () => CodeReviewDatabase, private readonly runtime: CodeReviewStoreRuntime) {}

  private row(db: CodeReviewDatabase, workspaceId: string, threadId: string): ThreadRow {
    const row = db.prepare("SELECT * FROM code_review_threads WHERE workspace_id = ? AND id = ?")
      .get(workspaceId, threadId) as ThreadRow | undefined;
    if (!row) throw new CodeReviewError("CODE_REVIEW_NOT_FOUND", "Review thread was not found in this workspace.");
    return row;
  }

  private count(db: CodeReviewDatabase, threadId: string, through = Number.MAX_SAFE_INTEGER): number {
    return (db.prepare("SELECT COUNT(*) AS count FROM code_review_comments WHERE thread_id = ? AND seq <= ?")
      .get(threadId, through) as { count: number }).count;
  }

  private hasReviewMetadata(db: CodeReviewDatabase): boolean {
    return !this.runtime.reviewMetadataDeferred || !!db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'code_review_deletion_state'",
    ).get();
  }

  private createReviewMetadata(db: CodeReviewDatabase): void {
    if (!this.hasReviewMetadata(db)) db.prepare(CODE_REVIEW_DELETION_SCHEMA).run();
  }

  // The edits table appears with the first edit, so neither store needs a
  // migration and an older runtime simply ignores it.
  private readonly editTables = new WeakSet<CodeReviewDatabase>();
  private hasEditMetadata(db: CodeReviewDatabase): boolean {
    if (this.editTables.has(db)) return true;
    const exists = !!db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'code_review_comment_edits'",
    ).get();
    if (exists) this.editTables.add(db);
    return exists;
  }

  /** Comment rows with their latest edit, once edits can exist. */
  private commentRows(db: CodeReviewDatabase): string {
    return this.hasEditMetadata(db)
      ? `SELECT code_review_comments.*, code_review_comment_edits.body AS edited_body, code_review_comment_edits.edited_at
        FROM code_review_comments LEFT JOIN code_review_comment_edits ON code_review_comment_edits.comment_id = code_review_comments.id`
      : "SELECT * FROM code_review_comments";
  }

  private initializeSequence(db: CodeReviewDatabase, threadId: string, deletionVersion: number, increment: number): number {
    // Seed from the stored cursor on first use or after an older runtime wrote replies.
    return (db.prepare(`INSERT INTO code_review_deletion_state (thread_id, version, last_sequence)
      SELECT ?, ?, MAX(seq) + ? FROM code_review_comments WHERE thread_id = ?
      ON CONFLICT(thread_id) DO UPDATE SET last_sequence = excluded.last_sequence RETURNING last_sequence`)
      .get(threadId, deletionVersion, increment, threadId) as { last_sequence: number }).last_sequence;
  }

  private comment(row: CommentRow, position: number): CodeReviewComment {
    return {
      id: row.id, author: parseCodeReviewInput(codeReviewActorSchema, JSON.parse(row.author_json)),
      body: row.edited_body ?? row.body, createdAt: row.created_at, sequence: row.seq,
      ...(row.edited_at != null ? { editedAt: row.edited_at } : {}),
      ...(position !== row.seq ? { position } : {}),
    };
  }

  private snapshot(row: ThreadRow, comments: CodeReviewComment[], commentCount: number, after: number, deletionVersion?: number): CodeReviewThread {
    const tail = comments.at(-1);
    const last = tail?.position ?? tail?.sequence ?? 0;
    return {
      id: row.id, workspaceId: row.workspace_id,
      anchor: readAnchor(row.anchor_json),
      comments, commentCount, commentsComplete: comments.length === commentCount,
      resolved: row.resolved === 1, version: row.version,
      ...(deletionVersion !== undefined ? { deletionVersion } : {}),
      createdAt: row.created_at, updatedAt: row.updated_at,
      ...(row.resolved_by !== null ? { resolvedBy: parseCodeReviewInput(codeReviewActorSchema, JSON.parse(row.resolved_by)) } : {}),
      ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
      ...(last < commentCount ? { commentsCursor: cursorFor({ workspaceId: row.workspace_id, threadId: row.id }, row, after, this.runtime), commentsCursorAfter: last } : {}),
    };
  }

  private chunk(db: CodeReviewDatabase, row: ThreadRow, after: number, byteLimit: number): { thread: CodeReviewThread; after: number } | undefined {
    const commentCount = this.count(db, row.id);
    const deletionVersion = this.hasReviewMetadata(db)
      ? (db.prepare("SELECT version FROM code_review_deletion_state WHERE thread_id = ? AND version > 0")
          .get(row.id) as { version: number } | undefined)?.version
      : undefined;
    // A cursor retains the immutable database key. Display order is the
    // contiguous rank of the comments still present.
    const prefixCount = after === 0 ? 0 : this.count(db, row.id, after);
    const rows = db.prepare(`${this.commentRows(db)} WHERE thread_id = ? AND seq > ? ORDER BY seq LIMIT ?`)
      .all(row.id, after, COMMENT_ROW_LIMIT) as CommentRow[];
    let result: { thread: CodeReviewThread; after: number } | undefined;
    for (const entry of rows) {
      const comments = result?.thread.comments ?? [];
      const candidate = this.snapshot(row, [...comments, this.comment(entry, prefixCount + comments.length + 1)], commentCount, entry.seq, deletionVersion);
      if (bytes(candidate) > byteLimit) break;
      result = { thread: candidate, after: entry.seq };
    }
    return result;
  }

  private thread(db: CodeReviewDatabase, workspaceId: string, threadId: string): CodeReviewThread {
    const row = this.row(db, workspaceId, threadId);
    const result = this.chunk(db, row, 0, THREAD_BYTE_LIMIT)?.thread;
    if (!result) throw new CodeReviewError("CODE_REVIEW_NOT_FOUND", "Review thread was not found in this workspace.");
    if (!result.commentsComplete) {
      // Keep the root and newest reply, but resume history after the contiguous prefix, not the newest reply.
      const latest = db.prepare(`${this.commentRows(db)} WHERE thread_id = ? ORDER BY seq DESC LIMIT 1`).get(threadId) as CommentRow;
      result.comments.push(this.comment(latest, result.commentCount!));
      if (result.comments.length === result.commentCount) { result.commentsComplete = true; delete result.commentsCursor; delete result.commentsCursorAfter; }
    }
    return result;
  }

  get(workspaceId: string, threadId: string): CodeReviewThread {
    const input = parseCodeReviewInput(codeReviewReplyInputSchema.omit({ body: true, requestId: true }), { workspaceId, threadId });
    const db = this.database();
    return db.transaction(() => this.thread(db, input.workspaceId, input.threadId))();
  }

  getPath(workspaceId: string, threadId: string): string {
    const row = this.row(this.database(), workspaceId, threadId);
    return readAnchor(row.anchor_json).path;
  }

  list(raw: CodeReviewListInput): CodeReviewListResult {
    const input = parseCodeReviewInput(codeReviewListInputSchema, raw);
    const cursor = readCursor(input, this.runtime);
    const db = this.database();
    return db.transaction(() => {
      const limit = input.limit ?? 50;
      const filter = `workspace_id = ? AND (? IS NULL OR file_path = ?) AND (? = 1 OR resolved = 0) AND (? IS NULL OR id = ?)
        AND EXISTS (SELECT 1 FROM code_review_comments WHERE thread_id = code_review_threads.id)`;
      const rows = db.prepare(`SELECT * FROM code_review_threads WHERE ${filter}
        AND (created_at > ? OR (created_at = ? AND id >= ?)) ORDER BY created_at, id LIMIT ?`)
        .all(input.workspaceId, input.path ?? null, input.path ?? null, input.includeResolved === false ? 0 : 1,
          input.threadId ?? null, input.threadId ?? null, cursor?.createdAt ?? 0, cursor?.createdAt ?? 0,
          cursor?.threadId ?? "", limit + 2) as ThreadRow[];
      const threads: CodeReviewThread[] = [];
      let remaining = CODE_REVIEW_PAGE_BYTE_LIMIT - bytes({ workspaceId: input.workspaceId, threads: [], partial: true }) - 4_096;
      let last: { row: ThreadRow; seq: number } | undefined;
      let nextCursor: string | undefined;
      for (const row of rows) {
        const after = cursor?.threadId === row.id ? cursor.after : 0;
        if (after && !db.prepare("SELECT 1 FROM code_review_comments WHERE thread_id = ? AND seq > ? LIMIT 1").get(row.id, after)) continue;
        if (threads.length === limit) { nextCursor = last && cursorFor(input, last.row, last.seq, this.runtime); break; }
        const chunk = this.chunk(db, row, after, Math.min(remaining, THREAD_BYTE_LIMIT));
        if (!chunk) {
          if (!last) throw new CodeReviewError("CODE_REVIEW_INVALID", "Review history could not be read.");
          nextCursor = cursorFor(input, last.row, last.seq, this.runtime); break;
        }
        threads.push(chunk.thread);
        remaining -= bytes(chunk.thread) + 1;
        last = { row, seq: chunk.after };
        if (chunk.thread.commentsCursor) { nextCursor = cursorFor(input, row, last.seq, this.runtime); break; }
      }
      return { workspaceId: input.workspaceId, threads, partial: !!nextCursor, ...(nextCursor ? { nextCursor } : {}) };
    })();
  }

  private mutate(
    operation: "create" | "reply" | "setResolved",
    input: CodeReviewCreateInput | CodeReviewReplyInput | CodeReviewSetResolvedInput,
    actor: CodeReviewActor,
    write: (db: CodeReviewDatabase, actor: CodeReviewActor) => CodeReviewThread,
  ): CodeReviewThread {
    const author = parseCodeReviewInput(codeReviewActorSchema, actor);
    const db = this.database();
    const actorKey = JSON.stringify([author.kind, author.id]);
    const { requestId, ...payload } = input;
    // The receipt key already scopes workspace and actor. Keep the fingerprint
    // portable when cloud restore maps the canonical owner to a new route key.
    const { workspaceId: _workspaceId, ...scopedPayload } = payload;
    const signature = this.runtime.hash(JSON.stringify([operation, scopedPayload]));
    const legacySignature = this.runtime.hash(JSON.stringify([operation, payload]));
    return db.transaction(() => {
      if (requestId) {
        const prior = db.prepare("SELECT signature, thread_id FROM code_review_requests WHERE workspace_id = ? AND actor_key = ? AND request_id = ?")
          .get(input.workspaceId, actorKey, requestId) as { signature: string; thread_id: string } | undefined;
        if (prior) {
          if (prior.signature !== signature && prior.signature !== legacySignature) throw new CodeReviewError("CODE_REVIEW_RETRY_CONFLICT", "This review request ID was already used for different input.");
          // Return the latest snapshot without replaying the original write.
          return this.thread(db, input.workspaceId, prior.thread_id);
        }
      }
      this.runtime.beforeWrite?.(db, operation, input);
      const result = write(db, author);
      if (requestId) db.prepare("INSERT INTO code_review_requests (workspace_id, actor_key, request_id, signature, thread_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(input.workspaceId, actorKey, requestId, signature, result.id, Date.now());
      return result;
    }).immediate();
  }

  create(raw: CodeReviewCreateInput, actor: CodeReviewActor): CodeReviewThread {
    const input = parseCodeReviewInput(codeReviewCreateInputSchema, raw);
    return this.mutate("create", input, actor, (db, author) => {
      this.createReviewMetadata(db);
      const id = this.runtime.uuid();
      const now = Date.now();
      db.prepare("INSERT INTO code_review_threads (id, workspace_id, file_path, anchor_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, input.workspaceId, input.anchor.path, JSON.stringify(storedAnchor(input.anchor)), now, now);
      db.prepare("INSERT INTO code_review_comments (id, thread_id, seq, author_json, body, created_at) VALUES (?, ?, 1, ?, ?, ?)")
        .run(this.runtime.uuid(), id, JSON.stringify(author), input.body, now);
      return this.thread(db, input.workspaceId, id);
    });
  }

  reply(raw: CodeReviewReplyInput, actor: CodeReviewActor): CodeReviewThread {
    const input = parseCodeReviewInput(codeReviewReplyInputSchema, raw);
    return this.mutate("reply", input, actor, (db, author) => {
      const current = this.thread(db, input.workspaceId, input.threadId);
      const now = Math.max(Date.now(), current.updatedAt);
      db.prepare("UPDATE code_review_threads SET version = version + 1, updated_at = ? WHERE workspace_id = ? AND id = ?")
        .run(now, input.workspaceId, input.threadId);
      this.createReviewMetadata(db);
      const allocated = db.prepare(`UPDATE code_review_deletion_state SET last_sequence = last_sequence + 1
        WHERE thread_id = ? AND NOT EXISTS (
          SELECT 1 FROM code_review_comments WHERE thread_id = code_review_deletion_state.thread_id AND seq = last_sequence + 1
        ) RETURNING last_sequence`).get(input.threadId) as { last_sequence: number } | undefined;
      const sequence = allocated?.last_sequence ?? this.initializeSequence(db, input.threadId, 0, 1);
      db.prepare("INSERT INTO code_review_comments (id, thread_id, seq, author_json, body, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(this.runtime.uuid(), input.threadId, sequence, JSON.stringify(author), input.body, now);
      return this.thread(db, input.workspaceId, input.threadId);
    });
  }

  setResolved(raw: CodeReviewSetResolvedInput, actor: CodeReviewActor): CodeReviewThread {
    const input = parseCodeReviewInput(codeReviewSetResolvedInputSchema, raw);
    return this.mutate("setResolved", input, actor, (db, author) => {
      const current = this.thread(db, input.workspaceId, input.threadId);
      if (current.version !== input.expectedVersion) throw new CodeReviewError("CODE_REVIEW_STALE", "This review thread changed. Refresh before resolving or reopening it.");
      if (current.resolved === input.resolved) return current;
      const now = Math.max(Date.now(), current.updatedAt);
      const changed = db.prepare("UPDATE code_review_threads SET resolved = ?, resolved_by = ?, resolved_at = ?, version = version + 1, updated_at = ? WHERE workspace_id = ? AND id = ? AND version = ?")
        .run(input.resolved ? 1 : 0, input.resolved ? JSON.stringify(author) : null, input.resolved ? now : null, now, input.workspaceId, input.threadId, input.expectedVersion);
      if (Number(changed.changes) !== 1) throw new CodeReviewError("CODE_REVIEW_STALE", "This review thread changed. Refresh before resolving or reopening it.");
      return this.thread(db, input.workspaceId, input.threadId);
    });
  }

  /** A person changes only their own comment's text; the original row stays
   * immutable and its newest text is kept beside it. */
  editComment(raw: CodeReviewEditCommentInput, actor: CodeReviewActor, localActor?: CodeReviewActor): CodeReviewThread {
    const input = parseCodeReviewInput(codeReviewEditCommentInputSchema, raw);
    const db = this.database();
    return db.transaction(() => {
      const row = this.row(db, input.workspaceId, input.threadId);
      const comment = db.prepare(`${this.commentRows(db)} WHERE thread_id = ? AND id = ?`)
        .get(input.threadId, input.commentId) as CommentRow | undefined;
      if (!comment) throw new CodeReviewError("CODE_REVIEW_NOT_FOUND", "This comment was deleted.");
      const author = parseCodeReviewInput(codeReviewActorSchema, JSON.parse(comment.author_json));
      if (actor.kind !== "human" || author.kind !== "human" || (author.id !== actor.id && author.id !== localActor?.id))
        throw new CodeReviewError("CODE_REVIEW_AUTHORITY_REJECTED", "You can only edit your own review comments.");
      if ((comment.edited_body ?? comment.body) !== input.body) {
        if (!this.hasEditMetadata(db)) db.prepare(CODE_REVIEW_EDIT_SCHEMA).run();
        const now = Math.max(Date.now(), row.updated_at);
        db.prepare(`INSERT INTO code_review_comment_edits (comment_id, body, edited_at) VALUES (?, ?, ?)
          ON CONFLICT(comment_id) DO UPDATE SET body = excluded.body, edited_at = excluded.edited_at`)
          .run(input.commentId, input.body, now);
        db.prepare("UPDATE code_review_threads SET version = version + 1, updated_at = ? WHERE workspace_id = ? AND id = ?")
          .run(now, input.workspaceId, input.threadId);
      }
      return this.thread(db, input.workspaceId, input.threadId);
    }).immediate();
  }

  deleteComment(raw: CodeReviewDeleteCommentInput, actor: CodeReviewActor, localActor?: CodeReviewActor): CodeReviewDeleteCommentResult {
    const input = parseCodeReviewInput(codeReviewDeleteCommentInputSchema, raw);
    const db = this.database();
    return db.transaction(() => {
      const row = this.row(db, input.workspaceId, input.threadId);
      const comment = db.prepare("SELECT author_json, seq FROM code_review_comments WHERE thread_id = ? AND id = ?")
        .get(input.threadId, input.commentId) as Pick<CommentRow, "author_json" | "seq"> | undefined;
      const author = comment && parseCodeReviewInput(codeReviewActorSchema, JSON.parse(comment.author_json));
      if (actor.kind !== "human" || (author && (author.kind !== "human" || (author.id !== actor.id && author.id !== localActor?.id))))
        throw new CodeReviewError("CODE_REVIEW_AUTHORITY_REJECTED", "You can only delete your own review comments.");
      if (comment) {
        this.createReviewMetadata(db);
        const updated = db.prepare(`UPDATE code_review_deletion_state
          SET version = version + 1, last_sequence = MAX(last_sequence, ?) WHERE thread_id = ?`)
          .run(comment.seq, input.threadId);
        if (!updated.changes) this.initializeSequence(db, input.threadId, 1, 0);
        db.prepare("DELETE FROM code_review_comments WHERE thread_id = ? AND id = ?").run(input.threadId, input.commentId);
        db.prepare("UPDATE code_review_threads SET version = version + 1, updated_at = ? WHERE workspace_id = ? AND id = ?")
          .run(Math.max(Date.now(), row.updated_at), input.workspaceId, input.threadId);
      }
      const anchor = readAnchor(row.anchor_json);
      // An empty thread retains its creation receipt so a retry cannot
      // recreate the deleted comment. Listings exclude it.
      const thread = this.count(db, row.id) === 0 ? null : this.thread(db, input.workspaceId, input.threadId);
      return { ...input, path: anchor.path, thread };
    }).immediate();
  }
}
