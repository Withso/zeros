import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { isPromise } from "node:util/types";
import type { MiddlewareHandler } from "hono";
import { routePath } from "hono/route";
import type { Pool, PoolClient } from "pg";
import { advisoryLockPurpose, type DatabaseTimingSpan, type RequestClient, type RequestDatabaseTiming } from "./database-timing.js";
import { isLimitCheckQuery } from "./organization-limit-query.js";
import { DATABASE_CONTEXT_STATEMENTS, parameterizedUserContext } from "./db-context.js";

export const DEFAULT_SLOW_REQUEST_LOG_MS = 1000;

let requestCostClockDomainId: string | undefined;
function clockUs(): number | null {
  try {
    const time = process.hrtime.bigint();
    if (typeof time !== "bigint") return null;
    const value = Number(time / 1000n);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  } catch { return null; }
}

type RequestTimingState = { transactions: number; heldMs: number; waitMs: number; closed: boolean; cost?: DatabaseCostState;
  spans?: DatabaseTimingSpan[]; started: number; droppedSpans: number; operation?: string; heldOpenMs?: number;
  /** Set when the request closes, so work that outlives it is still attributed to its route. */
  closedRoute?: string };

/** Application-issued queries only. Encoded producer payload bytes are not
 * disk/WAL bytes or billing. null means missing coverage, never zero cost. */
export type RequestDatabaseCost = Readonly<{
  version: 1; scope: "application-query-port"; method: string; route: string; status: number | "error"; client: RequestClient;
  /** A multiplexed route's fixed operation, separate from the route template. */
  operation?: string;
  clockDomainId: string; clockSource: "node-process-hrtime"; startedAtUs: number | null; completedAtUs: number | null;
  clockCoverage: "complete" | "unavailable";
  queriesStarted: number; queriesCompleted: number; queriesFailed: number; queriesInFlight: number;
  uncheckedClientCheckouts: number; checkoutsInFlight: number;
  transactions: number; commits: number; rollbacks: number;
  sqlStatements: number | null; sqlWriteStatements: number | null; observedAffectedRows: number;
  affectedRows: number | null; encodedPersistedBytes: number | null; committedEncodedPersistedBytes: number | null;
  complete: boolean;
}>;
export type DatabasePersistenceCost = Readonly<{ writeStatements?: number; affectedRows: number; encodedPersistedBytes: number }>;
type TransactionCost = { phase: "open" | "committed" | "rolled-back" | "unknown"; bytes: number; unknownBytes: number; owned: boolean };
type ResultCost = { state: DatabaseCostState; tx: TransactionCost; writes: number | null; rows: number | null; bytes: number | null; minimumRows: number;
  annotation?: DatabasePersistenceCost };
type DatabaseCostState = {
  startedAtUs: number | null;
  queriesStarted: number; queriesCompleted: number; queriesFailed: number; queriesInFlight: number;
  uncheckedClientCheckouts: number; checkoutsInFlight: number;
  transactions: number; commits: number; rollbacks: number; statements: number; writes: number; observedRows: number;
  rows: number; bytes: number; committedBytes: number; unknownWrites: number; unknownRows: number;
  unknownBytes: number; unknownCommittedBytes: number; unavailable: boolean; closed: boolean;
  results: WeakMap<object, ResultCost>;
};
export type RequestCostObserverStatus = Readonly<{ enabled: boolean; pending: number; dropped: number; errors: number }>;
export type RequestTimingMiddleware = MiddlewareHandler & {
  costObserverStatus(): RequestCostObserverStatus;
};

function newDatabaseCost(): DatabaseCostState {
  return { startedAtUs: clockUs(),
    queriesStarted: 0, queriesCompleted: 0, queriesFailed: 0, queriesInFlight: 0, uncheckedClientCheckouts: 0, checkoutsInFlight: 0, transactions: 0,
    commits: 0, rollbacks: 0, statements: 0, writes: 0, observedRows: 0, rows: 0, bytes: 0, committedBytes: 0,
    unknownWrites: 0, unknownRows: 0, unknownBytes: 0, unknownCommittedBytes: 0, unavailable: false,
    closed: false, results: new WeakMap() };
}
const counter = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
function add(state: DatabaseCostState, left: number, right: number): number {
  const value = left + right;
  if (Number.isSafeInteger(value) && value >= 0) return value;
  state.unavailable = true;
  return Number.MAX_SAFE_INTEGER;
}
// Data descriptors only: neither QueryConfig getters, thenables, result rows
// nor arbitrary object coercion participates in observation.
function data(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  try { return Object.getOwnPropertyDescriptor(value, key)?.value; } catch { return undefined; }
}

/** A bounded conservative lexer, not an SQL parser. Completion tags establish
 * statement counts; primitive SQL helps detect writable CTEs. Function calls,
 * opaque configs and unsupported syntax require a producer annotation. SQL is
 * used transiently here and never retained by the observer. */
