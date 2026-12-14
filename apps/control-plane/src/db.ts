// ──────────────────────────────────────────────────────────
// Postgres pool + transaction helpers.
//
// Every request handler runs inside `withUserTx`/`withSystemTx`, which
// opens a transaction, drops to the unprivileged `zeros_app` role, and
// sets the `app.user_id` / `app.system` GUCs the RLS policies key on
// (migrations/0002_rls.sql + 0004_rls_enforce.sql). The app-layer role
// checks in authz.ts are the PRIMARY lock; RLS is the enforced second one.
//
// Runtime credentials must be allowed to SET ROLE zeros_app. DDL credentials
// belong to the migration pool. SET LOCAL is transaction-scoped, so no role
// or request identity leaks across pooled requests.
// ──────────────────────────────────────────────────────────

import { createHash } from "node:crypto";
import pg from "pg";
import {migrationDriverConnectionString, parseDatabaseTarget, validateMigrationRole} from "./database-target.js";
import { assertWorkOSProviderLockHeld } from "./workos-provider-lock-context.js";
import { backgroundDatabaseOrigin, observeDatabaseTransaction, recordPoolWait, recordTransactionTiming } from "./request-timing.js";
import { SqlFragment } from "./sql-fragment.js";
import { countDatabaseWireQuery, databaseWireOrigin, dispatchDatabaseWireQuery, countDatabaseWireSession, forgetDatabaseWireClient } from "./database-wire-census.js";
import { CANONICAL_UUID, SYSTEM_DATABASE_CONTEXT, USER_DATABASE_CONTEXT, configuredDatabaseContext, iosPushRegistrationContext, userContextWithLiteral } from "./db-context.js";

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

// Drop superuser privileges for the rest of this transaction so RLS binds.
// Kept literal (not parameterized) because SET ROLE takes an identifier, not
// a value; `zeros_app` is a fixed migration-defined role, never user input.
const ENTER_APP_ROLE = "SET LOCAL ROLE zeros_app";
export const DATABASE_CONNECTION_LIFETIME_SECONDS = 600;
// pg-pool hands out its most recently released idle client, and scheduler
// ticks start 60 s after the previous tick ends. Above that gap the worker
// pool, which runs every at-rest tick, reuses one warm backend instead of
// opening one per tick. Request-only pools keep pg-pool's 10 s default so a
// burst cannot hold connections near the branch's connection ceiling.
export const DATABASE_TICK_IDLE_TIMEOUT_MS = 90_000;
// An idle Mac reaches the API pool every 10-60 s (auth refresh, account
// stream rechecks). At a 10 s idle close each request opened a new backend:
// authentication plus cold catalog and plan caches, the largest share of
// Run 6's idle sessions. One warm connection survives idle gaps; connections
// above it still close 10 s after a burst, and it rotates at its lifetime.
export const DATABASE_API_WARM_CONNECTIONS = 1;

export class DatabaseAcquireTimeoutError extends Error {
  readonly code = "database_acquire_timeout";
  constructor() {
    super("Database capacity is temporarily unavailable");
    this.name = "DatabaseAcquireTimeoutError";
  }
}

export class DatabaseAcquireUnavailableError extends Error {
  readonly code = "database_acquire_unavailable";
  constructor() {
    super("Database connection is temporarily unavailable");
    this.name = "DatabaseAcquireUnavailableError";
  }
}

function acquireError(error: unknown): unknown {
  // These are pg-pool's queue and new-connection deadlines. Do not turn SQL,
  // authentication, or uncertain transaction failures into retryable acquires.
  if (error instanceof Error && (error.message === "timeout exceeded when trying to connect" ||
    error.message === "Connection terminated due to connection timeout")
  ) return new DatabaseAcquireTimeoutError();
  // Normalize transport errors only at acquisition, before a transaction
  // exists. An arbitrary application/provider error with an errno is not DB proof.
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string" &&
      ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"].includes(error.code))
    return new DatabaseAcquireUnavailableError();
  return error;
}

/** Availability is not transaction retry permission. In particular, connection
 * loss may follow COMMIT: callers must re-observe durable state before writing. */
