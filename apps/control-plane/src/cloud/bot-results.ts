import { randomUUID } from "node:crypto";
import { z } from "zod";
import { HttpError } from "../authz.js";
import type { Tx } from "../db.js";
import type { CloudBot } from "./bots.js";
import { cloudV2ActorAccess, CLOUD_V2_LIVE_ACCESS } from "./workspace-access.js";

export const BotResultsSchema = z.array(z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("session"), chatId: z.uuid() }),
  z.strictObject({ kind: z.literal("git"), repository: z.string().max(201).regex(/^[\w.-]+\/[\w.-]+$/), revision: z.string().regex(/^[a-f0-9]{40}$/) }),
])).max(10);
type Reference = z.infer<typeof BotResultsSchema>[number];
export type DeliveredResult = {
  id: string; title: string; repository: string; reference: Reference; workspaceId: string;
};
const missing = () => new HttpError(404, "bot_result_unavailable", "This result is unavailable.");
export function resultSummary({ id, title, repository, reference }: DeliveredResult) {
  return { id, title, repository, kind: reference.kind };
}

// The owner must have named the session in this request. Authority stays on
// the actual workspace and chat, including when a link is opened much later.
async function session(tx: Tx, bot: CloudBot, chatId: string) {
  const { rows } = await tx.query<{ workspace: string; repository: string; title: string }>(
    `SELECT w.id AS workspace,w.repository,left(coalesce(nullif(c.row->>'title',''),w.title,w.name),120) AS title
     FROM cloud_v2_workspaces w JOIN cloud_v2_chats c ON c.workspace_id=w.id
     WHERE c.chat_id=$1 AND c.deleted_at IS NULL AND w.creator_user_id=$2 AND ${cloudV2ActorAccess("$2")}
       AND c.row->>'archived' IS DISTINCT FROM 'true' AND c.row->>'kind' IS DISTINCT FROM 'terminal'
       AND w.org_id=$3 AND w.project_id=$4 AND w.state NOT IN ('deleting','deleted')
       AND w.archived_at IS NULL AND ${CLOUD_V2_LIVE_ACCESS}
       AND EXISTS (SELECT 1 FROM cloud_v2_github_sources s WHERE s.workspace_id=w.id)
       AND NOT EXISTS (SELECT 1 FROM cloud_v2_github_sources s WHERE s.workspace_id=w.id
         AND NOT (s.repository_id::text=ANY($5::text[]))) LIMIT 2`,
  [chatId, bot.ownerUserId, bot.organizationId, bot.projectId, bot.repositories.map(r => r.repositoryId)]);
  if (rows.length !== 1) throw missing();
  return rows[0]!;
}

export async function verifyResults(tx: Tx, bot: CloudBot, workspace: string, message: string, references: Reference[]) {
  const results: DeliveredResult[] = [];
  for (const reference of references) {
    if (reference.kind === "session") {
      if (!message.match(/[0-9a-f-]{36}/gi)?.includes(reference.chatId)) throw missing();
      const target = await session(tx, bot, reference.chatId);
      results.push({ id: reference.chatId, reference, workspaceId: target.workspace,
        repository: target.repository, title: target.title || target.repository });
    } else {
      const approved = bot.repositories.find(r => r.repository === reference.repository);
      if (!approved || !(await tx.query(`SELECT 1 FROM cloud_v2_workspace_repositories r
        JOIN cloud_v2_workspaces w ON w.id=r.workspace_id
        WHERE w.id=$1 AND r.repository=$2 AND r.repository_id::text=$3
          AND coalesce(r.base_commit,CASE WHEN r.position=0 THEN w.base_commit END)=$4`,
      [workspace, approved.repository, approved.repositoryId, reference.revision])).rowCount) throw missing();
      results.push({ id: randomUUID(), reference, workspaceId: workspace, repository: approved.repository,
        title: "Commit " + reference.revision.slice(0, 8) });
    }
  }
  return results;
}

export async function resolveResult(tx: Tx, bot: CloudBot, id: string) {
  const saved = (await tx.query<{ result: DeliveredResult }>(`SELECT result FROM cloud_v2_bot_turns t,
    LATERAL jsonb_array_elements(t.results) result
    WHERE t.bot_id=$1 AND result->>'id'=$2 ORDER BY t.ordinal DESC LIMIT 1`, [bot.id, id])).rows[0]?.result;
  if (!saved || !bot.repositories.some(r => r.repository === saved.repository)) throw missing();
  const ref = saved.reference;
  if (ref.kind === "session") {
    const current = await session(tx, bot, ref.chatId);
    if (current.workspace !== saved.workspaceId || current.repository !== saved.repository) throw missing();
    return { kind: ref.kind, workspaceId: saved.workspaceId, chatId: ref.chatId };
  }
  return { kind: ref.kind, url: `https://github.com/${saved.repository}/commit/${ref.revision}` };
}