function queryWrites(value: unknown): Array<number | null> | null {
  if (typeof value !== "string" || value.length > 65_536) return null;
  const statements: string[][] = [[]], statementTexts: string[] = [];
  let i = 0, tokens = 0, statementStart = 0;
  const push = (word: string) => { statements[statements.length - 1]!.push(word); return ++tokens <= 8192; };
  while (i < value.length) {
    const char = value[i]!;
    if (/\s/.test(char)) { i++; continue; }
    if (value.startsWith("--", i)) { const end = value.indexOf("\n", i + 2); i = end < 0 ? value.length : end + 1; continue; }
    if (value.startsWith("/*", i)) {
      let depth = 1; i += 2;
      while (i < value.length && depth) {
        if (value.startsWith("/*", i)) { depth++; i += 2; }
        else if (value.startsWith("*/", i)) { depth--; i += 2; } else i++;
      }
      if (depth) return null;
      continue;
    }
    if (char === "'" || char === '"') {
      const quote = char; i++; let ended = false;
      while (i < value.length) {
        // Backslash syntax depends on session settings; refuse that coverage.
        if (value[i] === "\\") return null;
        if (value[i++] !== quote) continue;
        if (value[i] === quote) { i++; continue; }
        ended = true; break;
      }
      if (!ended || !push(quote === "'" ? "LITERAL" : "IDENTIFIER")) return null;
      continue;
    }
    if (char === "$") {
      const delimiter = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(value.slice(i))?.[0];
      if (delimiter) {
        const end = value.indexOf(delimiter, i + delimiter.length);
        if (end < 0 || !push("LITERAL")) return null;
        i = end + delimiter.length; continue;
      }
    }
    if (/[A-Za-z_]/.test(char)) {
      const start = i++;
      while (i < value.length && /[A-Za-z0-9_$]/.test(value[i]!)) i++;
      if (!push(value.slice(start, i).toUpperCase())) return null;
      continue;
    }
    if (char === ";") {
      if (statements[statements.length - 1]!.length) { statementTexts.push(value.slice(statementStart, i).trim()); statements.push([]); }
      statementStart = i + 1;
      if (statements.length > 1024) return null;
    } else if (!push(char)) return null;
    i++;
  }
  if (statements[statements.length - 1]!.length) statementTexts.push(value.slice(statementStart).trim());
  return statements.filter(words => words.length).map((words, statementIndex) => {
    const first = words[0];
    if (["BEGIN", "COMMIT", "ROLLBACK", "SET"].includes(first!)) return 0;
    if (!["SELECT", "WITH", "INSERT", "UPDATE", "DELETE", "MERGE"].includes(first!)) return null;
    const write = words.some((word, index) => ["INSERT", "UPDATE", "DELETE", "MERGE"].includes(word) &&
      !(word === "UPDATE" && (words[index - 1] === "FOR" || words.slice(index - 3, index).join(" ") === "FOR NO KEY")));
    if (write) return 1;
    // Only the literal helper setup call is known to change request GUCs,
    // rather than persistence. Other functions may write via their bodies.
    const setup = DATABASE_CONTEXT_STATEMENTS.has(parameterizedUserContext(statementTexts[statementIndex]!)) ||
      ["SELECT set_config('app.system', 'on', true)", "SELECT set_config('app.user_id', $1, true)"].includes(statementTexts[statementIndex]!);
    if (setup) return 0;
    if (words.some((word, index) => words[index + 1] === "(" && !["IN", "AS", "EXISTS", "OVER", "SELECT", "VALUES"].includes(word))) return null;
    return 0;
  });
}

function replaceResultCost(observed: ResultCost, writes: number | null, rows: number | null, bytes: number | null): void {
  const { state, tx } = observed;
  state.unknownWrites += Number(writes === null) - Number(observed.writes === null);
  state.unknownRows += Number(rows === null) - Number(observed.rows === null);
  state.unknownBytes += Number(bytes === null) - Number(observed.bytes === null);
  state.writes = add(state, state.writes - (observed.writes ?? 0), writes ?? 0);
  state.rows = add(state, state.rows - (observed.rows ?? 0), rows ?? 0);
  state.bytes = add(state, state.bytes - (observed.bytes ?? 0), bytes ?? 0);
  tx.bytes = add(state, tx.bytes - (observed.bytes ?? 0), bytes ?? 0);
  tx.unknownBytes += Number(bytes === null) - Number(observed.bytes === null);
  if (tx.phase === "committed") {
    state.committedBytes = add(state, state.committedBytes - (observed.bytes ?? 0), bytes ?? 0);
    state.unknownCommittedBytes += Number(bytes === null) - Number(observed.bytes === null);
  }
  observed.writes = writes; observed.rows = rows; observed.bytes = bytes;
}

/** Producer-owned counts, bound to the exact observed pg result. Include CTE
 * pruning/upserts/trigger effects in the verified rows/encoding method. This
 * does not inspect SQL arguments or serialize stored private values. */
