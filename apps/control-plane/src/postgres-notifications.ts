import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { PROTOCOL_DATABASE_CONTEXT } from "./db-context.js";
import { withSystemStatement } from "./db.js";
import { sql, SqlFragment } from "./sql-fragment.js";

// A continuously held LISTEN session is not an idle query-pool connection.
// PlanetScale requires replacement within 24h; keep an hour of headroom rather
// than interrupting every subscriber at the query pool's ten-minute limit.
const NOTIFICATION_CONNECTION_LIFETIME_MS = 23 * 60 * 60_000;

/** The private channel a listener pool's delivery proof travels on. */
export const DELIVERY_PROOF_CHANNEL = "zeros_listen_delivery_proof";
export const DELIVERY_PROOF_INTERVAL_MS = 15_000;

/** A scalar the beat also selects, in the same statement, for a consumer that checks the database each beat. */
export type DeliveryProofCheck = { query: SqlFragment; result: (value: unknown) => void; failed?: () => void };

/** Opt-in proof that the LISTEN session hears, not only that its socket is up. Each listener pool sends one beat per
 * interval, shared by every subscriber that opts in: a nonce pg_notify sent through `pool` (a query pool). Such a
 * subscription is healthy only while its own beat arrived within two intervals. Losing proof calls onDisconnect, and
 * proof arriving (at connect, or after a lapse) calls onReady, so a consumer replays what it may have missed. */
export type DeliveryProof = { pool: pg.Pool; intervalMs?: number; check?: DeliveryProofCheck };

type Options = {
  channels: readonly string[];
  deliveryProof?: DeliveryProof;
  onNotification: (notification: pg.Notification) => void;
  onReady?: () => void;
  onDisconnect?: () => void;
  onUnavailable?: () => void;
  /** Security streams must reconnect explicitly after a gap. Durable queue
   * consumers instead re-read their work after every successful LISTEN. */
  reconnect?: boolean;
};

export interface PostgresNotificationSubscription {
  start(): Promise<void>;
  /** Listening and, with deliveryProof, proven within two intervals. */
  healthy(): boolean;
  /** The LISTEN session is up, proven or not. Equal to healthy() without deliveryProof. */
  listening(): boolean;
  stop(): Promise<void>;
}

const listeners = new WeakMap<pg.Pool, SharedListener>();

/** All consumers of one dedicated pool share one disposable LISTEN session.
 * Only static SQL identifiers are accepted; payload validation and durable
 * replay belong to each consumer. Constructing a subscription is lazy. */
export function postgresNotificationSubscription(
  pool: pg.Pool,
  options: Options,
): PostgresNotificationSubscription {
  const channels = [...new Set(options.channels)];
  if (!channels.length || channels.some(channel => !/^[a-z_][a-z0-9_]{0,62}$/.test(channel))) {
    throw new Error("invalid_database_notification_channel");
  }
  let listener = listeners.get(pool);
  if (!listener) {
    listener = new SharedListener(pool);
    listeners.set(pool, listener);
  }
  if (options.deliveryProof && !channels.includes(DELIVERY_PROOF_CHANNEL)) channels.push(DELIVERY_PROOF_CHANNEL);
  return new Subscription(listener, { ...options, channels });
}

// A bad wake callback must not prevent another queue from observing its hint.
function invoke(callback: (() => void) | undefined): void {
  try { callback?.(); }
  catch { console.warn("[database] notification consumer callback failed"); }
}

class Subscription implements PostgresNotificationSubscription {
  ready = false;
  /** deliveryProof: onReady has been called for the current proof. */
  private proven = false;
  private stopped = false;
  private stopping: Promise<void> | undefined;
  private pending: { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void } | undefined;

  constructor(private readonly listener: SharedListener, readonly options: Options) {}

  start(): Promise<void> {
    if (this.stopped || this.ready) return Promise.resolve();
    if (this.pending) return this.pending.promise;
    let resolve!: () => void, reject!: (error: unknown) => void;
    const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    this.pending = { promise, resolve, reject };
    this.listener.add(this);
    return promise;
  }

