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

/** Each listener beats on a channel of its own, so a beat reaches only the session that sent it. */
export const DELIVERY_PROOF_CHANNEL_PREFIX = "zeros_listen_proof_";
export const DELIVERY_PROOF_INTERVAL_MS = 10_000;
/** Proof holds for this many intervals after the heard beat was sent, so one dropped or slow beat never lapses it. */
export const DELIVERY_PROOF_WINDOW_INTERVALS = 3;
const DELIVERY_PROOF_TIMEOUT_MS = 4_000;
const DELIVERY_PROOF_RETRY_MS = 1_500;
/** A deaf session is replaced at once; a later one no sooner than 1, 2, 4 … 10 minutes after the previous replacement,
 * until proof has held for 10 minutes. */
const DEAF_BACKOFF_MIN_MS = 60_000;
const DEAF_BACKOFF_MAX_MS = 10 * 60_000;
// The beat is the process's own work: never a request's cost or a lock's scope, whichever caller first built a listener.
const proofScope = new AsyncResource("zeros.deliveryProof");

/** A scalar read once per proof window, in a statement of its own, for a consumer that checks the database. */
export type DeliveryProofCheck = { query: SqlFragment; result: (value: unknown) => void; failed?: () => void };

/** Opt-in proof that the LISTEN session hears, not only that its socket is up. Each listener pool sends one beat per
 * interval, shared by every subscriber that opts in: a numbered pg_notify through `pool`, one query pool per listener.
 * Such a subscription is healthy only while a beat sent after its own LISTEN was heard, and the latest heard beat was
 * sent within the window. Losing proof calls onDisconnect; proof arriving (at connect or after a lapse) calls onReady,
 * so a consumer replays what it may have missed. `heard` counts every beat heard. */