export function recordDatabasePersistenceCost(result: unknown, annotation: DatabasePersistenceCost): void {
  const current = currentDatabaseCost();
  if (result === null || typeof result !== "object") { if (current && !current.closed) current.unavailable = true; return; }
  // A reused socket may invoke its original callback outside the submitting
  // request's async scope. Exact result identity owns its annotations; never
  // charge whichever unrelated request happens to be active at that moment.
  const observed = observedResults.get(result);
  const state = observed?.state ?? current;
  if (!state || state.closed) return;
  if (!observed) { state.unavailable = true; return; }
  const rows = data(annotation, "affectedRows"), bytes = data(annotation, "encodedPersistedBytes");
  const suppliedWrites = data(annotation, "writeStatements");
  const writes = suppliedWrites === undefined ? observed.writes : suppliedWrites;
  if (!counter(rows) || !counter(bytes) || rows < observed.minimumRows || writes === 0 && (rows !== 0 || bytes !== 0) ||
      writes !== null && (!counter(writes) || writes > 1) ||
      observed.writes !== null && writes !== null && writes < observed.writes) { state.unavailable = true; return; }
  const previous = observed.annotation;
  if (previous) {
    if (previous.affectedRows !== rows || previous.encodedPersistedBytes !== bytes || previous.writeStatements !== (writes ?? undefined)) state.unavailable = true;
    return;
  }
  observed.annotation = { affectedRows: rows, encodedPersistedBytes: bytes, ...(writes === null ? {} : { writeStatements: writes }) };
  replaceResultCost(observed, writes, rows, bytes);
}

function completedQuery(state: DatabaseCostState, tx: TransactionCost, value: unknown, classes: Array<number | null> | null, sql: unknown): void {
  const length = Array.isArray(value) ? data(value, "length") : 1;
  if (!counter(length) || length < 1 || length > 1024) { state.unavailable = true; return; }
  const limitCheck = tx.owned && tx.phase === "open" && length === 5 && isLimitCheckQuery(sql);
  for (let index = 0; index < length; index++) {
    const result = Array.isArray(value) ? data(value, String(index)) : value;
    const command = data(result, "command"), rows = data(result, "rowCount");
    if (typeof command !== "string" || !/^[A-Z ]{1,32}$/.test(command) || result === null || typeof result !== "object") {
      state.unavailable = true; continue;
    }
    state.statements = add(state, state.statements, 1);
    if (limitCheck) {
      if (["SAVEPOINT", "SET", "SELECT", "ROLLBACK", "RELEASE"][index] !== command) state.unavailable = true;
      continue;
    }
    const writes = classes?.length === length ? classes[index]! : null;
    if (["SAVEPOINT", "RELEASE"].includes(command) || !tx.owned && ["BEGIN", "COMMIT", "ROLLBACK"].includes(command)) state.unavailable = true;
    if (command === "BEGIN") { state.transactions = add(state, state.transactions, 1); tx.phase = "open"; }
    else if (command === "COMMIT") {
      state.commits = add(state, state.commits, 1);
      state.committedBytes = add(state, state.committedBytes, tx.bytes);
      state.unknownCommittedBytes = add(state, state.unknownCommittedBytes, tx.unknownBytes);
      tx.phase = "committed";
    } else if (command === "ROLLBACK") { state.rollbacks = add(state, state.rollbacks, 1); tx.phase = "rolled-back"; }
    if (["INSERT", "UPDATE", "DELETE", "MERGE"].includes(command)) {
      if (counter(rows)) state.observedRows = add(state, state.observedRows, rows);
      else state.unavailable = true;
    }
    if (state.results.has(result)) { state.unavailable = true; continue; }
    const previous = observedResults.get(result);
    if (previous && previous.state !== state && !previous.state.closed) { state.unavailable = true; previous.state.unavailable = true; continue; }
    const observation: ResultCost = { state, tx, writes: 0, rows: 0, bytes: 0,
      minimumRows: ["INSERT", "UPDATE", "DELETE", "MERGE"].includes(command) && counter(rows) ? rows : 0 };
    state.results.set(result, observation);
    observedResults.set(result, observation);
    replaceResultCost(observation, writes, writes === 0 ? 0 : null, writes === 0 ? 0 : null);
  }
}

function observablePromise(value: unknown): value is Promise<unknown> {
  return isPromise(value) && Object.getPrototypeOf(value) === Promise.prototype && !Object.hasOwn(value, "constructor");
}

type ObservedMethod = (this: unknown, ...args: unknown[]) => unknown;
function replacePort(target: PoolClient | Pool, key: "query" | "connect", initial: { unavailable: boolean },
  wrap: (original: ObservedMethod) => ObservedMethod, optional = false, onUnavailable = () => {
    initial.unavailable = true;
    const current = currentDatabaseCost();
    if (current && !current.closed) current.unavailable = true;
  }): (() => void) | undefined {
  let own: PropertyDescriptor | undefined;
  try {
    own = Object.getOwnPropertyDescriptor(target, key);
    let descriptor = own, owner: object | null = target;
    for (let depth = 0; !descriptor && owner && depth < 16; depth++) {
      owner = Object.getPrototypeOf(owner) as object | null;
      if (owner) descriptor = Object.getOwnPropertyDescriptor(owner, key);
    }
    if (!descriptor && !owner && optional) return undefined;
    const original: unknown = descriptor?.value;
    if (typeof original !== "function" || own && !own.configurable && !own.writable) { onUnavailable(); return undefined; }
    Object.defineProperty(target, key, own ? { ...own, value: wrap(original as ObservedMethod) } :
      { configurable: true, enumerable: false, writable: true, value: wrap(original as ObservedMethod) });
  } catch { onUnavailable(); return undefined; }
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    try {
      if (own) Object.defineProperty(target, key, own); else Reflect.deleteProperty(target, key);
    } catch { onUnavailable(); }
  };
}