  listening(): boolean { return this.ready && !this.stopped; }

  healthy(): boolean {
    return this.listening() && (!this.options.deliveryProof || this.proven && this.listener.proofFresh());
  }

  connected(): void {
    if (this.stopped || this.ready) return;
    this.ready = true;
    this.pending?.resolve();
    this.pending = undefined;
    // With deliveryProof, onReady waits for the proof: at once if this session is already proven.
    if (!this.options.deliveryProof) invoke(this.options.onReady);
    else this.proofArrived();
  }

  proofArrived(): void {
    if (!this.options.deliveryProof || !this.listening() || this.proven || !this.listener.proofFresh()) return;
    this.proven = true;
    invoke(this.options.onReady);
  }

  proofLapsed(): void {
    if (!this.proven) return;
    this.proven = false;
    invoke(this.options.onDisconnect);
  }

  disconnected(error: unknown): void {
    this.ready = false;
    this.proven = false;
    this.pending?.reject(error);
    this.pending = undefined;
    invoke(this.options.onDisconnect);
    invoke(this.options.onUnavailable);
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopped = true;
    this.ready = false;
    this.proven = false;
    this.pending?.resolve();
    this.pending = undefined;
    this.stopping = this.listener.remove(this);
    return this.stopping;
  }
}

type Session = {
  client: pg.PoolClient;
  channels: Set<string>;
  disposed: boolean;
  announced: boolean;
  /** deliveryProof: when this session last heard its pool's beat. */
  heardAt?: number | undefined;
  /** deliveryProof: when the earliest beat sent since this session last heard one was sent. */
  unheardSince?: number | undefined;
  dispose: (error?: unknown) => void;
  retirement?: NodeJS.Timeout;
};

class SharedListener {
  private readonly subscriptions = new Set<Subscription>();
  private session: Session | undefined;
  private syncing: Promise<void> | undefined;
  private retry: NodeJS.Timeout | undefined;
  private retryMs = 1_000;
  private recovering = false;
  // deliveryProof: one nonce and one beat for this pool's session, whichever subscribers opt in.
  private readonly nonce = randomUUID();
  private proofAt: number | undefined;
  private proofIntervalMs = 0;
  private beatTimer: NodeJS.Timeout | undefined;
  private lapseTimer: NodeJS.Timeout | undefined;
  private beating = false;
  // The beat is the process's own work: never a request's cost or lock scope, whichever start() first asked for it.
  private readonly proofScope = new AsyncResource("zeros.deliveryProof");

  constructor(private readonly pool: pg.Pool) {}

  private provers(): Subscription[] { return [...this.subscriptions].filter(subscription => subscription.options.deliveryProof); }

  proofFresh(): boolean {
    return this.proofAt !== undefined && performance.now() - this.proofAt <= 2 * this.proofIntervalMs;
  }

  /** Runs the beat at the shortest interval any subscriber asks for, and only while one does. */
  private scheduleProof(): void {
    const provers = this.provers();
    const interval = provers.length ? Math.min(...provers.map(subscription => subscription.options.deliveryProof!.intervalMs ?? DELIVERY_PROOF_INTERVAL_MS)) : 0;
    if (interval === this.proofIntervalMs && (interval === 0) === !this.beatTimer) return;
    clearInterval(this.beatTimer);
    this.beatTimer = undefined;
    this.proofIntervalMs = interval;
    if (!interval) { clearTimeout(this.lapseTimer); this.lapseTimer = undefined; this.proofAt = undefined; return; }
    this.beatTimer = this.proofScope.runInAsyncScope(() => setInterval(() => void this.beat(), interval));
    this.beatTimer.unref();
    this.beatNow();
  }

  private beatNow(): void { this.proofScope.runInAsyncScope(() => void this.beat()); }

