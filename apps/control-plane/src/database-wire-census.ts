/** Every transaction this process starts on the wire, per pool (`application_name`), beside `[database] timing`.
 *
 * The timing census sees only the transaction helpers (withUserTx, withSystemTx, withSystemStatement) and provider
 * locks. A PlanetScale commit rate that rises with no helper transaction behind it (Run 13: ~2,780 commits in one idle
 * minute) could come from this process's other paths (autocommit `pool.query`, LISTEN batches, manual client
 * transactions) or from outside it. This count closes that gap: each pool's sessions opened, its transactions (a
 * BEGIN, or a statement outside a transaction block, the way Postgres counts a commit), how many of those ran inside a
 * helper, and the code location of each one that did not. No SQL text, argument or value is kept. */
import { databaseWorkOrigin } from "./request-timing.js";

export type DatabaseWirePool = { sessions: number; transactions: number; helper: number; other: Record<string, number> };
export type DatabaseWireCensus = { pools: Record<string, DatabaseWirePool>; droppedOrigins: number };

const POOL_LABEL = /^[a-z][a-z0-9-]{0,39}$/;
/** Origins kept per window across all pools. Past it the smallest gives way; droppedOrigins counts what evicted origins
 * had counted. */
export const DATABASE_WIRE_MAX_ORIGINS = 24;
const MAX_POOLS = 12;

let pools = new Map<string, DatabaseWirePool>();
let origins = 0, droppedOrigins = 0;
let activity: (() => void) | undefined;
/** Clients inside a transaction block that this census saw begin. */
const open = new WeakSet<object>();

function pool(application: unknown): DatabaseWirePool {
  const label = typeof application === "string" && POOL_LABEL.test(application) ? application : "other";
  let entry = pools.get(label);
  if (!entry) {
    // Past the bound a new pool counts under other, which is always admitted.
    if (pools.size >= MAX_POOLS && label !== "other") return pool("other");
    entry = { sessions: 0, transactions: 0, helper: 0, other: {} };
    pools.set(label, entry);
    if (pools.size === 1) notify();
  }
  return entry;
}

function notify(): void {
  try { activity?.(); } catch { /* Telemetry cannot change a query. */ }
}

/** The SQL text of a query call's first argument, read only from a primitive or a data property. */
function sqlText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object") return undefined;
  try {
    const text = Object.getOwnPropertyDescriptor(value, "text")?.value;
    return typeof text === "string" ? text : undefined;
  } catch { return undefined; }
}

const BEGINS = /^\s*(?:BEGIN|START\s+TRANSACTION)\b/i;
const ENDS = /^\s*(?:COMMIT|END|ABORT|ROLLBACK(?!\s+TO\b)|PREPARE\s+TRANSACTION)\b/i;
const BATCH_ENDS = /;\s*(?:COMMIT|END|ROLLBACK)\s*;?\s*$/i;

/** A `pool.query` caller, set on the client only while pg-pool's checkout callback runs. pg-pool sends the query
 * synchronously inside that callback, so the query reads its own caller; nothing rides on the connection or on an async
 * context, which pg-pool's waiting queue would hand to another caller. */
const dispatching = new WeakMap<object, string>();
export function databaseWireOrigin(): string { return origin(); }
export function dispatchDatabaseWireQuery<T>(client: object | undefined, at: string, run: () => T): T {
  if (!client) return run();
  dispatching.set(client, at);
  try { return run(); } finally { dispatching.delete(client); }
}

function origin(): string {
  const limit = Error.stackTraceLimit;
  let stack: string | undefined;
  try { Error.stackTraceLimit = 24; stack = new Error().stack; } catch { stack = undefined; } finally { Error.stackTraceLimit = limit; }
  return databaseWorkOrigin(stack);
}

/** One query call on a client. `helper`: the client is checked out by a transaction helper, which the timing census
 * already attributes; anything else is attributed here by its calling code. */
export function countDatabaseWireQuery(client: object, application: unknown, query: unknown, helper: boolean): void {
  try {
    const text = sqlText(query);
    if (text === undefined) return;
    if (ENDS.test(text)) { open.delete(client); return; }
    const begins = BEGINS.test(text);
    if (!begins && open.has(client)) return;
    if (begins && !BATCH_ENDS.test(text)) open.add(client);
    const entry = pool(application);
    entry.transactions++;
    if (helper) { entry.helper++; return; }
    const at = dispatching.get(client) ?? origin();
    if (entry.other[at] === undefined) {
      if (origins >= DATABASE_WIRE_MAX_ORIGINS) evictSmallest();
      origins++;
      entry.other[at] = 0;
    }
    entry.other[at]!++;
  } catch { /* Telemetry cannot change a query. */ }
}

/** Full: the origin with the smallest count gives way, its count moving to droppedOrigins. A source that starts late in
 * a window and keeps going is named; totals stay exact. */
function evictSmallest(): void {
  let smallest: { pool: DatabaseWirePool; origin: string; count: number } | undefined;
  for (const entry of pools.values())
    for (const [name, count] of Object.entries(entry.other))
      if (!smallest || count < smallest.count) smallest = { pool: entry, origin: name, count };
  if (!smallest) return;
  delete smallest.pool.other[smallest.origin];
  droppedOrigins += smallest.count;
  origins--;
}

/** A client of this pool began connecting: one database session. */
export function countDatabaseWireSession(application: unknown): void {
  pool(application).sessions++;
}

/** A connection that ended or was discarded holds no transaction block any more. */
export function forgetDatabaseWireClient(client: object): void {
  open.delete(client);
}

/** The window's counts, resetting them; undefined when nothing happened. */
export function takeDatabaseWireCensus(): DatabaseWireCensus | undefined {
  if (!pools.size) return undefined;
  const census = { pools: Object.fromEntries(pools), droppedOrigins };
  pools = new Map(); origins = 0; droppedOrigins = 0;
  return census;
}

/** One listener (the process's timing reporter) hears when an empty window gets its first count. */
export function observeDatabaseWireActivity(listener: () => void): () => void {
  activity = listener;
  return () => { if (activity === listener) activity = undefined; };
}