// One pool.query invocation owns at most its one internal checkout. Its
// allowance is consumed at connect ingress, so additional checkouts and
// concurrent application work cannot inherit a blanket coverage exemption.
const poolQueryOrigin = new AsyncLocalStorage<{ pool: Pool; consumed: boolean } | undefined>();
function installQueryObservation(target: PoolClient | Pool, scope: () => { state: DatabaseCostState; tx: TransactionCost } | undefined,
  initial: DatabaseCostState, originPool?: Pool): (() => void) | undefined {
  return replacePort(target, "query", initial, original => {
    const wrapper = function (this: unknown, ...args: unknown[]): unknown {
      const observed = scope();
      if (!observed || observed.state.closed) return Reflect.apply(original, this, args);
      const { state, tx } = observed;
      state.queriesStarted = add(state, state.queriesStarted, 1);
      state.queriesInFlight = add(state, state.queriesInFlight, 1);
      let classes: Array<number | null> | null = null;
      try { classes = queryWrites(args[0]); } catch { state.unavailable = true; }
      let settled = false;
      const settle = (failed: boolean, result?: unknown) => {
        if (settled || state.closed) return;
        settled = true;
        state.queriesInFlight--;
        try {
          if (failed) { state.queriesFailed = add(state, state.queriesFailed, 1); state.unavailable = true; }
          else { state.queriesCompleted = add(state, state.queriesCompleted, 1); completedQuery(state, tx, result, classes, args[0]); }
        } catch { state.unavailable = true; }
      };
      const callback = args[args.length - 1];
      if (typeof callback === "function") args[args.length - 1] = function (this: unknown, ...values: unknown[]) {
        settle(values[0] != null, values[1]);
        return callbackCosts.run(state, () => originPool ? poolQueryOrigin.run(undefined, () => Reflect.apply(callback, this, values)) :
          Reflect.apply(callback, this, values));
      };
      let returned: unknown;
      try {
        returned = originPool ? poolQueryOrigin.run({ pool: originPool, consumed: false }, () => Reflect.apply(original, this, args)) :
          Reflect.apply(original, this, args);
      } catch (error) { settle(true); throw error; }
      if (typeof callback !== "function") {
        try {
          if (observablePromise(returned)) {
            // No then/constructor getter or custom Promise species is read.
            void Promise.prototype.then.call(returned, (result: unknown) => settle(false, result), () => settle(true));
          } else state.unavailable = true;
        } catch { state.unavailable = true; }
      }
      return returned;
    };
    return wrapper;
  });
}

const uncheckedClients = new WeakMap<object, WeakMap<DatabaseCostState, number>>();
function observePoolCheckouts(pool: Pool, initial: DatabaseCostState) {
  let complete = true;
  const unavailable = () => {
    complete = false; initial.unavailable = true;
    const current = currentDatabaseCost();
    if (current && !current.closed) current.unavailable = true;
  };
  const restore = replacePort(pool, "connect", initial, original => function (this: unknown, ...args: unknown[]): unknown {
    const state = currentDatabaseCost();
    if (!state || state.closed) return Reflect.apply(original, this, args);
    const origin = poolQueryOrigin.getStore();
    if (origin?.pool === pool && !origin.consumed) { origin.consumed = true; return Reflect.apply(original, this, args); }
    state.uncheckedClientCheckouts = add(state, state.uncheckedClientCheckouts, 1);
    state.checkoutsInFlight = add(state, state.checkoutsInFlight, 1);
    let settled = false;
    const settle = (failed: boolean, client?: unknown) => {
      if (settled || state.closed) return;
      settled = true; state.checkoutsInFlight--;
      if (failed || client === null || typeof client !== "object") { state.unavailable = true; return; }
      let owners = uncheckedClients.get(client);
      if (!owners) { owners = new WeakMap(); uncheckedClients.set(client, owners); }
      owners.set(state, add(state, owners.get(state) ?? 0, 1));
    };
    const callback = args.at(-1);
    if (typeof callback === "function") args[args.length - 1] = function (this: unknown, ...values: unknown[]) {
      settle(values[0] != null, values[1]);
      return callbackCosts.run(state, () => Reflect.apply(callback, this, values));
    };
    let returned: unknown;
    try { returned = Reflect.apply(original, this, args); } catch (error) { settle(true); throw error; }
    if (typeof callback !== "function") {
      try {
        if (observablePromise(returned)) void Promise.prototype.then.call(returned, (client: unknown) => settle(false, client), () => settle(true));
        else state.unavailable = true;
      } catch { state.unavailable = true; }
    }
    return returned;
  }, true, unavailable);
  return { restore, complete: () => complete };
}