  private async beat(): Promise<void> {
    const provers = this.provers(), session = this.session;
    if (this.beating || !provers.length || !session || !session.channels.has(DELIVERY_PROOF_CHANNEL)) return;
    // Deaf with the socket up: a session that once heard, and has missed beats that were sent for at least an interval,
    // is replaced, so its LISTEN is issued again. One that never heard is not, so a misconfigured pool cannot loop.
    if (session.heardAt !== undefined && !this.proofFresh() && session.unheardSince !== undefined
      && performance.now() - session.unheardSince >= this.proofIntervalMs) {
      this.logStatus("[database] notification listener stopped hearing its delivery proof; reconnecting");
      session.dispose();
      return;
    }
    this.beating = true;
    const sentAt = performance.now();
    const checks = provers.flatMap(subscription => subscription.options.deliveryProof!.check ?? []);
    // Each check is one more column of the beat's single statement: c0, c1, ...
    const columns = checks.reduce((all, check, index) =>
      sql`${all}, (${check.query}) AS c${SqlFragment.integer(index, 0, 1_000)}`, sql``);
    try {
      const row = (await withSystemStatement<Record<string, unknown>>(provers[0]!.options.deliveryProof!.pool,
        sql`SELECT pg_notify(${SqlFragment.text(DELIVERY_PROOF_CHANNEL, /^[a-z_]+$/)}, ${SqlFragment.text(this.nonce, /^[0-9a-f-]{36}$/)}) IS NULL AS sent${columns}`)).rows[0]!;
      // Its notice may arrive before this result does; only a beat not yet heard counts against the session.
      if (this.session === session && session.unheardSince === undefined && !(session.heardAt !== undefined && session.heardAt >= sentAt)) {
        session.unheardSince = sentAt;
      }
      checks.forEach((check, index) => invoke(() => check.result(row[`c${index}`])));
    } catch {
      for (const check of checks) invoke(check.failed);
    } finally { this.beating = false; }
  }

  private proofReceived(session: Session): void {
    this.proofAt = session.heardAt = performance.now();
    session.unheardSince = undefined;
    clearTimeout(this.lapseTimer);
    this.lapseTimer = setTimeout(() => this.proofLost(), 2 * this.proofIntervalMs + 1);
    this.lapseTimer.unref();
    for (const subscription of [...this.subscriptions]) subscription.proofArrived();
  }

  private proofLost(): void {
    clearTimeout(this.lapseTimer);
    this.lapseTimer = undefined;
    if (this.proofFresh()) return;
    for (const subscription of [...this.subscriptions]) subscription.proofLapsed();
  }

  add(subscription: Subscription): void {
    this.subscriptions.add(subscription);
    if (subscription.options.deliveryProof) this.scheduleProof();
    // An explicit security-stream reconnect must not wait behind a worker's
    // backoff. Concurrent starts still share the same in-flight acquisition.
    clearTimeout(this.retry);
    this.retry = undefined;
    this.sync();
  }

  async remove(subscription: Subscription): Promise<void> {
    this.subscriptions.delete(subscription);
    if (subscription.options.deliveryProof) this.scheduleProof();
    if (this.subscriptions.size) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.session?.dispose();
    // A late acquisition must be discarded before the owning pool is ended.
    await this.syncing;
  }

  private reconnect(): void {
    if (!this.subscriptions.size || this.retry || this.syncing) return;
    this.retry = setTimeout(() => { this.retry = undefined; this.sync(); }, this.retryMs);
    this.retry.unref();
    this.retryMs = Math.min(30_000, this.retryMs * 2);
  }

  private failed(error: unknown): void {
    if (this.subscriptions.size) this.recovering = true;
    for (const subscription of [...this.subscriptions]) {
      if (subscription.options.reconnect === false) this.subscriptions.delete(subscription);
      subscription.disconnected(error);
    }
  }

