/** Where a native turn failed, as closed classes only: program constants and native error class names, codes, HTTP
 * statuses and process exit signals. Never provider text, paths, ids or values, so the worker may write them to the
 * turn's failure notice and its journal. */
export type TurnFailureDiagnostics = {
  /** The driver step that failed, e.g. `host_exited` or `run_error_event`. */
  reason: string;
  name?: string; code?: string; status?: number;
  /** The host process's exit, when it ended the turn. */
  signal?: string; exitCode?: number;
  /** The host request that failed or timed out. */
  method?: string;
};

const REASON = /^[a-z][a-z0-9_]{0,63}$/;
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const CODE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const SIGNAL = /^SIG[A-Z0-9]{1,12}$/;
const KEY = Symbol("turn-failure-diagnostics");

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? value as Record<string, unknown> : {};
const closed = (value: unknown, pattern: RegExp): string | undefined => typeof value === "string" && pattern.test(value) ? value : undefined;

/** Only the closed fields of `value`, or undefined when its reason is not one. */
export function closedTurnFailure(value: unknown): TurnFailureDiagnostics | undefined {
  const row = record(value), reason = closed(row.reason, REASON);
  if (!reason) return undefined;
  const name = closed(row.name, NAME), code = closed(row.code, CODE), method = closed(row.method, REASON), signal = closed(row.signal, SIGNAL);
  return { reason, ...(name && name !== "Error" ? { name } : {}), ...(code ? { code } : {}),
    ...(Number.isSafeInteger(row.status) && (row.status as number) >= 100 && (row.status as number) < 600 ? { status: row.status as number } : {}),
    ...(signal ? { signal } : {}), ...(Number.isSafeInteger(row.exitCode) && (row.exitCode as number) >= 0 && (row.exitCode as number) < 256 ? { exitCode: row.exitCode as number } : {}),
    ...(method ? { method } : {}) };
}

/** The native class, code and status an error carries, as closed fields. */
export function nativeFailureFields(error: unknown): Pick<TurnFailureDiagnostics, "name" | "code" | "status"> {
  const row = record(error), found = closedTurnFailure({ reason: "native", name: row.name, code: row.code, status: row.status ?? row.httpStatusCode });
  const { reason: _reason, ...fields } = found!;
  return fields;
}

/** Marks `error` with where the turn failed; the first mark wins, so a lower layer's more specific reason survives. */
export function withTurnFailure<E>(error: E, diagnostics: TurnFailureDiagnostics | undefined): E {
  const closedValue = closedTurnFailure(diagnostics);
  if (closedValue && error && typeof error === "object" && !(KEY in error)) Object.defineProperty(error, KEY, { value: closedValue });
  return error;
}

export function turnFailureOf(error: unknown): TurnFailureDiagnostics | undefined {
  return error && typeof error === "object" ? (error as { [KEY]?: TurnFailureDiagnostics })[KEY] : undefined;
}

/** One journal field list: `reason=<reason>[ name=…][ native_code=…][ status=…][ signal=…][ exit=…][ method=…]`. */
export function turnFailureFields(diagnostics: TurnFailureDiagnostics): string {
  const { reason, name, code, status, signal, exitCode, method } = diagnostics;
  return [`reason=${reason}`, name && `name=${name}`, code && `native_code=${code}`, status !== undefined && `status=${status}`,
    signal && `signal=${signal}`, exitCode !== undefined && `exit=${exitCode}`, method && `method=${method}`].filter(Boolean).join(" ");
}