/** Query methods remain untouched outside the lifetime of observed requests.
 * Concurrent requests sharing a pool use the current async scope and restore
 * the original descriptor only after the final observed request returns. */
const observedPools = new WeakMap<Pool, { users: number; checkoutCoverage(): boolean; restore(): void }>();
function observeRequestPool(pool: Pool): (() => void) | undefined {
  const state = currentDatabaseCost();
  if (!state || state.closed) return undefined;
  let observed = observedPools.get(pool);
  if (!observed) {
    const restore = installQueryObservation(pool, () => {
      const cost = currentDatabaseCost();
      if (!cost || cost.closed) return undefined;
      // pool.query uses autocommit; explicit BEGIN/COMMIT tags are reported
      // separately. It never supplies a stable multi-query transaction owner.
      return { state: cost, tx: { phase: "committed", bytes: 0, unknownBytes: 0, owned: false } };
    }, state, pool);
    if (!restore) return undefined;
    const checkouts = observePoolCheckouts(pool, state);
    observed = { users: 0, checkoutCoverage: checkouts.complete, restore() { checkouts.restore?.(); restore(); } };
    observedPools.set(pool, observed);
  }
  observed.users++;
  if (!observed.checkoutCoverage()) state.unavailable = true;
  const entry = observed;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--entry.users === 0) { entry.restore(); observedPools.delete(pool); }
  };
}

/** Temporarily observe a checked-out client's actual query port. With both
 * observers disabled, return before looking up query, preserving its identity.
 * The returned cleanup must run before the client goes back to the pool. */
export function observeDatabaseTransaction(client: PoolClient): (() => void) | undefined {
  const restoreLocks = observeDatabaseLockQueries(client);
  const state = currentDatabaseCost();
  if (!state || state.closed) return restoreLocks;
  const owners = uncheckedClients.get(client), checkouts = owners?.get(state) ?? 0;
  if (checkouts > 0) { owners!.set(state, checkouts - 1); state.uncheckedClientCheckouts--; }
  const tx: TransactionCost = { phase: "unknown", bytes: 0, unknownBytes: 0, owned: true };
  const restore = installQueryObservation(client, () => ({ state, tx }), state);
  if (!restore) return restoreLocks;
  return () => {
    restore();
    restoreLocks?.();
    if (!state.closed && tx.phase !== "committed" && tx.phase !== "rolled-back") state.unavailable = true;
  };
}

/** Observe only tagged advisory statements, preserving the driver's exact
 * return/callback contract. The owner restores the port before pool release. */
export function observeDatabaseLockQueries(client: PoolClient): (() => void) | undefined {
  const timing = active.getStore();
  if (!timing?.spans || timing.closed) return undefined;
  const unavailable = () => { if (!timing.closed) timing.droppedSpans++; };
  return replacePort(client, "query", { unavailable: false }, original => function (this: unknown, ...args: unknown[]): unknown {
    const purpose = advisoryLockPurpose(args[0]);
    if (!purpose || timing.closed) return Reflect.apply(original, this, args);
    const started = performance.now();
    let settled = false;
    const settle = (failed: boolean) => {
      if (settled) return;
      settled = true;
      appendSpan(timing, { kind: "advisory-lock", offsetMs: Math.max(0, started - timing.started),
        durationMs: Math.max(0, performance.now() - started), purpose, failed });
    };
    const callback = args.at(-1);
    if (typeof callback === "function") args[args.length - 1] = function (this: unknown, ...values: unknown[]) {
      settle(values[0] != null);
      return Reflect.apply(callback, this, values);
    };
    let returned: unknown;
    try { returned = Reflect.apply(original, this, args); } catch (error) { settle(true); throw error; }
    if (typeof callback !== "function") {
      try {
        if (observablePromise(returned)) void Promise.prototype.then.call(returned, () => settle(false), () => settle(true));
        else unavailable();
      } catch { unavailable(); }
    }
    return returned;
  }, false, unavailable);
}

