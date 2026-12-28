import { ACCOUNT_STREAM_FEATURE, ACCOUNT_STREAM_TOPICS_FEATURE } from "./cloud/account-stream-contract.js";
import { IOS_PUSH_FEATURE } from "./ios-push/contract.js";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type pg from "pg";
import { DELIVERY_PROOF_INTERVAL_MS, postgresNotificationSubscription, type DeliveryProof, type PostgresNotificationSubscription } from "./postgres-notifications.js";

import type { AuthedUser } from "./auth.js";
import { HttpError } from "./authz.js";
import { DatabaseAcquireTimeoutError, DatabaseAcquireUnavailableError, withSystemTx, type Tx } from "./db.js";
import { sql, type SqlFragment } from "./sql-fragment.js";
import { CloudWorkerScheduler, type WorkerWakes } from "./worker-scheduler.js";
import type { AccountStreamTopic } from "./cloud/account-stream.js";

/** Account-stream scope hints (payload: the affected user id): a membership change or a shortened provider session
 * makes that person's streams re-read their organizations and session end. Only the account-stream broker listens;
 * revocations stay on `zeros_security_event`. */
export const SECURITY_STREAM_SCOPE_CHANNEL = "zeros_security_stream_scope";
const EVENT_PAGE_SIZE = 100;
const HEARTBEAT_MS = 60_000;
/** AUTH_EVENTS_PUSH: while delivery is proven, an idle stream still rereads this often, whatever it was told. */
const SAFETY_READ_MS = 10 * 60_000;
/** A proof transition wakes every account stream of a replica at once: spread those rereads. */
const PROOF_WAKE_SPREAD_MS = 5_000;
const TOKEN_END_MARGIN_MS = 2_000, TOKEN_END_SKEW_MS = 10_000;
const MAX_CURSOR = Number.MAX_SAFE_INTEGER;
/** Rows one publication assigns at most; a full batch leaves more for the next. */
const PUBLICATION_LIMIT = 1000;
/** `delayMs`: the publisher's next deadline, read in the same transaction when its caller asked (undefined otherwise). */
type Publication = { published: number; delayMs?: number | null };
const activePublications=new WeakMap<pg.Pool,Promise<Publication>>();
const trailingPublications=new WeakMap<pg.Pool,Promise<Publication>>();
/** Per database, when (performance.now()) the latest committed publication, or reader that found nothing pending,
 * began: every event whose notification this process heard before then is published. A process's API and worker pools
 * share one database, so a stream on either covers the publisher. A pool without a connection string counts alone. */
const publishedThrough=new Map<string,number>();
const publishedThroughPool=new WeakMap<pg.Pool,number>();
function markPublished(pool:pg.Pool,startedAt:number):void {
  const database=pool.options?.connectionString;
  if(startedAt<=publishedAt(pool))return;
  if(database)publishedThrough.set(database,startedAt); else publishedThroughPool.set(pool,startedAt);
}
function publishedAt(pool:pg.Pool):number {
  const database=pool.options?.connectionString;
  return (database?publishedThrough.get(database):publishedThroughPool.get(pool))??Number.NEGATIVE_INFINITY;
}
function publishedSince(pool:pg.Pool,heardAt:number):boolean {
  return publishedAt(pool)>=heardAt;
}

/** Commit order belongs to publication, not to identity allocation. Publishers
 * only lock committed outbox rows and this short publication mutex, never users
 * or organizations. Requests may repeat after an ambiguous commit safely.
 * A caller always gets a publication that started after its call: one already
 * in flight may have chosen its batch before the caller's row committed, so a
 * joining caller waits for it and then shares one trailing publication. */
export function publishPendingSecurityEvents(pool:pg.Pool):Promise<number> {
  return publication(pool).then(result=>result.published);
}
function publication(pool:pg.Pool,deadline=false):Promise<Publication> {
  const active=activePublications.get(pool);
  if(!active)return startPublication(pool,deadline);
  let trailing=trailingPublications.get(pool);
  if(!trailing){
    trailing=active.catch(()=>undefined).then(()=>{
      trailingPublications.delete(pool);
      return activePublications.get(pool)??startPublication(pool,deadline);
    });
    trailingPublications.set(pool,trailing);
  }
  return trailing;
}
function startPublication(pool:pg.Pool,deadline:boolean):Promise<Publication> {
  const publication=publishSecurityEvents(pool,deadline).finally(()=>{ if(activePublications.get(pool)===publication)activePublications.delete(pool); });
  activePublications.set(pool,publication);return publication;
}

const PUBLICATION_LOCK = "pg_advisory_xact_lock(1936024437, 1702258030) /*lock_purpose='security-event-publish'*/";
/** Runs under the publication lock, as a statement of its own: its snapshot then sees every earlier publication. */
const ASSIGN_DELIVERY_SQL = `WITH pending AS MATERIALIZED (
    SELECT sequence FROM security_events
    WHERE delivery_sequence IS NULL AND expires_at > now()
    ORDER BY expires_at, sequence LIMIT ${PUBLICATION_LIMIT} FOR UPDATE SKIP LOCKED
  ), assigned AS MATERIALIZED (
    SELECT sequence, nextval('security_event_delivery_sequence') AS cursor
    FROM pending ORDER BY sequence
  )
  UPDATE security_events e SET delivery_sequence = assigned.cursor
  FROM assigned WHERE e.sequence = assigned.sequence`;

/** `deadline`: also read the publisher's next deadline after its work, so its scheduler needs no read of its own. */
async function publishSecurityEvents(pool: pg.Pool, deadline: boolean): Promise<Publication> {
  let assignedFrom = 0;
  const result = await withSystemTx(pool, async (tx) => {
    await tx.query(`SELECT ${PUBLICATION_LOCK}`);
    await tx.query(`WITH expired AS (
      SELECT sequence FROM security_events WHERE expires_at <= now()
      ORDER BY expires_at, sequence LIMIT 1000 FOR UPDATE SKIP LOCKED
    ) DELETE FROM security_events e USING expired WHERE e.sequence = expired.sequence`);
    assignedFrom = performance.now();
    const assigned = (await tx.query(ASSIGN_DELIVERY_SQL)).rowCount ?? 0;
    if (!deadline) return { published: assigned };
    const delay = (await tx.query<{ delay_ms: string | null }>(SECURITY_EVENT_DELAY_SQL)).rows[0]?.delay_ms;
    return { published: assigned, delayMs: delay == null ? null : Number(delay) };
  });
  if (result.published < PUBLICATION_LIMIT) markPublished(pool, assignedFrom);
  return result;
}

