// When the usage limit that stopped a turn resets, from what Claude and Codex
// themselves send. No answer means no known time: the message then offers a
// plain Retry, so anything unclear is left out rather than guessed.

/** No plan limit runs longer than a month. A later time is not a usage limit's reset. */
const FURTHEST_MS = 32 * 24 * 60 * 60_000;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** Both agents send Unix seconds. Epoch milliseconds, or undefined unless it still lies ahead. */
function resetTime(value: unknown, now: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const at = Math.round(value < 10_000_000_000 ? value * 1_000 : value);
  return at > now && at - now <= FURTHEST_MS ? at : undefined;
}

/** Claude's `rate_limit_info`. It names the one limit that refused the request
 * (five-hour, weekly…). A spend limit is not a usage limit: waiting may not lift it. */
export function claudeLimitResetsAt(info: unknown, now = Date.now()): number | undefined {
  const limit = record(info);
  if (limit?.status !== "rejected" || limit.rateLimitType === "overage" || limit.errorCode || limit.limitScope) return undefined;
  return resetTime(limit.resetsAt, now);
}

interface CodexLimits { limitId?: unknown; primary?: unknown; secondary?: unknown; spendControlReached?: unknown; rateLimitReachedType?: unknown }

/** Codex sends a limit's windows sparsely: a null window is unchanged, not gone. Another limit replaces them all. */
export function mergeCodexLimits(previous: unknown, incoming: unknown): CodexLimits | undefined {
  const next = record(incoming), last = record(previous);
  if (!next) return last;
  if (!last || (next.limitId && last.limitId && next.limitId !== last.limitId)) return next;
  return { ...last, ...Object.fromEntries(Object.entries(next).filter(([, value]) => value !== null && value !== undefined)) };
}

/** Codex's account limits when it refuses a turn with `usageLimitExceeded`. Only a
 * full window can have refused it; with both full, the later reset is the one to wait for. */
export function codexLimitResetsAt(code: string | undefined, limits: unknown, now = Date.now()): number | undefined {
  const snapshot = record(limits);
  if (code !== "usageLimitExceeded" || !snapshot || snapshot.spendControlReached === true ||
      (snapshot.rateLimitReachedType && snapshot.rateLimitReachedType !== "rate_limit_reached")) return undefined;
  const full = [snapshot.primary, snapshot.secondary].map(record).filter((window) => Number(window?.usedPercent) >= 100);
  const resets = full.map((window) => resetTime(window?.resetsAt, now));
  // A full window without a time would still refuse the turn after the other one resets.
  return resets.length > 0 && resets.every((at) => at !== undefined) ? Math.max(...resets) : undefined;
}
