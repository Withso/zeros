import type pg from "pg";
import type { AuthedUser } from "../auth.js";
import { withSystemTx, type Tx } from "../db.js";
import { SECURITY_STREAM_AUTHORITY, securityStreamParameters } from "../security-events.js";
import type { AccountStreamChatRevision, AccountStreamLive } from "./account-stream-contract.js";
import type { AccountStreamAuthority, AccountStreamGrant, AccountStreamRead } from "./account-stream.js";
import { HttpError } from "../authz.js";
import type { CloudTeamAuthority } from "./team-sharing/authority.js";
import { cloudV2PromptAccessSql } from "./prompt-outbox.js";
import { CLOUD_V2_CREATOR_ACCESS_SQL } from "./workspace-access.js";

/** The socket's own session, as the account events stream checks it, and the stored client kind the resolver bound. */
const SESSION_SQL = `SELECT ${SECURITY_STREAM_AUTHORITY} AND ($5::text IS NULL OR EXISTS (SELECT 1 FROM auth_sessions bound
  WHERE bound.provider='workos' AND bound.provider_session_id=$5 AND bound.client_kind::text IN ($7,'unknown'))) AS live`;

/** The creator history route (store.ts `ownedRow`). */
const CREATOR_HISTORY = `w.creator_user_id=$2 AND w.state<>'deleted' AND ${CLOUD_V2_CREATOR_ACCESS_SQL.text}`;
/** The prompt receipt route (prompt-outbox.ts `owned`); it stops at `deleting`. */
const RECEIPTS = cloudV2PromptAccessSql("$2");

/** One transaction per read: the socket's session, then each workspace by the route that would answer it. */
export class AccountStreamStore implements AccountStreamAuthority {
  /** `receipts` follows the prompt outbox flag: without it no receipt route answers, so no receipt standing is granted.
   * `live` (live-v1): a baseline that asks for it also names each receipts chat's stored live state, in the same statement. */
  constructor(private readonly pool: pg.Pool, private readonly team: Pick<CloudTeamAuthority, "snapshots">,
    private readonly options: { receipts: boolean; live?: boolean }) {}

  read(user: AuthedUser, workspaceIds: readonly string[], baseline?: { chats: number; live?: boolean }): Promise<AccountStreamRead> {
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
          if (history || receipts) workspaces.set(row.id, { organizationId: row.org_id, history, receipts, senders: shared.has(row.id) });
        }
      }
      if (!baseline) return { session: true, workspaces };
      return { session: true, workspaces, chats: await chats(tx, workspaces, baseline.chats, this.options.live === true && baseline.live === true) };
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

/** Each admitted workspace's chats in id order, until `limit`; the workspace it reaches, and every later one, get null.
 * live-v1 reads the state the trigger stored (0290, at commit, from `cloud_v2_chat_live_state`), for chats not idle: an
 * idle entry per chat would grow the answer at the chat cap by more than half. */
async function chats(tx: Tx, workspaces: Map<string, AccountStreamGrant>, limit: number, live: boolean) {
  const ids = [...workspaces.keys()].sort();
  const history = ids.filter(id => workspaces.get(id)!.history), receipts = ids.filter(id => workspaces.get(id)!.receipts);
  const rows = (await tx.query<{ workspace_id: string; chat_id: string; revision: string | null; queue: string | null;
    live?: string | null; live_state?: AccountStreamLive["state"] | null; live_turn?: string | null }>(live
    ? `SELECT workspace_id::text,chat_id,max(revision)::text AS revision,max(queue)::text AS queue,max(live)::text AS live,
         max(live_state) AS live_state,max(live_turn) AS live_turn FROM (
         SELECT workspace_id,chat_id,revision,NULL::bigint AS queue,NULL::bigint AS live,NULL::text AS live_state,NULL::text AS live_turn
           FROM cloud_v2_history_cache WHERE workspace_id=ANY($1::uuid[])
         UNION ALL SELECT workspace_id,chat_id,NULL,revision,NULL,NULL,NULL FROM cloud_v2_prompt_cache WHERE workspace_id=ANY($2::uuid[])
         UNION ALL SELECT workspace_id,chat_id,NULL,NULL,revision,state,turn::text FROM cloud_v2_chat_live
           WHERE workspace_id=ANY($2::uuid[]) AND state<>'idle') c
       GROUP BY workspace_id,chat_id ORDER BY workspace_id,chat_id LIMIT $3`
    : `SELECT workspace_id::text,chat_id,max(revision)::text AS revision,max(queue)::text AS queue FROM (
       SELECT workspace_id,chat_id,revision,NULL::bigint AS queue FROM cloud_v2_history_cache WHERE workspace_id=ANY($1::uuid[])
       UNION ALL SELECT workspace_id,chat_id,NULL,revision FROM cloud_v2_prompt_cache WHERE workspace_id=ANY($2::uuid[])) c
     GROUP BY workspace_id,chat_id ORDER BY workspace_id,chat_id LIMIT $3`, [history, receipts, limit + 1])).rows;
  const result = new Map<string, AccountStreamChatRevision[] | null>(ids.map(id => [id, []]));
  const cut = rows.length > limit ? rows[limit]!.workspace_id : null;
  for (const row of rows.slice(0, limit)) {
    const grant = workspaces.get(row.workspace_id)!;
    result.get(row.workspace_id)?.push({ chatId: row.chat_id, revision: Number(row.revision ?? 0),
      queueRevision: grant.receipts ? Number(row.queue ?? 0) : null,
      ...(row.live && row.live_state ? { live: liveState(Number(row.live), row.live_state, row.live_turn ?? null, grant.senders === true) } : {}) });
  }
  if (cut) for (const id of ids) if (id >= cut) result.set(id, null);
  return result;
}

function liveState(revision: number, state: AccountStreamLive["state"], text: string | null, senders: boolean): AccountStreamLive {
  const turn = text ? JSON.parse(text) as NonNullable<AccountStreamLive["turn"]> : undefined;
  if (turn && !senders) delete turn.userId;
  return { revision, state, ...(turn ? { turn } : {}) };
}