function costSummary(state: DatabaseCostState, method: string, route: string, status: number | "error", client: RequestClient): RequestDatabaseCost {
  const unavailable = state.unavailable || state.queriesInFlight > 0 || state.uncheckedClientCheckouts > 0 || state.checkoutsInFlight > 0;
  const writes = unavailable || state.unknownWrites > 0 ? null : state.writes;
  const rows = unavailable || state.unknownRows > 0 ? null : state.rows;
  const bytes = unavailable || state.unknownBytes > 0 ? null : state.bytes;
  const committed = unavailable || state.unknownCommittedBytes > 0 ? null : state.committedBytes;
  const sampled = clockUs();
  const clockComplete = state.startedAtUs !== null && sampled !== null && sampled >= state.startedAtUs;
  return Object.freeze({ version: 1, scope: "application-query-port", method, route, status, client,
    clockDomainId: requestCostClockDomainId ??= randomUUID(), clockSource: "node-process-hrtime",
    startedAtUs: clockComplete ? state.startedAtUs : null, completedAtUs: clockComplete ? sampled : null,
    clockCoverage: clockComplete ? "complete" : "unavailable",
    queriesStarted: state.queriesStarted, queriesCompleted: state.queriesCompleted, queriesFailed: state.queriesFailed,
    queriesInFlight: state.queriesInFlight, transactions: state.transactions, commits: state.commits, rollbacks: state.rollbacks,
    uncheckedClientCheckouts: state.uncheckedClientCheckouts, checkoutsInFlight: state.checkoutsInFlight,
    sqlStatements: unavailable ? null : state.statements, sqlWriteStatements: writes, observedAffectedRows: state.observedRows,
    affectedRows: rows, encodedPersistedBytes: bytes, committedEncodedPersistedBytes: committed,
    complete: !unavailable && writes !== null && rows !== null && bytes !== null && committed !== null });
}

const active = new AsyncLocalStorage<RequestTimingState>();
function appendSpan(timing: RequestTimingState, span: DatabaseTimingSpan): void {
  if (!timing.spans || timing.closed) return;
  if (timing.spans.length >= 64 || !Number.isFinite(span.durationMs) || !Number.isFinite(span.offsetMs)) {
    timing.droppedSpans++;
    return;
  }
  timing.spans.push(Object.freeze(span));
}
// pg may deliver callbacks from an existing socket resource. Cost attribution
// follows the submitting observation without altering legacy timing's scope.
const callbackCosts = new AsyncLocalStorage<DatabaseCostState | undefined>();
function currentDatabaseCost() { return callbackCosts.getStore() ?? active.getStore()?.cost; }
const observedResults = new WeakMap<object, ResultCost>();

export type TransactionTimingSummary = Readonly<{ transactions: number; waitMs: number; heldMs: number }>;
type TransactionTimingScope = { summary: { transactions: number; waitMs: number; heldMs: number }; closed: boolean; parent: TransactionTimingScope | undefined };
const transactionTimingScopes = new AsyncLocalStorage<TransactionTimingScope>();
const timingBoundMs = 86_400_000;

/** Observe completed shared-helper timings in a background scope without
 * replacing request accounting or reading the database. The existing hook
 * includes COMMIT/rollback and does not prove which outcome occurred. */
export async function observeTransactionTiming<T>(work: () => Promise<T>, observe: (summary: TransactionTimingSummary) => void): Promise<T> {
  const scope: TransactionTimingScope = { summary: { transactions: 0, waitMs: 0, heldMs: 0 }, closed: false,
    parent: transactionTimingScopes.getStore() };
  try { return await transactionTimingScopes.run(scope, work); }
  finally {
    scope.closed = true;
    try {
      const returned = observe(Object.freeze({ ...scope.summary }));
      if (observablePromise(returned)) void Promise.prototype.then.call(returned, () => undefined, () => undefined);
    } catch { /* Timing sinks cannot change transaction outcomes. */ }
  }
}

function recordScopedTransactionTiming(waitMs: number, totalMs?: number): void {
  if (!Number.isFinite(waitMs) || (totalMs !== undefined && !Number.isFinite(totalMs))) return;
  for (let scope = transactionTimingScopes.getStore(); scope; scope = scope.parent) {
    if (scope.closed) break;
    scope.summary.waitMs = Math.min(timingBoundMs, scope.summary.waitMs + Math.max(0, waitMs));
    if (totalMs !== undefined) {
      scope.summary.transactions = Math.min(1_000_000, scope.summary.transactions + 1);
      scope.summary.heldMs = Math.min(timingBoundMs, scope.summary.heldMs + Math.max(0, totalMs - waitMs));
    }
  }
}

/** A route that multiplexes fixed operations (the cloud PR route's `gh.*`) names the one this request runs, so timing
 * and slow-request logs attribute cost by operation. Only a member of the route's own fixed set is accepted, never
 * request data. The route template itself is unchanged everywhere. */
export function labelRequestOperation(operation: unknown, allowed: ReadonlySet<string>): void {
  const timing = active.getStore();
  if (timing && !timing.closed && typeof operation === "string" && allowed.has(operation)) timing.operation = operation;
}

/** Await a long poll's intended wait (a worker's prompt or environment poll). The slow-request line leaves this time
 * out, so a poll that waited as designed is not reported as slow; time spent beyond it still is. */
export async function heldOpen<T>(wait: Promise<T>): Promise<T> {
  const timing = active.getStore(), started = performance.now();
  try { return await wait; } finally {
    if (timing && !timing.closed) timing.heldOpenMs = (timing.heldOpenMs ?? 0) + performance.now() - started;
  }
}

let backgroundObserver: ((timing: RequestDatabaseTiming) => void) | undefined;

/** Receive database work done outside an open request: background loops, timers, LISTEN handlers and work that
 * outlives its request (stream callbacks). One observer at a time; the returned function removes it. */