/** Publication and erasure cleanup progress even with no connected clients.
 * One in-flight batch per process/pool; DB locks fence multiple API replicas. */
export function startSecurityEventPublisher(pool:pg.Pool,logger:Pick<Console,"error">=console):()=>Promise<void> {
  return new SecurityEventPublisher(pool, logger).start();
}

/** Milliseconds until the publisher has work: 0 while any event awaits delivery (checked first, on the pending-delivery
 * index, so a backlog costs one lookup), else until the earliest delivered event expires (negative if one already
 * has), null when there are none. The scheduler treats 0 and negative alike as "now". This replaced a min() over every
 * event, about 5,000 rows a call on Alpha. */
export const SECURITY_EVENT_DELAY_SQL = `SELECT CASE
  WHEN EXISTS (SELECT 1 FROM security_events WHERE delivery_sequence IS NULL) THEN 0
  ELSE extract(epoch FROM ((SELECT min(expires_at) FROM security_events WHERE delivery_sequence IS NOT NULL) - now()))*1000
END AS delay_ms`;

/** How long a notified publisher leaves a new event to this process's readers. Each reader publishes in its own read
 * transaction (readSecurityEventBatch), so an account stream woken by the same commit usually publishes it first and
 * the publisher then runs no transaction. Nothing waits on the publisher: no reader reads without publishing. */
export const PUBLISHER_READER_GRACE_MS = 1_000;

export class SecurityEventPublisher {
  private readonly scheduler: CloudWorkerScheduler;
  private stopped = false;
  private readonly graceMs: number;
  private grace: NodeJS.Timeout | undefined;
  private heardAt = Number.NEGATIVE_INFINITY;
  /** The next deadline as the last publication read it, or 0 for a notification no reader covered: the scheduler's next
   * read takes it instead of a transaction. A run clears it first, so a failed run never leaves a stale one. */
  private known: number | null | undefined;
  constructor(private readonly pool: pg.Pool, logger: Pick<Console, "error"> = console,
    options: { intervalMs?: number; wakes?: WorkerWakes; readerGraceMs?: number } = {}) {
    this.graceMs = options.readerGraceMs ?? PUBLISHER_READER_GRACE_MS;
    this.scheduler = new CloudWorkerScheduler(options.intervalMs ?? 60_000, async () => {
      this.known = undefined;
      try {
        for (let batch = 0; batch < 20 && !this.stopped; batch++) {
          // A publication it joined may not have read the deadline: then the scheduler reads it.
          const result = await publication(pool, true);
          this.known = result.delayMs;
          if (result.published < PUBLICATION_LIMIT) break;
        }
      } catch (error) { this.known = undefined; throw error; }
    }, () => logger.error("[security-events] publication failed"), async () => {
      const known = this.known;
      this.known = undefined;
      if (known !== undefined) return known;
      return withSystemTx(pool, async tx => {
        const row = (await tx.query<{ delay_ms: string | null }>(SECURITY_EVENT_DELAY_SQL)).rows[0];
        return row?.delay_ms == null ? null : Number(row.delay_ms);
      }, { consistentRead: true });
    },
    { readBeforeRun: true, ...(options.wakes ? { wakes: options.wakes } : {}) });
  }

  /** An event committed (or an expiry moved): after the grace, publish unless a publication or reader that began since
   * covered it. A covered event's expiry waits for the next periodic deadline read; no feed serves an expired event. */
  notify(): void {
    if (this.stopped) return;
    this.heardAt = performance.now();
    if (this.graceMs <= 0) { this.due(); return; }
    if (this.grace) return;
    this.grace = setTimeout(() => {
      this.grace = undefined;
      if (!this.stopped && !publishedSince(this.pool, this.heardAt)) this.due();
    }, this.graceMs);
    this.grace.unref();
  }

  private due(): void {
    this.known = 0;
    this.scheduler.notify();
  }

  start(): () => Promise<void> {
    this.scheduler.start();
    return async () => { this.stopped = true; clearTimeout(this.grace); this.grace = undefined; await this.scheduler.stop(); };
  }
}

export type SecurityEventWire = {
  sequence: number;
  kind:
    | "account.cli_signed_in"
    | "account.revoked"
    | "account.authorization_changed"
    | "session.revoked"
    | "organization.access_revoked"
    | "organization.authorization_changed"
    | "organization.data_changed"
    | "workspace.authorization_changed"
    /** Realtime only (0155): never returned to a client feed. */
    | "capability.epochs_changed";
  organizationId: string | null;
  workspaceId: string | null;
  accountRevision: number | null;
  authorizationRevision: number | null;
  dataRevision: number | null;
  payload: Record<string, unknown>;
  createdAt: string;
};

export type SecuritySnapshot = {
  account: {
    id: string;
    status: "active";
    revision: number;
  };
  session: {
    id: string | null;
    status: "active" | "legacy";
  };
  organizations: Array<{
    id: string;
    role: "owner" | "admin" | "member";
    authorizationRevision: number;
    membershipRevision: number;
    dataRevision: number;
  }>;
  workspaces: Array<{id:string;organizationId:string;role:string;accessRevision:number;dataRevision:number}>;
  /** Re-fetch paginated discovery on reconnect when the repair snapshot is bounded. */
  workspacesTruncated: boolean;
  cursor: number;
  generatedAt: string;
};

function cursor(value: string | null | undefined): number {
  if (!value || !/^\d{1,16}$/.test(value)) return 0;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_CURSOR) {
    throw new HttpError(422, "invalid_cursor", "Event cursor is invalid");
  }
  return parsed;
}

/** Streams outlive their HTTP authentication. Recheck the exact identity and
 * session in the same snapshot as each replay batch, including token expiry. */
