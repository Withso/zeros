import { SESSION_RECORD_CHANNEL } from "./activity.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { HttpError } from "../../authz.js";
import type { Tx } from "../../db.js";
import { ApiPageSchema } from "./contract.js";

const name = z.string().trim().min(1).max(120).regex(/^[^\0]+$/);
const option = z.string().min(1).max(256).regex(/^[A-Za-z0-9_:-][A-Za-z0-9_.:-]*$/);
const requestId = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/);
const create = z.strictObject({
  question: z.string().trim().min(1).max(2000).regex(/^[^\0]+$/),
  options: z.array(z.strictObject({ id: option, label: name })).min(2).max(12),
}).refine(value => new Set(value.options.map(choice => choice.id)).size === value.options.length);
const share = z.strictObject({
  name: name.refine(value => !/[\\/\p{Cc}]/u.test(value) && value !== "." && value !== ".."),
  mimeType: z.enum(["text/plain", "text/markdown", "application/json", "image/png", "image/jpeg"]),
  content: z.string().min(1).max(524288).refine(value => !value.includes("\0")),
});
export const RecordWriteSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("artifact.share"), input: share, requestId }),
  z.strictObject({ operation: z.literal("decision.create"), input: create, requestId }),
  z.strictObject({ operation: z.literal("decision.resolve"), input: z.strictObject({ id: z.uuid(), revision: z.literal(1), optionId: option }), requestId }),
]);
export const RecordPageSchema = ApiPageSchema.extend({ type: z.enum(["decision", "artifact"]) }).strict();
export const RecordEventsSchema = z.strictObject({ after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0) });
export type RecordQuery = { type: "events"; after: number } | { type: "get"; id: string } | z.infer<typeof RecordPageSchema>
  | { type: "write"; request: z.infer<typeof RecordWriteSchema> };

function artifactSize(content: string, mimeType: string) {
  if (!mimeType.startsWith("image/")) {
    if (mimeType === "application/json") {
      try { JSON.parse(content); } catch { throw new HttpError(400, "invalid_request", "Invalid JSON artifact"); }
    }
    return Buffer.byteLength(content);
  }
  const bytes = Buffer.from(content, "base64");
  const prefix = mimeType === "image/png" ? "89504e470d0a1a0a" : "ffd8ff";
  if (bytes.toString("base64") !== content || !bytes.subarray(0, 8).toString("hex").startsWith(prefix))
    throw new HttpError(400, "invalid_request", "Image does not match its type");
  return bytes.length;
}

export async function sessionRecords(tx: Tx, workspace: string, chat: string, actor: string, query: RecordQuery) {
  if (query.type === "events") {
    return (await tx.query(`SELECT sequence,id,kind FROM cloud_v2_session_records
      WHERE workspace_id=$1 AND chat_id=$2 AND sequence>$3 ORDER BY sequence LIMIT 20`, [workspace, chat, query.after])).rows;
  }
  if (query.type === "get") {
    const row = (await tx.query(`SELECT document,content FROM cloud_v2_session_records
      WHERE workspace_id=$1 AND chat_id=$2 AND id=$3 AND kind='artifact.shared'`, [workspace, chat, query.id])).rows[0];
    if (!row) throw new HttpError(404, "not_found", "Artifact not found");
    return { ...row.document, content: row.content };
  }
  if (query.type !== "write") {
    const rows = (await tx.query(`SELECT coalesce(answer.document,r.document) AS document FROM cloud_v2_session_records r
      LEFT JOIN cloud_v2_session_records answer ON answer.workspace_id=r.workspace_id AND answer.chat_id=r.chat_id
        AND answer.id=r.id AND answer.kind='decision.resolved'
      WHERE r.workspace_id=$1 AND r.chat_id=$2 AND r.kind=$3 ORDER BY r.sequence LIMIT $4 OFFSET $5`,
    [workspace, chat, query.type === "artifact" ? "artifact.shared" : "decision.created", query.limit + 1, query.offset])).rows;
    return { items: rows.slice(0, query.limit).map(row => row.document), hasMore: rows.length > query.limit };
  }

  const request = query.request;
  const hash = createHash("sha256").update(JSON.stringify(request)).digest("hex");
  const previous = (await tx.query(`SELECT request_hash,document FROM cloud_v2_session_records
    WHERE workspace_id=$1 AND chat_id=$2 AND actor_user_id=$3 AND request_id=$4`, [workspace, chat, actor, request.requestId])).rows[0];
  if (previous) {
    if (hash !== previous.request_hash) throw new HttpError(409, "request_conflict", "Different content for this request ID");
    return previous.document;
  }
  const stats = (await tx.query<{ next: number; bytes: number }>(`SELECT coalesce(max(sequence),0)+1 AS next,
    coalesce(sum(octet_length(content)),0)::int AS bytes FROM cloud_v2_session_records WHERE workspace_id=$1 AND chat_id=$2`, [workspace, chat])).rows[0]!;
  const insert = async (kind: string, document: { id: string }, content?: string) => {
    await tx.query(`INSERT INTO cloud_v2_session_records(workspace_id,chat_id,sequence,id,kind,actor_user_id,request_id,request_hash,document,content)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [workspace, chat, stats.next, document.id, kind, actor, request.requestId, hash, document, content ?? null]);
    await tx.query("SELECT pg_notify($1, $2)", [SESSION_RECORD_CHANNEL, JSON.stringify({ workspaceId: workspace, chatId: chat })]);
    return document;
  };
  if (request.operation === "decision.resolve") {
    const { id, optionId, revision } = request.input;
    const current = (await tx.query(`SELECT document FROM cloud_v2_session_records
      WHERE workspace_id=$1 AND chat_id=$2 AND id=$3 AND kind LIKE 'decision.%' ORDER BY sequence DESC LIMIT 1`, [workspace, chat, id])).rows[0]?.document;
    if (!current) throw new HttpError(404, "not_found", "Decision not found");
    if (current.revision !== revision) throw new HttpError(409, "already_settled", "Read the current decision");
    if (!current.options.some((o: { id: string }) => o.id === optionId)) throw new HttpError(400, "invalid_request", "Unknown option");
    return insert("decision.resolved", { ...current, answer: optionId, answeredBy: "agent", revision: 2 });
  }
  if (stats.next > 200) throw new HttpError(409, "record_limit", "Session record limit reached");
  if (request.operation === "decision.create") {
    const document = { id: randomUUID(), ...request.input, revision: 1, answer: null, answeredBy: null };
    return insert("decision.created", document);
  }
  const { name, mimeType, content } = request.input;
  if (stats.bytes + Buffer.byteLength(content) > 8 * 1024 * 1024) throw new HttpError(409, "record_limit", "Session artifact limit reached");
  const document = { id: randomUUID(), name, mimeType, bytes: artifactSize(content, mimeType) };
  return insert("artifact.shared", document, content);
}