export function isDatabaseUnavailable(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return typeof error.code === "string" && [
    "database_acquire_timeout", "database_acquire_unavailable", "database_connection_lost",
    "40001", "40P01", "55P03", "57014", "53300", "57P01", "57P02", "57P03",
    "08000", "08001", "08003", "08006", "08007",
  ].includes(error.code);
}

// Every pool's connections are long-lived (a warm API connection, worker
// ticks, ten-minute lifetimes), and the RLS-heavy access checks cost about
// ten times more to plan than to run (Run 6: plan 1.0-1.7 ms, execute
// 0.1-0.2 ms). A parameterized statement is therefore named by its text so
// the server parses and plans it once per connection, then reuses the plan.
// Batches, configured queries and statements without parameters stay on the
// unnamed path. The bound keeps a connection's plan cache small; statements
// past it stay unnamed until the connection rotates.
export const PREPARED_STATEMENTS_PER_CONNECTION = 128;
// A cached plan's result columns are fixed. A wildcard whose table a later
// migration widens would make the server refuse the plan, so those never
// get one. count(*) and whole-row function arguments keep a fixed shape.
const WILDCARD_RESULT = /(?:\bSELECT(?:\s+DISTINCT)?|\bRETURNING|,)\s*(?:[A-Za-z_][\w$]*\.)?\*/i;

/** Clients a transaction helper has checked out: the timing census attributes their transactions already. */
const helperClients = new WeakSet<object>();
const applicationName = (client: pg.Client): unknown =>
  (client as unknown as { connectionParameters?: { application_name?: unknown } }).connectionParameters?.application_name;

class PreparedStatementClient extends pg.Client {
  readonly #names = new Map<string, string>();

  override connect(...args: any[]): any {
    countDatabaseWireSession(applicationName(this));
    return Reflect.apply(super.connect, this, args);
  }

  override query(...args: any[]): any {
    countDatabaseWireQuery(this, applicationName(this), args[0], helperClients.has(this));
    const [text, values, callback] = args;
    const plain = args.length === 2 || (args.length === 3 && typeof callback === "function");
    const name = plain && typeof text === "string" && Array.isArray(values) ? this.#nameFor(text) : undefined;
    if (!name) return Reflect.apply(super.query, this, args);
    return Reflect.apply(super.query, this, [{ name, text, values }, ...args.slice(2)]);
  }

  #nameFor(text: string): string | undefined {
    const known = this.#names.get(text);
    if (known || this.#names.size >= PREPARED_STATEMENTS_PER_CONNECTION || WILDCARD_RESULT.test(text)) return known;
    const name = `zeros_${createHash("sha256").update(text).digest("hex").slice(0, 24)}`;
    this.#names.set(text, name);
    return name;
  }
}

/** A migration changed a prepared statement's result type. The plan lives on
 * that connection, so the transaction helpers discard it rather than reuse it. */
export function isCachedPlanResultChange(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === "0A000" &&
    error.message === "cached plan must not change result type";
}

type ConnectCallback = Parameters<pg.Pool["connect"]>[0];
class DeadlinePool extends pg.Pool {
  override connect(): Promise<pg.PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<pg.PoolClient> | void {
    // Use pg-pool's own cancellation: it removes timed-out waiters and owns
    // late sockets. A Promise.race would leave work queued after the 503.
    if (callback) {
      super.connect((error, client, release) => callback(acquireError(error) as Error | undefined, client, release));
      return;
    }
    return super.connect().catch(error => { throw acquireError(error); });
  }
}

export class DatabaseConnectionLostError extends Error {
  readonly code = "database_connection_lost";
  constructor() {
    super("Database transaction connection was lost");
    this.name = "DatabaseConnectionLostError";
  }
}