export function securityStreamAuthoritySql(
  userId: SqlFragment, provider: SqlFragment, subject: SqlFragment,
  revision: SqlFragment, sessionId: SqlFragment, expiresAt: SqlFragment,
) {
  return sql`EXISTS (
    SELECT 1 FROM users account JOIN user_identities identity ON identity.user_id=account.id
    WHERE account.id=${userId} AND account.auth_status='active' AND account.deleted_at IS NULL
      AND account.auth_revision=${revision} AND identity.provider=${provider} AND identity.provider_sub=${subject} AND identity.status='active'
      AND (${expiresAt}::bigint IS NULL OR clock_timestamp()<to_timestamp(${expiresAt}::bigint))
      AND (${sessionId}::text IS NULL OR EXISTS (SELECT 1 FROM auth_sessions session
        WHERE session.provider='workos' AND session.provider_session_id=${sessionId} AND session.user_id=account.id
          AND session.provider_sub=identity.provider_sub AND session.status='active' AND session.revoked_at IS NULL
          AND (session.provider_session_expires_at IS NULL OR session.provider_session_expires_at>now())))
    )`;
}
export const SECURITY_STREAM_AUTHORITY = securityStreamAuthoritySql(
  sql`$1`, sql`$2`, sql`$3`, sql`$4`, sql`$5`, sql`$6`,
).text;
export function securityStreamParameters(user: AuthedUser) {
  return [user.id,user.identity.provider,user.identity.subject,user.accountRevision,
    user.authentication.sessionId,user.authentication.tokenExpiresAt];
}
export async function securityStreamAuthority(tx:Tx,user:AuthedUser):Promise<boolean> {
  const result = await tx.query<{ live: boolean }>(`SELECT ${SECURITY_STREAM_AUTHORITY} AS live`,securityStreamParameters(user));
  return result.rows[0]?.live === true;
}

export async function getSecuritySnapshot(
  pool: pg.Pool,
  user: AuthedUser,
): Promise<SecuritySnapshot> {
  await publishPendingSecurityEvents(pool);
  return withSystemTx(pool, async (tx) => {
    if (!await securityStreamAuthority(tx,user)) throw new HttpError(401,"session_revoked","Authentication is no longer current");
    const account = await tx.query<{
      auth_status: string;
      auth_revision: string | number;
    }>(`SELECT auth_status, auth_revision FROM users WHERE id = $1`, [user.id]);
    if (account.rows[0]?.auth_status !== "active") {
      throw new HttpError(401, "account_deleted", "Account is not active");
    }

    let sessionStatus: "active" | "legacy" = "legacy";
    if (user.authentication.sessionId) {
      const session = await tx.query<{ status: string }>(
        `SELECT status FROM auth_sessions
         WHERE provider = 'workos' AND provider_session_id = $1
           AND user_id = $2`,
        [user.authentication.sessionId, user.id],
      );
      if (session.rows[0]?.status !== "active") {
        throw new HttpError(401, "session_revoked", "Session was revoked");
      }
      sessionStatus = "active";
    }

    const organizations = await tx.query<{
      id: string;
      role: "owner" | "admin" | "member";
      authorization_revision: string | number;
      membership_revision: string | number;
      data_revision: string | number;
    }>(
      `SELECT o.id, om.role, o.authorization_revision,
              om.authorization_revision AS membership_revision,
              o.data_revision
       FROM organization_members om
       JOIN organizations o ON o.id = om.org_id AND o.deleted_at IS NULL
       WHERE om.user_id = $1
       ORDER BY o.is_personal DESC, o.created_at, o.id`,
      [user.id],
    );
    const maximum = await tx.query<{ cursor: string | number }>(
      `SELECT COALESCE(max(delivery_sequence), 0) AS cursor FROM security_events`,
    );

    return {
      account: {
        id: user.id,
        status: "active" as const,
        revision: Number(account.rows[0].auth_revision),
      },
      session: {
        id: user.authentication.sessionId,
        status: sessionStatus,
      },
      organizations: organizations.rows.map((row) => ({
        id: row.id,
        role: row.role,
        authorizationRevision: Number(row.authorization_revision),
        membershipRevision: Number(row.membership_revision),
        dataRevision: Number(row.data_revision),
      })),
      workspaces: [],
      workspacesTruncated: false,
      cursor: Number(maximum.rows[0]?.cursor ?? 0),
      generatedAt: new Date().toISOString(),
    };
  }, { consistentRead: true });
}

/** One statement, so one snapshot under any isolation: the stream's authority and wake scope (the person's
 * organizations, and the provider session's time left by the database clock against the transaction start, as the
 * authority check reads it), then the page of events after the cursor that this authority may read. Parameters:
 * securityStreamParameters ($1–$6), the cursor ($7), the page size ($8) and catalogScope ($9). */
const SECURITY_EVENT_READ_SQL = `WITH authority AS MATERIALIZED (
    SELECT ${SECURITY_STREAM_AUTHORITY} AS live,
      coalesce((SELECT array_agg(om.org_id::text) FROM organization_members om WHERE om.user_id=$1),'{}') AS organizations,
      (SELECT extract(epoch FROM (session.provider_session_expires_at-now()))*1000 FROM auth_sessions session
        WHERE session.provider='workos' AND session.provider_session_id=$5 AND session.user_id=$1) AS session_left_ms
  )
  SELECT authority.live, authority.organizations, authority.session_left_ms, page.*
  FROM authority LEFT JOIN LATERAL (
    SELECT e.delivery_sequence AS sequence, e.kind, e.org_id, e.workspace_id, e.account_revision,
           e.authorization_revision, e.data_revision,
           CASE WHEN $9::boolean THEN e.payload ELSE e.payload - 'detail' END AS payload,
           e.created_at
    FROM security_events e
    WHERE e.delivery_sequence > $7 AND e.expires_at > now()
      AND e.kind::text <> 'capability.epochs_changed'
      AND NOT ($9::boolean AND e.kind='organization.data_changed' AND e.workspace_id IS NULL
        AND e.payload->>'resource'='cloud_workspace' AND e.user_id IS NOT NULL AND e.user_id <> $1)
      AND (authority.live OR (e.kind='account.revoked' AND e.user_id=$1)
        OR (e.kind='session.revoked' AND $5::text IS NOT NULL AND e.provider_session_id=$5))
      AND (
        (e.workspace_id IS NOT NULL AND e.user_id=$1)
        OR (e.workspace_id IS NULL AND (
        (
          e.kind = 'session.revoked'
          AND $5::text IS NOT NULL
          AND e.provider_session_id = $5
        )
        OR (
          e.kind <> 'session.revoked'
          AND (
            e.user_id = $1
            OR ($5::text IS NOT NULL AND e.provider_session_id = $5)
            OR (
              e.org_id IS NOT NULL AND EXISTS (
                SELECT 1 FROM organization_members om
                WHERE om.org_id = e.org_id AND om.user_id = $1
              )
            )
          )
        )
        ))
      )
    ORDER BY e.delivery_sequence
    LIMIT $8
  ) page ON true
  ORDER BY page.sequence`;

