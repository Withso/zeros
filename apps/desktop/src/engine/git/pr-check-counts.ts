import type { PrCheck, PrChecksResult } from "./github";

const PASSED: ReadonlySet<string> = new Set(["success", "neutral", "skipped"]);
const NOT_PASSED: ReadonlySet<string> = new Set([
  "failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale", "error",
]);

export function prCheckCounts(checks: readonly PrCheck[]): Pick<PrChecksResult, "total" | "passed" | "failed" | "pending"> {
  return {
    total: checks.length,
    passed: checks.filter((check) => PASSED.has(check.conclusion ?? "")).length,
    failed: checks.filter((check) => NOT_PASSED.has(check.conclusion ?? "")).length,
    pending: checks.filter((check) => check.conclusion === null).length,
  };
}
