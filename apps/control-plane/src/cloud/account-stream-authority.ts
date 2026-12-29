import type pg from "pg";
import type { AuthedUser } from "../auth.js";
import { withSystemTx, type Tx } from "../db.js";
import { SECURITY_STREAM_AUTHORITY, securityStreamAuthoritySql, securityStreamParameters } from "../security-events.js";
import { sql } from "../sql-fragment.js";
import type { AccountStreamChatRevision, AccountStreamLive } from "./account-stream-contract.js";
import type { AccountStreamAuthority, AccountStreamGrant, AccountStreamRead } from "./account-stream.js";
import { HttpError } from "../authz.js";
import type { CloudTeamAuthority } from "./team-sharing/authority.js";
import { cloudV2PromptAccessSql } from "./prompt-outbox.js";
import { CLOUD_V2_CREATOR_ACCESS_SQL } from "./workspace-access.js";

/** The socket's own session, as the account events stream checks it, and the stored client kind the resolver bound. */
const SESSION_SQL = `SELECT ${SECURITY_STREAM_AUTHORITY} AND ($5::text IS NULL OR EXISTS (SELECT 1 FROM auth_sessions bound
  WHERE bound.provider='workos' AND bound.provider_session_id=$5 AND bound.client_kind::text IN ($7,'unknown'))) AS live,
  (SELECT (extract(epoch FROM ends.provider_session_expires_at)*1000)::float8 FROM auth_sessions ends
    WHERE ends.provider='workos' AND ends.provider_session_id=$5) AS session_ends_at`;

/** reauth-v1: SESSION_SQL's `live` for many sockets in one statement, each row by its 1-based position. */
const SESSIONS_SQL = sql`SELECT socket.position::int AS position, ${securityStreamAuthoritySql(sql`socket.user_id`, sql`socket.provider`,
  sql`socket.subject`, sql`socket.revision`, sql`socket.session_id`, sql`socket.expires_at`)} AND (socket.session_id IS NULL OR EXISTS (
    SELECT 1 FROM auth_sessions bound WHERE bound.provider='workos' AND bound.provider_session_id=socket.session_id
      AND bound.client_kind::text IN (socket.client_kind,'unknown'))) AS live
  FROM unnest($1::uuid[],$2::text[],$3::text[],$4::bigint[],$5::text[],$6::bigint[],$7::text[]) WITH ORDINALITY
    AS socket(user_id,provider,subject,revision,session_id,expires_at,client_kind,position)`.text;

/** Every table AccountStreamStore.read touches, and how a change to it reaches the stream (A2). The guard test
 * (account-stream-wakes.integration.test.ts) measures the tables the read touches, Personal and team, and fails on any
 * not listed; it pins the triggers behind each way.
 * - sign_in: notify_sign_in_verdict on zeros_sign_in, `u:` the person.
 * - scope: notify_security_stream_scope on zeros_security_stream_scope, the person.
 * - authorization: notify_cloud_v2_authorization (or 0297's account fan-out) on zeros_cloud_v2_authorization.
 * - age: a clock edge with no write (a hold window, a Pro end, a session end), bounded by the age limit or, for the
 *   session's own end, the deadline the read returns.
 * - content / selected: chat revisions a baseline names, or a value the team read selects without filtering on it. */
export const ACCOUNT_STREAM_INPUTS = {
  users: ["sign_in", "authorization"],
  user_identities: ["sign_in"],
  auth_sessions: ["sign_in", "age"],
  organization_members: ["scope", "authorization"],
  organization_plans: ["authorization", "age"],
  organization_member_seat_periods: ["authorization", "age"],
  organizations: ["authorization"],
  account_entitlements: ["authorization", "age"],
  staff_pro_benefits: ["authorization", "age"],
  cloud_v2_workspaces: ["authorization"],
  cloud_v2_github_sources: ["authorization"],
  cloud_v2_workspace_presence: ["selected"],
  cloud_v2_history_cache: ["content"],
  cloud_v2_prompt_cache: ["content"],
  cloud_v2_chat_live: ["content"],
} as const satisfies Record<string, readonly ("sign_in" | "scope" | "authorization" | "age" | "content" | "selected")[]>;

/** Which current facts would refuse this person, session or workspace, for a shadow mismatch's log line. `hold` and
 * `pro` are clock edges the age limit bounds; any other is a change that should have woken the stream. */