type SecurityEventRead = { live: boolean; organizations: readonly string[]; sessionLeftMs: number | null; events: SecurityEventWire[] };

async function readSecurityEvents(tx: Tx, user: AuthedUser, after: number, catalogScope: boolean): Promise<SecurityEventRead> {
  const rows = (await tx.query<{
    live: boolean;
    organizations: string[];
    session_left_ms: number | null;
    sequence: string | number | null;
    kind: SecurityEventWire["kind"];
    org_id: string | null;
    workspace_id: string | null;
    account_revision: string | number | null;
    authorization_revision: string | number | null;
    data_revision: string | number | null;
    payload: Record<string, unknown>;
    created_at: Date;
  }>(SECURITY_EVENT_READ_SQL, [...securityStreamParameters(user), after, EVENT_PAGE_SIZE, catalogScope])).rows;
  const first = rows[0];
  return {
    live: first?.live === true,
    organizations: first?.organizations ?? [],
    sessionLeftMs: first?.session_left_ms == null ? null : Number(first.session_left_ms),
    events: rows.filter(event => event.sequence !== null).map((event) => ({
      sequence: Number(event.sequence),
      kind: event.kind,
      organizationId: event.org_id,
      workspaceId: event.workspace_id,
      accountRevision:
        event.account_revision === null ? null : Number(event.account_revision),
      authorizationRevision:
        event.authorization_revision === null
          ? null
          : Number(event.authorization_revision),
      dataRevision:
        event.data_revision === null ? null : Number(event.data_revision),
      payload: event.payload,
      createdAt: event.created_at.toISOString(),
    })),
  };
}

export async function listSecurityEvents(
  pool: pg.Pool,
  user: AuthedUser,
  after: number,
  options: { publish?: boolean; onAuthority?: (live:boolean)=>void;
    /** AUTH_EVENTS_CATALOG_SCOPE (0307): withhold another person's pin hints, and keep an upstream-only hint's
     * `detail: false`. Without it, every member reads every catalog hint and the payload is the pre-0307 shape. */
    catalogScope?: boolean;
    /** The stream's wake scope, read in the same snapshot: the person's organizations and the time left on the provider
     * session by the database clock (against the transaction start, as the authority check reads it). */
    onScope?: (scope: { organizations: readonly string[]; sessionLeftMs: number | null }) => void } = {},
): Promise<SecurityEventWire[]> {
  if (options.publish !== false) await publishPendingSecurityEvents(pool);
  const read = await withSystemTx(pool, tx => readSecurityEvents(tx, user, after, options.catalogScope === true), {consistentRead:true});
  options.onScope?.({ organizations: read.organizations, sessionLeftMs: read.sessionLeftMs });
  options.onAuthority?.(read.live);
  return read.events;
}

type SecurityEventBatch = (SecurityEventRead & { published: number }) | { published: number; ended: true };

/**
 * A stream's batch, usually in one transaction: publish what is pending, then read. With something pending it tries
 * the publication lock and assigns cursors in a later statement, so under READ COMMITTED the read (later still) sees
 * every earlier publication and its own: a gap-free prefix of the delivery order. With nothing pending it reads that
 * committed prefix unlocked. While another publication holds the lock it waits for none: it commits, joins this pool's
 * shared publication (one waiting connection per pool, as before) and reads in a transaction of its own, so a lock wait
 * never holds a stream's connection nor ages the read's clock. Past `ended` it reads nothing.
 */
export async function readSecurityEventBatch(pool: pg.Pool, user: AuthedUser, after: number,
  options: { catalogScope: boolean; ended?: () => boolean }): Promise<SecurityEventBatch> {
  // Taken just before the statement whose snapshot settles what is published: a notification heard earlier is covered.
  let checkedFrom = 0;
  const result = await withSystemTx(pool, async (tx): Promise<SecurityEventBatch | { contended: true }> => {
    checkedFrom = performance.now();
    const pending = (await tx.query<{ locked: boolean }>(`SELECT pg_try_advisory_xact_lock(1936024437, 1702258030) AS locked
      /*lock_purpose='security-event-publish'*/ FROM (SELECT 1) one
      WHERE EXISTS (SELECT 1 FROM security_events WHERE delivery_sequence IS NULL AND expires_at > now())`)).rows[0];
    if (pending && !pending.locked) return { contended: true };
    if (pending) checkedFrom = performance.now();
    const published = pending ? (await tx.query(ASSIGN_DELIVERY_SQL)).rowCount ?? 0 : 0;
    if (options.ended?.()) return { published, ended: true };
    return { ...await readSecurityEvents(tx, user, after, options.catalogScope), published };
  });
  if ("contended" in result) {
    const published = await publishPendingSecurityEvents(pool);
    if (options.ended?.()) return { published, ended: true };
    return { ...await withSystemTx(pool, tx => readSecurityEvents(tx, user, after, options.catalogScope), { consistentRead: true }), published };
  }
  if (result.published < PUBLICATION_LIMIT) markPublished(pool, checkedFrom);
  return result;
}

type Wake = () => void;
/** An account stream's wake scope: catalog notices of its organizations, and scope hints for its person. */
export type SecurityStreamScope = { organizations: ReadonlySet<string>; user: string };
const UUID = "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
/** Catalog payload `<sequence>:<organization>` (0286). Anything else, the older `<sequence>` included, is unscoped. */
const CATALOG_SCOPE = new RegExp(`^\\d{1,19}:${UUID}$`);
const PERSON_SCOPE = new RegExp(`^${UUID}$`);
/** Organizations and people whose last scoped wake is remembered; past this, the map resets and counts as a wake for everyone. */
const MAX_SCOPED = 4_096;
const SECURITY_EVENT_SCOPE = new RegExp(`^\\d{1,19}(?::o:${UUID})?(?::u:${UUID})?$`);