function observeOwnedConnection(client: Tx) {
  let lost = false;
  const onLost = () => {
    lost = true;
  };
  // pg-pool only observes idle connections. While a callback awaits another
  // service, its checked-out connection still needs an error listener.
  client.on?.("error", onLost);
  client.once?.("end", onLost);
  helperClients.add(client);
  return {
    get lost() {
      return lost;
    },
    assert() {
      if (lost) throw new DatabaseConnectionLostError();
      assertWorkOSProviderLockHeld();
    },
    release(discard: boolean) {
      helperClients.delete(client);
      if (discard || lost) forgetDatabaseWireClient(client);
      client.removeListener?.("error", onLost);
      client.removeListener?.("end", onLost);
      client.release(discard || lost);
    },
  };
}

export function createPool(
  databaseUrl: string,
  options: { maxConnections?: number; applicationName?: string; keepAlive?: boolean;
    workload?: "api" | "worker" | "listener" | "retirement-lock" | "advisory-lock" | "lease" } = {},
): pg.Pool {
  const interactive = options.workload === "api";
  const Pool = interactive ? DeadlinePool : pg.Pool;
  const pool = new Pool({
    Client: PreparedStatementClient,
    connectionString: parseDatabaseTarget(databaseUrl).toString(),
    // pg treats an empty string as absent and falls back to PGOPTIONS.
    // Explicit NONE retains the login's authority without ambient role choice.
    options: "-c role=none",
    max: options.maxConnections ?? (interactive ? 6 : options.workload === "retirement-lock" || options.workload === "lease" ? 1 : options.workload ? 2 : 10),
    // Hosted PlanetScale connections require sslmode=verify-full. Honor the
    // validated URL so local PostgreSQL development remains supported.
    //
    // API requests fail fast. Workers and operator callers retain their
    // existing deadlines; their independent capacity cannot consume API slots.
    // A process lease renewal must finish well inside its TTL, and fails fast so it can retry.
    statement_timeout: interactive ? 5_000 : options.workload === "lease" ? 5_000 : 30_000,
    connectionTimeoutMillis: interactive ? 1_000 : options.workload === "lease" ? 5_000 : 10_000,
    idle_in_transaction_session_timeout: 30_000,
    maxLifetimeSeconds: DATABASE_CONNECTION_LIFETIME_SECONDS,
    // The lease renews every 15 s: pg's 10 s idle default would reconnect for every renewal.
    ...(options.workload === "worker" || options.workload === "lease" ? { idleTimeoutMillis: DATABASE_TICK_IDLE_TIMEOUT_MS } : {}),
    ...(interactive ? { min: DATABASE_API_WARM_CONNECTIONS } : {}),
    application_name: options.applicationName ?? "zeros-control-plane",
    // Transport probes keep an idle LISTEN socket, and the API pool's warm
    // connection, observable without issuing SQL or adding transactions to
    // the shared database/egress budget.
    ...(options.keepAlive || interactive || options.workload === "lease" ? { keepAlive: true, keepAliveInitialDelayMillis: 30_000 } : {}),
  });
  // pg evicts failed idle clients itself, but an unhandled pool error is a
  // process-level crash. Never log the driver error: it may contain SQL/data.
  pool.on("error", () => {
    console.error("[database] idle connection lost; pool will replace it");
  });
  // An autocommit `pool.query` is a transaction no helper owns: the wire census names its caller. pg-pool checks out a
  // connection synchronously inside query() and sends the query from its checkout callback, possibly much later (a
  // waiting queue, a new connection), so the caller is captured at the call and handed over only in that callback.
  const query = pool.query, connect = pool.connect;
  let calling: string | undefined;
  pool.connect = function (this: pg.Pool, ...args: unknown[]) {
    const at = calling, callback = args[0];
    calling = undefined;
    if (at !== undefined && typeof callback === "function")
      args[0] = (error: unknown, client: pg.PoolClient | undefined, release: unknown) =>
        dispatchDatabaseWireQuery(client, at, () => Reflect.apply(callback, undefined, [error, client, release]));
    return Reflect.apply(connect, this, args);
  } as typeof pool.connect;
  pool.query = function (this: pg.Pool, ...args: unknown[]) {
    calling = typeof args[0] === "function" ? undefined : databaseWireOrigin();
    try { return Reflect.apply(query, this, args); } finally { calling = undefined; }
  } as typeof pool.query;
  return pool;
}