const DIAGNOSE_SQL = `SELECT
  coalesce((SELECT u.auth_status<>'active' OR u.deleted_at IS NOT NULL OR u.auth_revision<>$4 FROM users u WHERE u.id=$1), true) AS account,
  NOT EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id=$1 AND i.provider=$2 AND i.provider_sub=$3 AND i.status='active') AS identity,
  $5::text IS NOT NULL AND NOT EXISTS (SELECT 1 FROM auth_sessions s WHERE s.provider='workos' AND s.provider_session_id=$5
    AND s.user_id=$1 AND s.status='active' AND s.revoked_at IS NULL) AS session,
  $5::text IS NOT NULL AND EXISTS (SELECT 1 FROM auth_sessions s WHERE s.provider='workos' AND s.provider_session_id=$5
    AND s.provider_session_expires_at<=now()) AS session_expiry,
  coalesce(w.state IN ('deleting','deleted'), $6::uuid IS NOT NULL) AS workspace,
  coalesce(o.deleted_at IS NOT NULL OR (NOT o.is_personal AND NOT public.cloud_organization_enabled(o)), false) AS organization,
  coalesce(o.is_personal AND NOT public.organization_cloud_start_allowed(o,o.created_by,public.account_pro_active(o.created_by)), false) AS pro,
  coalesce(w.creator_user_id<>$1 AND NOT EXISTS (SELECT 1 FROM organization_members m WHERE m.org_id=w.org_id AND m.user_id=$1), false) AS membership,
  coalesce(NOT EXISTS (SELECT 1 FROM organization_members m JOIN users c ON c.id=m.user_id WHERE m.org_id=w.org_id AND m.user_id=w.creator_user_id
    AND c.auth_status='active' AND c.deleted_at IS NULL), false) AS creator,
  coalesce(public.organization_member_on_hold(w.org_id, $1, 10, 5) OR public.organization_member_on_hold(w.org_id, w.creator_user_id, 10, 5), false) AS hold,
  coalesce(w.private_owner_user_id IS NOT NULL AND w.private_owner_user_id<>$1, false) AS private_owner,
  coalesce(w.source_pending AND w.creator_user_id<>$1, false) AS source_pending
  FROM (SELECT $6::uuid AS id) target LEFT JOIN cloud_v2_workspaces w ON w.id=target.id AND w.bot_parent IS NULL LEFT JOIN organizations o ON o.id=w.org_id`;

/** The creator history route (store.ts `ownedRow`). */
const CREATOR_HISTORY = `w.bot_parent IS NULL AND w.creator_user_id=$2 AND w.state<>'deleted' AND ${CLOUD_V2_CREATOR_ACCESS_SQL.text}`;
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
      const session = (await tx.query<{ live: boolean; session_ends_at: number | null }>(SESSION_SQL,
        [...securityStreamParameters(user), user.authentication.clientKind])).rows[0];
      const live = session?.live === true, sessionEndsAt = session?.session_ends_at ?? null;
      const workspaces = new Map<string, AccountStreamGrant>();
      if (!live) return { session: false, workspaces };
      if (workspaceIds.length) {
        const rows = (await tx.query<{ id: string; org_id: string; personal: boolean; creator: boolean; receipts: boolean; plan_boundary: Date | null }>(
          `SELECT w.id::text,w.org_id::text,o.is_personal AS personal,
             organization_plan_next_boundary(o.id) AS plan_boundary, (${CREATOR_HISTORY}) AS creator,(${RECEIPTS}) AS receipts
           FROM cloud_v2_workspaces w JOIN organizations o ON o.id=w.org_id WHERE w.id=ANY($1::uuid[])`, [workspaceIds, user.id])).rows;
        // A Personal organization's workspace is answered by the creator route only; the team read refuses a batch that holds one.
        const shared = await this.shared(tx, rows.filter(row => !row.personal).map(row => row.id), user);
        for (const row of rows) {
          const history = row.creator || shared.has(row.id), receipts = this.options.receipts && row.receipts;
          if (history || receipts) workspaces.set(row.id, { organizationId: row.org_id, history, receipts, senders: shared.has(row.id),
            ...(row.plan_boundary ? { planBoundary: row.plan_boundary.getTime() } : {}) });
        }
      }
      if (!baseline) return { session: true, sessionEndsAt, workspaces };
      return { session: true, sessionEndsAt, workspaces, chats: await chats(tx, workspaces, baseline.chats, this.options.live === true && baseline.live === true) };
    }, { consistentRead: true });
  }

  /** reauth-v1: whether each socket's session still holds, in one statement; a missing row is refused. */
  sessions(users: readonly AuthedUser[]): Promise<boolean[]> {
    if (!users.length) return Promise.resolve([]);
    const column = (pick: (user: AuthedUser) => unknown) => users.map(pick);
    return withSystemTx(this.pool, async tx => {
      const rows = (await tx.query<{ position: number; live: boolean }>(SESSIONS_SQL, [column(user => user.id),
        column(user => user.identity.provider), column(user => user.identity.subject), column(user => user.accountRevision),
        column(user => user.authentication.sessionId ?? null), column(user => user.authentication.tokenExpiresAt ?? null),
        column(user => user.authentication.clientKind)])).rows;
      const live = users.map(() => false);
      for (const row of rows) live[row.position - 1] = row.live === true;
      return live;
    }, { consistentRead: true });
  }

  /** The facts that refuse this person now (diagnosis only, for a shadow mismatch): names such as `session`, `hold`. */
  async diagnose(user: AuthedUser, workspaceId: string | null): Promise<string[]> {
    const row = await withSystemTx(this.pool, async tx => (await tx.query<Record<string, boolean>>(DIAGNOSE_SQL, [user.id, user.identity.provider,
      user.identity.subject, user.accountRevision, user.authentication.sessionId ?? null, workspaceId])).rows[0]);
    return Object.entries(row ?? {}).filter(([, value]) => value === true).map(([name]) => name).sort();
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