/** Whom a `zeros_security_event` notice can affect (0301): `<sequence>:u:<person>`, `<sequence>:o:<organization>` or
 * `<sequence>:o:<organization>:u:<person>`. Null for every other payload (an account event's bare sequence, '', an
 * older trigger's): it must wake every stream. */
export function securityEventScope(payload: string | null | undefined): { organizations: string[]; people: string[] } | null {
  const match = SECURITY_EVENT_SCOPE.exec(payload ?? "");
  if (!match || (!match[1] && !match[2])) return null;
  return { organizations: match[1] ? [match[1]] : [], people: match[2] ? [match[2]] : [] };
}

/** One dedicated Postgres LISTEN connection per control-plane process. The
 * notification is only a wake-up; every subscriber replays durable rows.
 * A catalog notice that names its organization, and a scope hint that names a
 * person, wake only subscribers scoped to them (and unscoped ones); every other
 * notice and a disconnect wake all. */
export class PostgresSecurityEventBroker {
  private readonly listener: PostgresNotificationSubscription;
  private readonly subscribers = new Map<Wake, SecurityStreamScope | undefined>();
  private readonly authoritySubscribers = new Set<Wake>();
  private stopped = false;
  private wakeRevision = 0;
  /** The revision of the last wake for everyone, and of each organization's (`o:`) and person's (`u:`) last scoped wake. */
  private everyoneAt = 0;
  private readonly scopedAt = new Map<string, number>();
  private readonly proof: boolean;
  private readonly spreadMs: number;

  /** `securityScopes` (SECURITY_EVENT_SCOPED_WAKES): a security event that names its person or organization wakes only
   * the account streams of that person or organization (by each stream's own scope), and every authority subscriber.
   * `deliveryProof` (AUTH_EVENTS_PUSH): delivering() means this session is heard, so an idle account stream may wait for
   * a wake instead of rereading every minute; losing proof and regaining it wake every subscriber to reread. */
  constructor(pool: pg.Pool, options: { securityScopes?: boolean; deliveryProof?: DeliveryProof } = {}) {
    this.proof = Boolean(options.deliveryProof);
    this.spreadMs = options.deliveryProof ? Math.min(PROOF_WAKE_SPREAD_MS, options.deliveryProof.intervalMs ?? DELIVERY_PROOF_INTERVAL_MS) : 0;
    this.listener = postgresNotificationSubscription(pool, {
      channels: ["zeros_security_event", "zeros_cloud_v2_catalog", SECURITY_STREAM_SCOPE_CHANNEL],
      reconnect: false,
      ...(options.deliveryProof ? { deliveryProof: options.deliveryProof, onReady: () => this.wakeSubscribers(true, true) } : {}),
      onNotification: notice => notice.channel === "zeros_cloud_v2_catalog"
        ? this.scoped("o", CATALOG_SCOPE.exec(notice.payload ?? "")?.[1])
        : notice.channel === SECURITY_STREAM_SCOPE_CHANNEL ? this.scoped("u", PERSON_SCOPE.exec(notice.payload ?? "")?.[1])
        : options.securityScopes ? this.securityScoped(securityEventScope(notice.payload))
        : this.wakeSubscribers(),
      onDisconnect: () => this.wakeSubscribers(true, this.proof),
    });
  }

  async start(): Promise<void> {
    if (!this.stopped) await this.listener.start();
  }

  /** `within` scopes an "all" subscriber to catalog notices of its organizations and scope hints for its person. */
  subscribe(wake: Wake, scope: "all" | "authority" = "all", within?: SecurityStreamScope): () => void {
    if (scope === "authority") {
      this.authoritySubscribers.add(wake);
      return () => this.authoritySubscribers.delete(wake);
    }
    this.subscribers.set(wake, within);
    return () => this.subscribers.delete(wake);
  }

  /** The LISTEN session is up; a stream ends without it. With deliveryProof it may not be proven yet. */
  healthy(): boolean {
    return this.listener.listening();
  }

  /** Proven to hear its notices (deliveryProof): only then may an idle stream skip its minute reread. */
  delivering(): boolean {
    return this.proof && this.listener.healthy();
  }

  revision(): number {
    return this.wakeRevision;
  }

  /** Whether a wake for every subscriber (an unscoped notice, a lost session, a proof transition) came after `revision`. */
  wokeEveryoneSince(revision: number): boolean {
    return this.everyoneAt > revision;
  }

  /** Whether a wake since `revision` reached a subscriber with this scope (unscoped: any wake). */
  wokeSince(revision: number, within?: SecurityStreamScope): boolean {
    if (!within) return this.wakeRevision !== revision;
    if (this.everyoneAt > revision || (this.scopedAt.get(`u:${within.user}`) ?? 0) > revision) return true;
    for (const organization of within.organizations) if ((this.scopedAt.get(`o:${organization}`) ?? 0) > revision) return true;
    return false;
  }

  /** A scoped notice; one whose payload names no organization or person wakes every account stream (never authority). */
  private scoped(kind: "o" | "u", id: string | undefined): void {
    if (!id) { this.wakeSubscribers(false); return; }
    const key = `${kind}:${id}`;
    this.wakeRevision += 1;
    if (this.scopedAt.size >= MAX_SCOPED && !this.scopedAt.has(key)) {
      this.scopedAt.clear();
      this.everyoneAt = this.wakeRevision;
    }
    this.scopedAt.set(key, this.wakeRevision);
    this.wake([...this.subscribers].filter(([, within]) => !within || (kind === "o" ? within.organizations.has(id) : within.user === id))
      .map(([wake]) => wake));
  }

  /** A security event for these people and organizations: their account streams, unscoped ones and every authority
   * subscriber (relay rooms keep one revision for all rooms). An unscoped event wakes everyone. */
  private securityScoped(scope: { organizations: string[]; people: string[] } | null): void {
    if (!scope) { this.wakeSubscribers(); return; }
    const keys = [...scope.organizations.map(id => `o:${id}`), ...scope.people.map(id => `u:${id}`)];
    if (keys.some(key => this.scopedAt.size >= MAX_SCOPED && !this.scopedAt.has(key))) { this.scopedAt.clear(); this.wakeSubscribers(); return; }
    this.wakeRevision += 1;
    for (const key of keys) this.scopedAt.set(key, this.wakeRevision);
    this.wake([...[...this.subscribers].filter(([, within]) => !within || scope.people.includes(within.user)
      || scope.organizations.some(id => within.organizations.has(id))).map(([wake]) => wake), ...this.authoritySubscribers]);
  }

