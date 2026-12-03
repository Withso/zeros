import type pg from "pg";
import type { AuthedUser } from "../auth.js";
import { withSystemTx, type Tx } from "../db.js";
import { memberOnHoldSql } from "../organization-seats.js";
import { SECURITY_STREAM_AUTHORITY, securityStreamParameters } from "../security-events.js";
import type { AccountStreamChatRevision } from "./account-stream-contract.js";
import type { AccountStreamAuthority, AccountStreamGrant, AccountStreamRead } from "./account-stream.js";
import { HttpError } from "../authz.js";
import type { CloudTeamAuthority } from "./team-sharing/authority.js";
import { CLOUD_V2_CREATOR_ACCESS_SQL, CLOUD_V2_LIVE_ACCESS } from "./workspace-access.js";

/** The socket's own session, as the account events stream checks it, and the stored client kind the resolver bound. */
const SESSION_SQL = `SELECT ${SECURITY_STREAM_AUTHORITY} AND ($5::text IS NULL OR EXISTS (SELECT 1 FROM auth_sessions bound
  WHERE bound.provider='workos' AND bound.provider_session_id=$5 AND bound.client_kind::text IN ($7,'unknown'))) AS live`;

/** The creator history route (store.ts `ownedRow`). */
const CREATOR_HISTORY = `w.creator_user_id=$2 AND w.state<>'deleted' AND ${CLOUD_V2_CREATOR_ACCESS_SQL.text}`;
/** The creator prompt receipt route (prompt-outbox.ts `owned`); it stops at `deleting`. */
const RECEIPTS = `(w.creator_user_id=$2 OR w.execution_mode='active' AND EXISTS (
    SELECT 1 FROM organization_members m JOIN users u ON u.id=m.user_id WHERE m.org_id=w.org_id AND m.user_id=$2
      AND u.auth_status='active' AND u.deleted_at IS NULL AND NOT ${memberOnHoldSql("m.org_id", "m.user_id")}))
  AND w.state NOT IN ('deleting','deleted') AND (w.private_owner_user_id IS NULL OR w.private_owner_user_id=$2) AND ${CLOUD_V2_LIVE_ACCESS}`;

/** One transaction per read: the socket's session, then each workspace by the route that would answer it. */
export class AccountStreamStore implements AccountStreamAuthority {
  /** `receipts` follows the prompt outbox flag: without it no receipt route answers, so no receipt standing is granted. */
  constructor(private readonly pool: pg.Pool, private readonly team: Pick<CloudTeamAuthority, "snapshots">,
    private readonly options: { receipts: boolean }) {}

  read(user: AuthedUser, workspaceIds: readonly string[], baseline?: { chats: number }): Promise<AccountStreamRead> {
    return withSystemTx(this.pool, async tx => {
      const live = (await tx.query<{ live: boolean }>(SESSION_SQL, [...securityStreamParameters(user), user.authentication.clientKind])).rows[0]?.live === true;
      const workspaces = new Map<string, AccountStreamGrant>();
      if (!live) return { session: false, workspaces };
      if (workspaceIds.length) {
        const rows = (await tx.query<{ id: string; org_id: string; personal: boolean; creator: boolean; receipts: boolean }>(
          `SELECT w.id::text,w.org_id::text,o.is_personal AS personal,(${CREATOR_HISTORY}) AS creator,(${RECEIPTS}) AS receipts
           FROM cloud_v2_workspaces w JOIN organizations o ON o.id=w.org_id WHERE w.id=ANY($1::uuid[])`, [workspaceIds, user.id])).rows;
        // A Personal organization's workspace is answered by the creator route only; the team read refuses a batch that holds one.
        const shared = await this.shared(tx, rows.filter(row => !row.personal).map(row => row.id), user);
        for (const row of rows) {
          const history = row.creator || shared.has(row.id), receipts = this.options.receipts && row.receipts;
          if (history || receipts) workspaces.set(row.id, { organizationId: row.org_id, history, receipts });
        }
      }
      if (!baseline) return { session: true, workspaces };
      return { session: true, workspaces, chats: await chats(tx, workspaces, baseline.chats) };
    }, { consistentRead: true });
  }

  /** The team history route, which also answers its creator; one workspace it cannot describe does not refuse the others. */
  private async shared(tx: Tx, ids: string[], user: AuthedUser): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const views = async (batch: string[]) => [...(await this.team.snapshots(tx, batch, user)).keys()];
    // Refusals (TeamSharingAbsent included) come after the query; a database error still ends the transaction.
    const refused = (error: unknown) => error instanceof HttpError;
    try { return new Set(await views(ids)); } catch (error) {
      if (!refused(error)) throw error;
      const admitted = new Set<string>();
      for (const id of ids) {
        try { for (const value of await views([id])) admitted.add(value); } catch (single) { if (!refused(single)) throw single; }
      }
      return admitted;
    }
  }
}

/** Each admitted workspace's chats in id order, until `limit`; the workspace it reaches, and every later one, get null. */
async function chats(tx: Tx, workspaces: Map<string, AccountStreamGrant>, limit: number) {
  const ids = [...workspaces.keys()].sort();
  const history = ids.filter(id => workspaces.get(id)!.history), receipts = ids.filter(id => workspaces.get(id)!.receipts);
  const rows = (await tx.query<{ workspace_id: string; chat_id: string; revision: string | null; queue: string | null }>(
    `SELECT workspace_id::text,chat_id,max(revision)::text AS revision,max(queue)::text AS queue FROM (
       SELECT workspace_id,chat_id,revision,NULL::bigint AS queue FROM cloud_v2_history_cache WHERE workspace_id=ANY($1::uuid[])
       UNION ALL SELECT workspace_id,chat_id,NULL,revision FROM cloud_v2_prompt_cache WHERE workspace_id=ANY($2::uuid[])) c
     GROUP BY workspace_id,chat_id ORDER BY workspace_id,chat_id LIMIT $3`, [history, receipts, limit + 1])).rows;
  const result = new Map<string, AccountStreamChatRevision[] | null>(ids.map(id => [id, []]));
  const cut = rows.length > limit ? rows[limit]!.workspace_id : null;
  for (const row of rows.slice(0, limit)) result.get(row.workspace_id)?.push({ chatId: row.chat_id, revision: Number(row.revision ?? 0),
    queueRevision: workspaces.get(row.workspace_id)!.receipts ? Number(row.queue ?? 0) : null });
  if (cut) for (const id of ids) if (id >= cut) result.set(id, null);
  return result;
}