export function observeBackgroundDatabaseTiming(observer: (timing: RequestDatabaseTiming) => void): () => void {
  backgroundObserver = observer;
  return () => { if (backgroundObserver === observer) backgroundObserver = undefined; };
}

const HELPER_FILE = /(?:^|\/)(?:db|db-retry|request-timing|database-wire-census)$/;
const ORIGIN_PART = /^[A-Za-z0-9_$.<>-]{1,96}$/;
/** Reduce a stack to the first frame outside the database helpers, as `<module path>:<function>`. Only static code
 * locations from this package's source or build tree are kept; never arguments, data or other packages' paths. */
export function databaseWorkOrigin(stack: string | undefined): string {
  for (const line of (stack ?? "").split("\n").slice(1)) {
    const frame = /^\s*at (?:async )?(?:(.+?) \()?(?:file:\/\/)?([^()]+?):\d+:\d+\)?$/.exec(line);
    if (!frame) continue;
    const file = frame[2]!.replaceAll("\\", "/");
    if (file.startsWith("node:") || file.includes("/node_modules/")) continue;
    const root = Math.max(file.lastIndexOf("/dist/") + 6, file.lastIndexOf("/src/") + 5);
    if (root < 6) continue;
    const module = file.slice(root).replace(/\.[cm]?[jt]sx?$/, "");
    if (HELPER_FILE.test(module)) continue;
    const name = frame[1]?.replace(/^new /, "") ?? "anonymous";
    if (!ORIGIN_PART.test(module.replaceAll("/", "_"))) return "unknown";
    return `${module}:${ORIGIN_PART.test(name) ? name : "anonymous"}`;
  }
  return "unknown";
}

/** Capture where a helper transaction came from, only when no open request will account for it. */
export function backgroundDatabaseOrigin(): string | undefined {
  const timing = active.getStore();
  if ((timing && !timing.closed) || !backgroundObserver) return undefined;
  const limit = Error.stackTraceLimit;
  let stack: string | undefined;
  try { Error.stackTraceLimit = 24; stack = new Error().stack; } catch { stack = undefined; } finally { Error.stackTraceLimit = limit; }
  return databaseWorkOrigin(stack);
}

function recordBackgroundTiming(origin: string | undefined, spans: DatabaseTimingSpan[]): void {
  const observer = backgroundObserver;
  if (!observer || origin === undefined) return;
  const timing = active.getStore(), detached = timing?.closedRoute;
  try {
    observer(Object.freeze({ version: 1, scope: "transaction-helpers-and-provider-locks",
      method: detached ? "DETACHED" : "BACKGROUND", route: detached ?? origin, ...(detached ? { operation: origin } : {}),
      status: "background", client: "other", spans: Object.freeze(spans.map(span => Object.freeze(span))), droppedSpans: 0 }));
  } catch { /* Telemetry cannot change a transaction's outcome. */ }
}

/** Attribute one shared-helper transaction to the request being served: its pool wait, and the remaining time it
 * held the connection. Work outside a request, or after it closed, goes to the background observer by `origin`.
 * `failed` is true when the helper rolled back and false when it committed; null when the caller cannot tell. */
export function recordTransactionTiming(waitMs: number, totalMs: number, origin?: string, failed: boolean | null = null): void {
  recordScopedTransactionTiming(waitMs, totalMs);
  const timing = active.getStore();
  if (!timing || timing.closed) {
    if (Number.isFinite(waitMs) && Number.isFinite(totalMs)) recordBackgroundTiming(origin, [
      { kind: "pool-wait", offsetMs: 0, durationMs: Math.max(0, waitMs), purpose: null, failed: false },
      { kind: "transaction", offsetMs: Math.max(0, waitMs), durationMs: Math.max(0, totalMs - waitMs), purpose: null, failed },
    ]);
    return;
  }
  timing.transactions += 1;
  timing.waitMs += waitMs;
  timing.heldMs += Math.max(0, totalMs - waitMs);
  const offset = Math.max(0, performance.now() - timing.started - totalMs);
  appendSpan(timing, { kind: "pool-wait", offsetMs: offset, durationMs: Math.max(0, waitMs), purpose: null, failed: false });
  appendSpan(timing, { kind: "transaction", offsetMs: offset + waitMs, durationMs: Math.max(0, totalMs - waitMs), purpose: null, failed });
}

/** Attribute an acquire outside the transaction helper. By default it ended
 * without a connection; manual lock owners also record successful acquires. */
export function recordPoolWait(waitMs: number, failed = true, origin?: string): void {
  recordScopedTransactionTiming(waitMs);
  const timing = active.getStore();
  if (!timing || timing.closed) {
    if (Number.isFinite(waitMs)) recordBackgroundTiming(origin, [{ kind: "pool-wait", offsetMs: 0, durationMs: Math.max(0, waitMs), purpose: null, failed }]);
    return;
  }
  timing.waitMs += waitMs;
  appendSpan(timing, { kind: "pool-wait", offsetMs: Math.max(0, performance.now() - timing.started - waitMs),
    durationMs: Math.max(0, waitMs), purpose: null, failed });
}