  /** `spread`: a proof transition. Account streams wake over a few seconds; authority subscribers at once. */
  private wakeSubscribers(authority = true, spread = false): void {
    this.wakeRevision += 1;
    this.everyoneAt = this.wakeRevision;
    if (!spread || !this.spreadMs) { this.wake([...this.subscribers.keys(), ...(authority ? this.authoritySubscribers : [])]); return; }
    for (const wake of this.subscribers.keys()) setTimeout(() => this.wake([wake]), Math.random() * this.spreadMs).unref();
    if (authority) this.wake([...this.authoritySubscribers]);
  }

  private wake(wakes: readonly Wake[]): void {
    for (const wake of wakes) {
      try {
        wake();
      } catch {
        console.error("[security-events] subscriber wake failed");
      }
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.listener.stop();
    this.wakeSubscribers();
  }
}

export function waitForSecurityEventWake(
  broker: PostgresSecurityEventBroker,
  signal: AbortSignal,
  beforeReplay: number,
  maxWaitMs = HEARTBEAT_MS,
  within?: SecurityStreamScope,
  heartbeatMs = HEARTBEAT_MS,
): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsubscribe();
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const unsubscribe = broker.subscribe(finish, "all", within);
    const timer = setTimeout(finish, Math.max(0, Math.min(heartbeatMs, maxWaitMs)));
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted || broker.wokeSince(beforeReplay, within)) finish();
  });
}

export const SECURITY_RESUME_FEATURE = "security-resume-v1";
/** catalog-delivery-v1: ready and every heartbeat state whether this stream's notices are pushed under proof ("proven")
 * or found by its minute reread ("polled"). A desktop trusts catalog hints to settle a lifecycle wait only while proven. */
export const CATALOG_DELIVERY_FEATURE = "catalog-delivery-v1";

/** What the security stream's `ready` announces, on the route and on the account-stream topic alike. */
type SecurityStreamOffers = { accountStreamUrl?: string; iosPushRegistration?: boolean; resume?: boolean; delivery?: boolean;
  /** AUTH_EVENTS_CATALOG_SCOPE: replay with listSecurityEvents' catalogScope. */
  catalogScope?: boolean;
  /** Tests only: the heartbeat (a minute) and, while delivery is proven, the safety read (10 minutes). */
  streamTiming?: { heartbeatMs: number; safetyMs: number } };

function securityStreamReady(broker: PostgresSecurityEventBroker, offers: SecurityStreamOffers) {
  // security-resume-v1: the stream checks the session and replays from the cursor on every open, so a planned renewal
  // needs no snapshot first (AUTH_EVENTS_RESUME).
  const ready = { features: ["catalog-events-v1", ...(offers.accountStreamUrl ? [ACCOUNT_STREAM_FEATURE] : []),
    ...(offers.resume ? [SECURITY_RESUME_FEATURE] : []), ...(offers.delivery ? [CATALOG_DELIVERY_FEATURE] : [])],
    ...(offers.accountStreamUrl ? { accountStreamUrl: offers.accountStreamUrl } : {}) };
  // AUTH_EVENTS_CATALOG_DELIVERY: losing or regaining proof wakes the stream, so its next heartbeat restates it at once.
  const delivery = () => offers.delivery ? { delivery: broker.delivering() ? "proven" : "polled" } : {};
  return {
    delivery,
    ready: (user: AuthedUser, after: number) => ({ cursor: after, ...ready,
      features: offers.iosPushRegistration && user.authentication.clientKind === "ios" ? [...ready.features, IOS_PUSH_FEATURE] : ready.features,
      ...delivery() }),
  };
}

type SecurityReplay = {
  signal: AbortSignal;
  after: number;
  /** The person as last verified, read again for every batch. */
  user(): AuthedUser;
  catalogScope: boolean;
  heartbeatMs: number;
  safetyMs: number;
  /** Each returns whether the stream goes on. */
  event(event: SecurityEventWire): Promise<boolean>;
  heartbeat(): Promise<boolean>;
  revoked(): Promise<void>;
  /** `user`'s token reached its end: whether a newer verification of the same session is now current. */
  tokenEnded(user: AuthedUser): Promise<boolean>;
  /** AUTH_EVENTS_TOPIC_QUIET_RENEWAL: carry on past a token change without a reread when nothing could have changed. */
  quietRenewal?: boolean;
  /** Before each reread: `everyone` when a wake for every subscriber came since the last one. */
  pace?(everyone: boolean): Promise<void>;
  /** Runs one batch's publication and read. */
  read?<T>(work: () => Promise<T>): Promise<T>;
  /** The broker stopped listening: whether it listens again, so the stream goes on. */
  recover?(): Promise<boolean>;
};

/**
 * One account's security events after a cursor, until it is stopped, its token ends without a newer one, its authority
 * is lost or its broker stops listening. Every batch checks the identity and session in the same snapshot as its read,
 * so a stream never outlives its authentication by more than a batch.
 */
