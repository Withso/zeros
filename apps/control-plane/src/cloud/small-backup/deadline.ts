const SAVE_LIMIT = 5_000;
export type Budget = { signal: AbortSignal; end: number; check(): void };

// The stop must be free to continue even when a transport ignores abort.
// Recheck the monotonic clock at publication too, before a late callback
// can do anything, including when the timer hasn't had a turn yet.
export async function withinBudget<T>(wake: AbortSignal | undefined, run: (budget: Budget) => Promise<T>, limit = SAVE_LIMIT): Promise<T> {
  const end = performance.now() + limit;
  const timeout = AbortSignal.timeout(limit);
  const signal = wake ? AbortSignal.any([wake, timeout]) : timeout;
  function check() {
    if (wake?.aborted) throw new Error("backup_wake");
    if (timeout.aborted || performance.now() >= end) throw new Error("backup_timeout");
  }
  check();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(new Error("backup_cancelled"));
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const result = await Promise.race([cancelled, run({ signal, end, check })]);
    check();
    return result;
  } catch {
    check();
    throw new Error("backup_inconsistent");
  } finally { signal.removeEventListener("abort", abort); }
}