/** Rotating login authority is separate from the stable object owner. The
 * driver sends this validated role in startup options before any ledger DDL,
 * transaction, or owner check. Ambient PGOPTIONS never selects authority. */
export function createMigrationPool(
  databaseUrl: string,
  options: {maxConnections?: number; applicationName?: string; role?: string; connectionTimeoutMillis?: number} = {},
): pg.Pool {
  const role = validateMigrationRole(options.role ?? process.env.DATABASE_MIGRATION_ROLE);
  const pool = new pg.Pool({
    connectionString: migrationDriverConnectionString(parseDatabaseTarget(databaseUrl)),
    options: `-c role=${role ?? "none"}`,
    max: options.maxConnections ?? 1,
    application_name: options.applicationName ?? "zeros-migrator",
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
    statement_timeout: 30_000,
    idle_in_transaction_session_timeout: 30_000,
    maxLifetimeSeconds: DATABASE_CONNECTION_LIFETIME_SECONDS,
  });
  pool.on("error", () => console.error("[database] idle migration connection lost"));
  return pool;
}

/** A rollback, including a failed COMMIT, is reported as failed. A lost connection's outcome is unknown. */
function transactionFailed(committed: boolean, lost: boolean): boolean | null {
  return committed ? false : lost ? null : true;
}

/** Run `fn` in a transaction with the acting user's id bound for RLS. */
export async function withUserTx<T>(
  pool: pg.Pool,
  userId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  assertWorkOSProviderLockHeld();
  const origin = backgroundDatabaseOrigin();
  const started = performance.now();
  let client: pg.PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    recordPoolWait(performance.now() - started, true, origin);
    throw acquireError(error);
  }
  const acquired = performance.now();
  const connection = observeOwnedConnection(client);
  const stopObserving = observeDatabaseTransaction(client);
  let discard = false, committed = false;
  try {
    connection.assert();
    // set_config with is_local=true scopes the GUC to this transaction. A user
    // ID that is a canonical UUID travels in the same batch as BEGIN, saving a
    // round trip per transaction: the strict pattern admits only hex digits and
    // hyphens, so the literal cannot carry SQL. Anything else stays a separate
    // parameterized statement, never interpolated.
    const context = configuredDatabaseContext(pool, USER_DATABASE_CONTEXT);
    if (CANONICAL_UUID.test(userId)) await client.query(`BEGIN; ${ENTER_APP_ROLE}; ${userContextWithLiteral(context, userId)}`);
    else {
      await client.query(`BEGIN; ${ENTER_APP_ROLE}`);
      await client.query(context, [userId]);
    }
    connection.assert();
    const result = await fn(client);
    connection.assert();
    // COMMIT of a transaction an error aborted succeeds as a ROLLBACK, so the result's command is the outcome.
    committed = (await client.query("COMMIT"))?.command !== "ROLLBACK";
    connection.assert();
    return result;
  } catch (err) {
    if (isCachedPlanResultChange(err)) discard = true;
    if (!connection.lost)
      await client.query("ROLLBACK").catch(() => {
        discard = true;
      });
    if (connection.lost) throw new DatabaseConnectionLostError();
    throw err;
  } finally {
    stopObserving?.();
    connection.release(discard);
    recordTransactionTiming(acquired - started, performance.now() - started, origin, transactionFailed(committed, connection.lost));
  }
}

/** One-round-trip system transaction for a single statement: BEGIN, the same
 * role and RLS context as `withSystemTx`, the statement and COMMIT travel as
 * one simple-protocol batch. That protocol cannot bind parameters, so the
 * statement must be a `SqlFragment`, built only from template text and
 * validated literals. A failed batch costs one extra ROLLBACK. */