export type DeliveryProof = { pool: pg.Pool; intervalMs?: number; check?: DeliveryProofCheck; heard?: () => void };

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
  /** Listening and, with deliveryProof, proven within the window. */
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
  if (options.deliveryProof) {
    // One beat proves the session for every subscriber, so they must agree on where it is sent.
    if (listener.proofPool && listener.proofPool !== options.deliveryProof.pool) throw new Error("delivery_proof_pool_mismatch");
    listener.proofPool = options.deliveryProof.pool;
    channels.push(listener.proofChannel);
  }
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
  proven = false;
  /** deliveryProof: only a beat numbered at least this, sent after this subscription's LISTEN took effect, proves it. */
  private proofFrom = Infinity;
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
    // With deliveryProof, onReady waits for a beat sent after this LISTEN took effect.
    if (!this.options.deliveryProof) invoke(this.options.onReady);
    else this.proofFrom = this.listener.nextBeat();
  }

  proofHeard(beat: number): void {
    if (!this.options.deliveryProof || !this.listening() || beat < this.proofFrom) return;
    invoke(this.options.deliveryProof.heard);
    if (this.proven || !this.listener.proofFresh()) return;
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
    this.proofFrom = Infinity;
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
  /** deliveryProof: the highest beat this session heard. */
  heardBeat: number;
  /** deliveryProof: the earliest committed beat this session has not heard, and when its commit returned. */
  unheard?: { beat: number; at: number } | undefined;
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
  // deliveryProof: one channel, one numbered beat and one query pool for this listener, whichever subscribers opt in.
  readonly proofChannel = `${DELIVERY_PROOF_CHANNEL_PREFIX}${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  proofPool: pg.Pool | undefined;
  private beats = 0;
  private readonly sent = new Map<number, number>();
  private proofAt: number | undefined;
  private provenSince: number | undefined;
  private proofIntervalMs = 0;
  private beatTimer: NodeJS.Timeout | undefined;
  private lapseTimer: NodeJS.Timeout | undefined;
  private beatRetry: NodeJS.Timeout | undefined;
  private beating = false;
  /** A beat was asked for while one was in flight: send it once that one ends. */
  private beatWanted = false;
  private checking = false;
  private checkedAt = -Infinity;
  private deafBackoffMs = 0;
  private deafNotBefore = 0;
  private deafWarned = false;

  constructor(private readonly pool: pg.Pool) {}

  private provers(): Subscription[] { return [...this.subscriptions].filter(subscription => subscription.options.deliveryProof); }

  private windowMs(): number { return DELIVERY_PROOF_WINDOW_INTERVALS * this.proofIntervalMs; }

  /** The number the next beat will carry. */
  nextBeat(): number { return this.beats + 1; }

  proofFresh(): boolean {
    return this.proofAt !== undefined && performance.now() - this.proofAt <= this.windowMs();
  }

  /** Runs the beat at the shortest interval any subscriber asks for, and only while one does. */
  private scheduleProof(): void {
    const provers = this.provers();
    const interval = provers.length ? Math.min(...provers.map(subscription => subscription.options.deliveryProof!.intervalMs ?? DELIVERY_PROOF_INTERVAL_MS)) : 0;
    if (interval === this.proofIntervalMs && (interval === 0) === !this.beatTimer) return;
    clearInterval(this.beatTimer);
    this.beatTimer = undefined;
    this.proofIntervalMs = interval;
    if (!interval) {
      clearTimeout(this.lapseTimer);
      clearTimeout(this.beatRetry);
      this.lapseTimer = this.beatRetry = undefined;
      this.proofAt = this.provenSince = undefined;
      return;
    }
    this.beatTimer = proofScope.runInAsyncScope(() => setInterval(() => void this.beat(), interval));
    this.beatTimer.unref();
    this.armLapse();
    this.beatNow();
  }

  private beatNow(): void { proofScope.runInAsyncScope(() => void this.beat()); }

  private async beat(retry = false): Promise<void> {
    const session = this.session, pool = this.proofPool;
    if (this.beating) { this.beatWanted = true; return; }
    if (!this.provers().length || !pool || !session || session.disposed || !session.channels.has(this.proofChannel)) return;
    if (this.replaceDeaf(session)) return;
    this.beating = true;
    const beat = ++this.beats;
    this.sent.set(beat, performance.now());
    this.sent.delete(beat - 64);
    try {
      await withSystemStatement(pool, sql`SELECT pg_notify(${SqlFragment.text(this.proofChannel, /^zeros_listen_proof_[0-9a-f]{16}$/)},
        ${SqlFragment.text(String(beat), /^[0-9]{1,15}$/)}) IS NULL AS sent`, { timeoutMs: DELIVERY_PROOF_TIMEOUT_MS });
      // Its notice may arrive before this result does; only a committed beat not yet heard counts against the session.
      if (this.session === session && beat > session.heardBeat && !session.unheard) session.unheard = { beat, at: performance.now() };
    } catch {
      // One retry: a single refused or slow acquisition must not cost a beat.
      if (!retry && this.provers().length) {
        clearTimeout(this.beatRetry);
        this.beatRetry = proofScope.runInAsyncScope(() => setTimeout(() => { this.beatRetry = undefined; void this.beat(true); }, DELIVERY_PROOF_RETRY_MS));
        this.beatRetry.unref();
      }
    } finally { this.beating = false; }
    if (this.beatWanted) { this.beatWanted = false; this.beatNow(); }
    await this.check();
  }

  /** Every check once per window, in its own statement: a failing check costs no subscriber its proof. */
  private async check(): Promise<void> {
    const checks = this.provers().flatMap(subscription => subscription.options.deliveryProof!.check ?? []), pool = this.proofPool;
    if (!checks.length || !pool || this.checking || performance.now() - this.checkedAt < this.windowMs()) return;
    this.checking = true;
    this.checkedAt = performance.now();
    const columns = checks.map((check, index) => sql`(${check.query}) AS c${SqlFragment.integer(index, 0, 1_000)}`);
    try {
      const row = (await withSystemStatement<Record<string, unknown>>(pool, sql`SELECT ${SqlFragment.list(columns)}`,
        { timeoutMs: DELIVERY_PROOF_TIMEOUT_MS })).rows[0]!;
      checks.forEach((check, index) => invoke(() => check.result(row[`c${index}`])));
    } catch {
      for (const check of checks) invoke(check.failed);
    } finally { this.checking = false; }
  }

  /** Deaf with its socket up: a beat committed a window ago and none heard since, whether or not the session ever
   * heard one. Replacing it reissues every LISTEN; repeated replacements back off. */
  private replaceDeaf(session: Session): boolean {
    const now = performance.now();
    if (!session.unheard || now - session.unheard.at < this.windowMs() || now < this.deafNotBefore) return false;
    if (!this.deafWarned) {
      this.deafWarned = true;
      try { console.warn("[database] notification listener is not hearing its delivery proof; replacing its session"); } catch { /* ignored */ }
    }
    this.deafBackoffMs = this.deafBackoffMs ? Math.min(2 * this.deafBackoffMs, DEAF_BACKOFF_MAX_MS) : DEAF_BACKOFF_MIN_MS;
    this.deafNotBefore = now + this.deafBackoffMs;
    session.dispose();
    return true;
  }

  private proofHeard(session: Session, payload: string | undefined): void {
    const beat = Number(payload), sentAt = Number.isSafeInteger(beat) ? this.sent.get(beat) : undefined;
    if (sentAt === undefined) return;
    session.heardBeat = Math.max(session.heardBeat, beat);
    if (session.unheard && session.unheard.beat <= beat) session.unheard = undefined;
    const now = performance.now();
    if (!this.proofFresh()) this.provenSince = now;
    else if (this.provenSince !== undefined && now - this.provenSince >= DEAF_BACKOFF_MAX_MS) {
      this.deafBackoffMs = this.deafNotBefore = 0;
      this.deafWarned = false;
    }
    // Measured from when the heard beat was sent: everything committed before it was delivered.
    this.proofAt = Math.max(this.proofAt ?? -Infinity, sentAt);
    this.armLapse();
    for (const subscription of [...this.subscriptions]) subscription.proofHeard(beat);
  }

  private armLapse(): void {
    clearTimeout(this.lapseTimer);
    this.lapseTimer = undefined;
    if (this.proofAt === undefined || !this.proofIntervalMs) return;
    this.lapseTimer = setTimeout(() => this.proofLost(), Math.max(0, this.proofAt + this.windowMs() - performance.now()) + 1);
    this.lapseTimer.unref();
  }

  private proofLost(): void {
    this.lapseTimer = undefined;
    if (this.proofFresh()) { this.armLapse(); return; }
    this.provenSince = undefined;
    for (const subscription of [...this.subscriptions]) subscription.proofLapsed();
  }

  add(subscription: Subscription): void {
    this.subscriptions.add(subscription);
    // A new check is due at the next beat, not a window after another subscriber's.
    if (subscription.options.deliveryProof?.check) this.checkedAt = -Infinity;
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
    let dropped = false;
    for (const subscription of [...this.subscriptions]) {
      if (subscription.options.reconnect === false) {
        this.subscriptions.delete(subscription);
        dropped ||= subscription.options.deliveryProof !== undefined;
      }
      subscription.disconnected(error);
    }
    if (dropped) this.scheduleProof();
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
    const session: Session = { client, channels: new Set(), disposed: false, announced: false, heardBeat: 0, dispose: () => {} };
    const notify = (notice: pg.Notification) => {
      if (session.disposed) return;
      if (notice.channel === this.proofChannel) { this.proofHeard(session, notice.payload); return; }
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
      this.proofAt = this.provenSince = undefined;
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
      // A subscriber that just started listening is proven by the next beat: send it now, not at the next interval.
      if (this.provers().some(subscription => subscription.listening() && !subscription.proven)) this.beatNow();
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