/** The verified session's client kind once authentication has run; otherwise the declared `X-Zeros-Client` family,
 * which can only select one of the fixed labels; otherwise other. Reads request state only. */
export function requestClient(user: unknown, header: string | undefined): RequestClient {
  const kind = data(data(user, "authentication"), "clientKind");
  if (kind === "ios" || kind === "android" || kind === "desktop" || kind === "web") return kind;
  if (!header || header.length > 160) return "other";
  const family = /^(ios|android|desktop|web)\//.exec(header)?.[1];
  return family === "ios" || family === "android" || family === "desktop" || family === "web" ? family : "other";
}

/** Log requests slower than `slowMs` once, by the template of the route that
 * handled them rather than the raw path, so identifiers and query strings
 * never enter operational logs. `txMs` and `waitMs` are sums over the
 * request's helper transactions and can exceed wall time when they overlap.
 * Streaming responses are timed until their handler returns. */
export function requestTiming(options: {
  slowMs: number;
  log?: (line: string) => void;
  costObserver?: (cost: RequestDatabaseCost) => void | Promise<void>;
  timingObserver?: (timing: RequestDatabaseTiming) => void | Promise<void>;
  databasePool?: Pool;
}): RequestTimingMiddleware {
  const log = options.log ?? ((line: string) => console.warn(line));
  const observer = options.costObserver;
  let pendingTimings = 0;
  const emitTiming = (summary: RequestDatabaseTiming) => {
    if (!options.timingObserver || pendingTimings >= 16) return;
    pendingTimings++;
    const done = () => { pendingTimings--; };
    try {
      const returned = options.timingObserver(summary);
      if (observablePromise(returned)) void Promise.prototype.then.call(returned, done, done);
      else done();
    } catch { done(); }
  };
  let pending = 0, dropped = 0, errors = 0;
  const emit = (summary: RequestDatabaseCost) => {
    if (!observer) return;
    if (pending >= 16) { dropped = Math.min(Number.MAX_SAFE_INTEGER, dropped + 1); return; }
    pending++;
    const release = (failed: boolean) => { pending--; if (failed) errors = Math.min(Number.MAX_SAFE_INTEGER, errors + 1); };
    try {
      const returned = observer(summary);
      if (observablePromise(returned)) void Promise.prototype.then.call(returned, () => release(false), () => release(true));
      else release(returned !== undefined);
    } catch { release(true); }
  };
  const middleware: MiddlewareHandler = async (c, next) => {
    const started = performance.now();
    const timing: RequestTimingState = { transactions: 0, heldMs: 0, waitMs: 0, closed: false, started, droppedSpans: 0,
      ...(options.timingObserver ? { spans: [] } : {}),
      ...(observer ? { cost: newDatabaseCost() } : {}) };
    let failed = false;
    try {
      if (observer && options.databasePool) {
        await callbackCosts.run(timing.cost, () => active.run(timing, async () => {
          const restorePool = observeRequestPool(options.databasePool!);
          try { await next(); } finally { restorePool?.(); }
        }));
      } else if (observer || callbackCosts.getStore()) await callbackCosts.run(timing.cost, () => active.run(timing, next));
      else await active.run(timing, next);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      timing.closed = true;
      const route = routePath(c) || "unmatched", operation = timing.operation;
      timing.closedRoute = route;
      const client = requestClient(c.get("user" as never), c.req.header("X-Zeros-Client"));
      if (timing.spans) emitTiming(Object.freeze({ version: 1, scope: "transaction-helpers-and-provider-locks",
        method: /^[A-Z]{3,7}$/.test(c.req.method) ? c.req.method : "OTHER", route, ...(operation ? { operation } : {}),
        status: !failed && c.finalized ? c.res.status : "error", client, spans: Object.freeze(timing.spans), droppedSpans: timing.droppedSpans,
        transactions: timing.transactions }));
      if (timing.cost) {
        timing.cost.closed = true;
        const summary = costSummary(timing.cost, /^[A-Z]{3,7}$/.test(c.req.method) ? c.req.method : "OTHER",
          route, !failed && c.finalized ? c.res.status : "error", client);
        emit(operation ? Object.freeze({ ...summary, operation }) : summary);
      }
      const ms = performance.now() - started;
      if (ms - (timing.heldOpenMs ?? 0) >= options.slowMs) {
        const method = /^[A-Z]{3,7}$/.test(c.req.method) ? c.req.method : "OTHER";
        const status = !failed && c.finalized ? String(c.res.status) : "error";
        log(
          `[http] slow ${method} ${route}${operation ? `#${operation}` : ""} ${status} ${Math.round(ms)}ms ` +
            `tx=${timing.transactions} txMs=${Math.round(timing.heldMs)} waitMs=${Math.round(timing.waitMs)} client=${client}` +
            (timing.heldOpenMs ? ` heldOpenMs=${Math.round(timing.heldOpenMs)}` : ""),
        );
      }
    }
  };
  return Object.assign(middleware, { costObserverStatus: () => Object.freeze({ enabled: Boolean(observer), pending, dropped, errors }) });
}