export async function withSystemStatement<R extends pg.QueryResultRow>(
  pool: pg.Pool,
  statement: SqlFragment,
  options: { timeoutMs?: number } = {},
): Promise<pg.QueryResult<R>> {
  assertWorkOSProviderLockHeld();
  if (!(statement instanceof SqlFragment)) throw new Error("system_statement_fragment_required");
  if (statement.text.includes(";")) throw new Error("system_statement_must_be_single");
  const timeout = options.timeoutMs;
  if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout < 1)) throw new Error("system_statement_timeout_invalid");
  const origin = backgroundDatabaseOrigin();
  const started = performance.now();
  let client: pg.PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    recordPoolWait(performance.now() - started, true, origin);
    throw acquireError(error);
  }
  const acquired = performance.now();
  const connection = observeOwnedConnection(client);
  const stopObserving = observeDatabaseTransaction(client);
  let discard = false, committed = false;
  try {
    connection.assert();
    // The newline ends any trailing `--` comment before COMMIT.
    // SET LOCAL applies to the statements after it in the same simple-query batch, each timed on its own.
    const limit = timeout === undefined ? "" : `SET LOCAL statement_timeout = ${timeout}; `;
    const results = await client.query(
      `BEGIN; ${limit}${ENTER_APP_ROLE}; ${configuredDatabaseContext(pool, SYSTEM_DATABASE_CONTEXT)}; ${statement.text}\n; COMMIT`,
    ) as unknown as pg.QueryResult<R>[];
    committed = true;
    connection.assert();
    const length = timeout === undefined ? 5 : 6;
    if (!Array.isArray(results) || results.length !== length) throw new Error("system_statement_batch_invalid");
    return results[length - 2]!;
  } catch (err) {
    if (isCachedPlanResultChange(err)) discard = true;
    if (!connection.lost)
      await client.query("ROLLBACK").catch(() => {
        discard = true;
      });
    if (connection.lost) throw new DatabaseConnectionLostError();
    throw err;
  } finally {
    stopObserving?.();
    connection.release(discard);
    recordTransactionTiming(acquired - started, performance.now() - started, origin, transactionFailed(committed, connection.lost));
  }
}

/** System-context transaction (no acting user): JIT signup, webhooks. */
export async function withSystemTx<T>(
  pool: pg.Pool,
  fn: (tx: Tx) => Promise<T>,
  options: { consistentRead?: boolean; serializable?: boolean; iosPushRegistrationOwner?: string; iosPushDestinationBuckets?: readonly number[] } = {},
): Promise<T> {
  assertWorkOSProviderLockHeld();
  const origin = backgroundDatabaseOrigin();
  const started = performance.now();
  let client: pg.PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    recordPoolWait(performance.now() - started, true, origin);
    throw acquireError(error);
  }
  const acquired = performance.now();
  const connection = observeOwnedConnection(client);
  const stopObserving = observeDatabaseTransaction(client);
  let discard = false, committed = false;
  try {
    connection.assert();
    let context = configuredDatabaseContext(pool, SYSTEM_DATABASE_CONTEXT);
    // Registration reads a fresh READ COMMITTED snapshot after the owner and any destination locks have been acquired.
    if (options.iosPushRegistrationOwner !== undefined) context = iosPushRegistrationContext(context, options.iosPushRegistrationOwner, options.iosPushDestinationBuckets);
    await client.query(`${options.serializable
      ? `BEGIN ISOLATION LEVEL SERIALIZABLE${options.consistentRead ? " READ ONLY" : ""}`
      : options.consistentRead ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
      : "BEGIN"}; ${ENTER_APP_ROLE}; ${context}`);
    connection.assert();
    const result = await fn(client);
    connection.assert();
    // COMMIT of a transaction an error aborted succeeds as a ROLLBACK, so the result's command is the outcome.
    committed = (await client.query("COMMIT"))?.command !== "ROLLBACK";
    connection.assert();
    return result;
  } catch (err) {
    if (isCachedPlanResultChange(err)) discard = true;
    if (!connection.lost)
      await client.query("ROLLBACK").catch(() => {
        discard = true;
      });
    if (connection.lost) throw new DatabaseConnectionLostError();
    throw err;
  } finally {
    stopObserving?.();
    connection.release(discard);
    recordTransactionTiming(acquired - started, performance.now() - started, origin, transactionFailed(committed, connection.lost));
  }
}