  private sync(): void {
    if (this.syncing || this.retry || !this.subscriptions.size) return;
    // Coalesce consumers started together before acquiring or issuing LISTEN.
    this.syncing = Promise.resolve().then(() => this.synchronize()).catch(error => {
      if (this.session) this.session.dispose(error);
      else this.failed(error);
    }).finally(() => {
      this.syncing = undefined;
      if (!this.session) this.reconnect();
      else if ([...this.subscriptions].some(subscription => !subscription.ready)) this.sync();
    });
  }

  private async acquire(): Promise<Session | undefined> {
    const client = await this.pool.connect();
    if (!this.subscriptions.size) { client.release(true); return; }
    const session: Session = { client, channels: new Set(), disposed: false, announced: false, dispose: () => {} };
    const notify = (notice: pg.Notification) => {
      if (session.disposed) return;
      if (notice.channel === DELIVERY_PROOF_CHANNEL) {
        // Another process's (or listener pool's) beat proves nothing about this session.
        if (notice.payload === this.nonce) this.proofReceived(session);
        return;
      }
      for (const subscription of [...this.subscriptions]) {
        // Hints still flow while unproven: proof only decides whether their absence can be trusted.
        if (subscription.listening() && subscription.options.channels.includes(notice.channel)) {
          invoke(() => subscription.options.onNotification(notice));
        }
      }
    };
    session.dispose = (error = new Error("database_notification_listener_unavailable")) => {
      if (session.disposed) return;
      session.disposed = true;
      clearTimeout(session.retirement);
      client.removeListener("notification", notify);
      if (this.session === session) this.session = undefined;
      // A new session must prove itself: its LISTEN is not the one the last beat reached.
      this.proofAt = undefined;
      clearTimeout(this.lapseTimer);
      this.lapseTimer = undefined;
      // Retain idempotent error/end handlers through socket teardown. Never
      // return a connection with session-scoped LISTEN state to a query pool.
      client.release(true);
      this.failed(error);
      this.reconnect();
    };
    this.session = session;
    client.on("notification", notify);
    client.on("error", session.dispose);
    client.on("end", session.dispose);
    return session;
  }

  private async synchronize(): Promise<void> {
    const session = this.session ?? await this.acquire();
    if (!session) return;
    while (!session.disposed) {
      const channels = [...new Set([...this.subscriptions].flatMap(subscription => subscription.options.channels))];
      const missing = channels.filter(channel => !session.channels.has(channel));
      if (missing.length) {
        try {
          await session.client.query(`BEGIN; ${PROTOCOL_DATABASE_CONTEXT}; ${missing.map(channel => `LISTEN ${channel}`).join("; ")}; COMMIT`);
        } catch (error) {
          // Initial callers retain the driver's failure, while diagnostics
          // remain closed strings and automatic retries stay payload-free.
          session.dispose(error);
          return;
        }
        if (session.disposed) return;
        for (const channel of missing) session.channels.add(channel);
      }
      this.retryMs = 1_000;
      if (!session.retirement) {
        session.retirement = setTimeout(() => {
          if (session.disposed) return;
          this.logStatus("[database] notification listener rotating at lifetime limit");
          session.dispose();
        }, NOTIFICATION_CONNECTION_LIFETIME_MS);
        session.retirement.unref();
      }
      for (const subscription of [...this.subscriptions]) {
        if (subscription.options.channels.every(channel => session.channels.has(channel))) subscription.connected();
      }
      // Prove a newly listening session at once rather than at the next interval.
      if (!this.proofFresh() && session.channels.has(DELIVERY_PROOF_CHANNEL)) this.beatNow();
      if ([...this.subscriptions].every(subscription => subscription.ready)) {
        if (!session.disposed && !session.announced && this.subscriptions.size) {
          session.announced = true;
          this.logStatus(this.recovering
            ? "[database] notification listener restored"
            : "[database] notification listener ready");
          this.recovering = false;
        }
        return;
      }
    }
  }

  private logStatus(message: string): void {
    try { console.info(message); } catch { /* Observability cannot break listening. */ }
  }
}