async function replaySecurityEvents(pool: pg.Pool, broker: PostgresSecurityEventBroker, run: SecurityReplay):
  Promise<"stopped" | "token_end" | "revoked" | "unhealthy"> {
  let after = run.after, lastRead: number | undefined;
  /** Where the last wait stopped at its token's end, whatever the proof then (the quiet check judges it): what a quiet
   * renewal carries on from. */
  let atEnd: { revision: number; within: SecurityStreamScope | undefined; sessionAt: number; safetyAt: number; user: AuthedUser } | undefined;
  for (;;) {
    if (run.signal.aborted) return "stopped";
    if (lastRead !== undefined && run.pace) await run.pace(broker.wokeEveryoneSince(lastRead));
    if (run.signal.aborted) return "stopped";
    const user = run.user(), expiry = user.authentication.tokenExpiresAt;
    // Token renewal is a clean end or handoff, not a session revocation. Database waits and an idle heartbeat must not
    // carry replay past this deadline.
    const tokenEnd = expiry ? expiry*1000 : Number.POSITIVE_INFINITY;
    const ended = () => run.signal.aborted || Date.now() >= tokenEnd-TOKEN_END_MARGIN_MS;
    const atTokenEnd = async () => !run.signal.aborted && await run.tokenEnded(user);
    if (ended()) { if (await atTokenEnd()) continue; return run.signal.aborted ? "stopped" : "token_end"; }
    /** Waits from `revision` until a reread is due, or "stopped". At its token's end it notes where it was, so a quiet
     * renewal can carry on from there. */
    const waitForChange = async (revision: number, scope: SecurityStreamScope | undefined, sessionAt: number, safetyAt: number):
      Promise<"stopped" | "read"> => {
      for (;;) {
        const proven = broker.delivering();
        await waitForSecurityEventWake(broker, run.signal, revision,
          Math.min(tokenEnd-TOKEN_END_MARGIN_MS, sessionAt, proven ? safetyAt : Number.POSITIVE_INFINITY) - Date.now(), scope, run.heartbeatMs);
        if (ended()) {
          if (!run.signal.aborted) atEnd = { revision, within: scope, sessionAt, safetyAt, user };
          return "read";
        }
        if (!await run.heartbeat()) return "stopped";
        if (!proven || !broker.delivering() || broker.wokeSince(revision, scope) || Date.now() >= Math.min(sessionAt, safetyAt)) return "read";
      }
    };
    // The socket verified a newer token for the same person and session (reauth-v1 and renew-v1 replace its user for
    // nothing else; the check still requires both). With delivery proven now and no wake for this stream's scope since
    // the last read (losing and regaining proof wakes everyone), every change that read could see would have woken it:
    // the stream waits on from that read, by its revision and deadlines, instead of reading again. The revision also
    // catches a wake that lands after this check.
    const quiet = atEnd; atEnd = undefined;
    if (quiet && run.quietRenewal && user !== quiet.user && user.id === quiet.user.id
      && user.authentication.sessionId === quiet.user.authentication.sessionId && broker.healthy() && broker.delivering()
      && !broker.wokeSince(quiet.revision, quiet.within)) {
      if (await waitForChange(quiet.revision, quiet.within, quiet.sessionAt, quiet.safetyAt) === "stopped") return "stopped";
      continue;
    }
    const beforeReplay = broker.revision();
    lastRead = beforeReplay;
    let authorityLive=true, within: SecurityStreamScope | undefined, sessionWait = Number.POSITIVE_INFINITY;
    const batch = async () => {
      const read = await readSecurityEventBatch(pool, user, after, { catalogScope: run.catalogScope, ended });
      if ("ended" in read) return { published: read.published, events: [] as SecurityEventWire[] };
      authorityLive = read.live;
      within = { organizations: new Set(read.organizations), user: user.id };
      // Only a positive time left caps the wait: otherwise the database has already judged the session.
      sessionWait = read.sessionLeftMs !== null && read.sessionLeftMs > 0 ? read.sessionLeftMs : Number.POSITIVE_INFINITY;
      return { published: read.published, events: read.events };
    };
    const { published, events } = await (run.read ? run.read(batch) : batch());
    if (ended()) continue;
    // The database clock may judge a token that this one still holds as expired: that is its end, not a revocation.
    if (!authorityLive && Date.now() >= tokenEnd-TOKEN_END_SKEW_MS) {
      if (await atTokenEnd()) continue;
      return run.signal.aborted ? "stopped" : "token_end";
    }
    for (const event of events) {
      if (ended()) break;
      if (!await run.event(event)) return "stopped";
      after = event.sequence;
    }
    // Events read but not sent before the token's end: the next verification reads them again, never a quiet renewal.
    if (ended()) continue;
    if (!authorityLive) {
      if (!events.some(event=>event.kind==='session.revoked'||event.kind==='account.revoked')) await run.revoked();
      return "revoked";
    }
    if (events.length === EVENT_PAGE_SIZE || published === PUBLICATION_LIMIT) continue;
    if (!broker.healthy()) {
      if (run.recover && await run.recover()) continue;
      return run.signal.aborted ? "stopped" : "unhealthy";
    }
    // Catalog notices of other organizations do not wake this stream, so it waits at most until the provider
    // session ends; a shortened session, joining or leaving an organization wake it through its scope channel.
    // While delivery is proven (AUTH_EVENTS_PUSH) it keeps its minute heartbeat without rereading, until a wake
    // (a notice, or proof lost or regained), the session's end or the safety read; otherwise it rereads each minute.
    const sessionAt = Date.now() + sessionWait, safetyAt = Date.now() + run.safetyMs;
    if (await waitForChange(beforeReplay, within, sessionAt, safetyAt) === "stopped") return "stopped";
  }
}

export function createSecurityEventRoutes(
  pool: pg.Pool,
  broker: PostgresSecurityEventBroker,
  offers: SecurityStreamOffers & {
    /** topics-v1 (CLOUD_V2_ACCOUNT_STREAM_TOPICS): the snapshot names the account stream, so a desktop can open it before
     * (or instead of) this route's stream; the socket's own `ready` says which topics it serves. */
    topics?: boolean } = {},
): Hono {
  const heartbeatMs = offers.streamTiming?.heartbeatMs ?? HEARTBEAT_MS, safetyMs = offers.streamTiming?.safetyMs ?? SAFETY_READ_MS;
  const app = new Hono();
  const { ready, delivery } = securityStreamReady(broker, offers);
  const snapshotOffer = offers.topics && offers.accountStreamUrl
    ? { accountStreamUrl: offers.accountStreamUrl, accountStreamFeatures: [ACCOUNT_STREAM_TOPICS_FEATURE] } : {};
  app.get("/v1/auth/snapshot", async (c) =>
    c.json({ ...await getSecuritySnapshot(pool, c.get("user")), ...snapshotOffer }),
  );
  app.get("/v1/auth/events", async (c) => {
    const user = c.get("user");
    const after = cursor(
      c.req.query("after") ?? c.req.header("last-event-id") ?? null,
    );
    await broker.start();
    return streamSSE(c, async (stream) => {
      const controller = new AbortController();
      stream.onAbort(() => controller.abort());
      const signal = AbortSignal.any([controller.signal, c.req.raw.signal]);
      try {
        await stream.writeSSE({ event: "ready", data: JSON.stringify(ready(user, after)), retry: 3_000 });
        await replaySecurityEvents(pool, broker, { signal, after, user: () => user, catalogScope: offers.catalogScope === true, heartbeatMs, safetyMs,
          event: async event => { await stream.writeSSE({ id: String(event.sequence), event: event.kind, data: JSON.stringify(event) }); return true; },
          heartbeat: async () => { await stream.writeSSE({ event: "heartbeat", data: JSON.stringify(delivery()) }); return true; },
          revoked: () => stream.writeSSE({event:'session.revoked',data:JSON.stringify({reason:'authentication_changed'})}),
          // The route's stream ends with its token: the client reconnects with the next one.
          tokenEnded: async () => false });
      } finally { controller.abort(); }
    });
  });
  return app;
}

/** How often a topic whose token reached its end looks for the socket's newer verification. */
const TOKEN_HANDOFF_POLL_MS = 1_000;
/** AUTH_EVENTS_TOPIC on one replica: replays running at once (the realtime pool has 6 connections), how far a wake for
 * every topic spreads their rereads, and the backoff of a replay that could not get a connection. */
const TOPIC_REPLAYS = { concurrency: 2, spreadMs: 2_000, retryFirstMs: 250, retryMaxMs: 10_000, failures: 3, recoveries: 3, startMs: 5_000 };

/** Resolves after `ms`, or at once when `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener("abort", done, { once: true });
  });
}

/** At most `limit` replays at once; the rest wait their turn in order. */
class ReplayGate {
  private active = 0;
  private peak = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly limit: number) {}
  async acquire(): Promise<void> {
    if (this.active >= this.limit) await new Promise<void>(resolve => this.waiting.push(resolve));
    else this.active++;
    this.peak = Math.max(this.peak, this.active);
  }
  release(): void {
    const next = this.waiting.shift();
    if (next) next(); else this.active--;
  }
  census(): { active: number; peak: number; waiting: number } { return { active: this.active, peak: this.peak, waiting: this.waiting.length }; }
}

/**
 * AUTH_EVENTS_TOPIC: the `/v1/auth/events` stream as the account stream's `security` topic. The same replay, ready and
 * heartbeats; an event's offset is its sequence, which the client resubscribes after. Each batch checks the socket's
 * current verification, so a reauthenticated socket replays on with its new token, from where it was, with no gap;
 * at a token's end without one it waits for the socket's renewal or its close. A lost session sends `session.revoked`
 * and ends `revoked`.
 *
 * Every topic of a replica shares its pool, so a wake for all of them must not become a burst: their replays run a few
 * at a time, a wake for every topic spreads their rereads, a replay that cannot get a connection waits and tries again
 * rather than ending, and a broker that stops listening is started again in place. Only a broker that will not listen
 * again ends the topic `signals_unhealthy`, and a replay that keeps failing for another reason ends it `unavailable`.
 */
export function createSecurityEventTopic(pool: pg.Pool, broker: PostgresSecurityEventBroker,
  offers: SecurityStreamOffers & { /** AUTH_EVENTS_TOPIC_QUIET_RENEWAL. */ quietRenewal?: boolean;
    /** Tests only. */ replays?: Partial<typeof TOPIC_REPLAYS> } = {}):
  AccountStreamTopic<{ topic: "security"; afterOffset?: number | undefined }> & { replays(): { active: number; peak: number; waiting: number } } {
  const heartbeatMs = offers.streamTiming?.heartbeatMs ?? HEARTBEAT_MS, safetyMs = offers.streamTiming?.safetyMs ?? SAFETY_READ_MS;
  const limits = { ...TOPIC_REPLAYS, ...offers.replays };
  const gate = new ReplayGate(limits.concurrency);
  const { ready, delivery } = securityStreamReady(broker, offers);
  return {
    replays: () => gate.census(),
    async open(request, sink) {
      await broker.start();
      if (!broker.healthy()) return { ended: "signals_unhealthy" };
      const controller = new AbortController(), signal = controller.signal, after = request.afterOffset ?? 0;
      const live = async () => !signal.aborted;
      const read = async <T>(work: () => Promise<T>): Promise<T> => {
        for (let attempt = 0, failures = 0; ; attempt++) {
          await gate.acquire();
          try {
            if (signal.aborted) throw new Error("stopped");
            return await work();
          } catch (error) {
            // No connection now is the pool's queue, not this topic's fault: it waits its turn again, however long.
            const waiting = error instanceof DatabaseAcquireTimeoutError || error instanceof DatabaseAcquireUnavailableError;
            if (signal.aborted || !waiting && ++failures >= limits.failures) throw error;
          } finally { gate.release(); }
          const ceiling = Math.min(limits.retryMaxMs, limits.retryFirstMs * 2 ** Math.min(attempt, 10));
          await pause(ceiling / 2 + Math.random() * ceiling / 2, signal);
        }
      };
      void replaySecurityEvents(pool, broker, { signal, after, user: () => sink.user(), catalogScope: offers.catalogScope === true, heartbeatMs, safetyMs,
        ...(offers.quietRenewal ? { quietRenewal: true } : {}),
        event: async event => { sink.message(event.kind, event, event.sequence); return live(); },
        heartbeat: async () => { sink.message("heartbeat", delivery()); return live(); },
        revoked: async () => { sink.message("session.revoked", { reason: "authentication_changed" }); },
        tokenEnded: previous => new Promise(resolve => {
          const check = () => {
            if (signal.aborted || sink.user() !== previous) { clearInterval(timer); signal.removeEventListener("abort", check); resolve(!signal.aborted); }
          };
          const timer = setInterval(check, TOKEN_HANDOFF_POLL_MS);
          timer.unref?.();
          signal.addEventListener("abort", check, { once: true });
          check();
        }),
        pace: async everyone => { if (everyone) await pause(Math.random() * limits.spreadMs, signal); },
        read,
        recover: async () => {
          for (let attempt = 0; attempt < limits.recoveries && !signal.aborted; attempt++) {
            await pause(Math.random() * limits.spreadMs * 2 ** attempt, signal);
            await Promise.race([broker.start().catch(() => {}), pause(limits.startMs, signal)]);
            if (broker.healthy()) return true;
          }
          return false;
        } }).then(outcome => {
        if (signal.aborted) return;
        if (outcome === "revoked") sink.end("revoked");
        else if (outcome === "unhealthy") sink.end("signals_unhealthy");
        else sink.end("unavailable");
      }, () => { if (!signal.aborted) sink.end("unavailable"); });
      return { ready: ready(sink.user(), after), stop: () => controller.abort() };
    },
  };
}
