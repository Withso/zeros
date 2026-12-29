import { poll } from "./io";
import { PromotionError, requireCheck } from "./contracts";

export const REQUIRED_CI = [
  { file: "preflight.yml", name: "Preflight" },
  { file: "codeql.yml", name: "CodeQL" },
] as const;
export type RequiredWorkflow = { readonly file: string; readonly name: string };
type Candidate = { repository: string; sourceSha: string; releaseBranch?: string };
type WorkflowRun = {
  id: number; run_attempt: number; name: string; path: string; head_sha: string; head_branch: string;
  status: string; conclusion: string | null; event: string;
  repository: { full_name: string }; head_repository: { full_name: string };
};
/** `failed` names a newest run/attempt that already concluded without
 * success; only a fail-fast wait acts on it (a rerun is a newer attempt). */
export type RequiredCIEvidence = Array<{ workflow: string; runId: number; attempt: number; succeeded: boolean; failed?: string; warning?: string }>;

export function requiredCIEvidence(candidate: Candidate, file: string, name: string, value: unknown): RequiredCIEvidence[number] {
  const response = value as { total_count?: unknown; workflow_runs?: unknown } | null;
  requireCheck(response && Number.isSafeInteger(response.total_count) && Number(response.total_count) >= 0 && Number(response.total_count) <= 100 &&
    Array.isArray(response.workflow_runs) && response.workflow_runs.length === response.total_count, "Required CI history is unavailable or exceeds its bound");
  // Only full CI for a numbered release can reuse another push. Alpha admission and
  // publication receipts still depend on the newest attempt.
  const release = /^release\/\d+\.\d+\.\d+$/.test(candidate.releaseBranch ?? "") &&
    REQUIRED_CI.some(check => check.file === file && check.name === name);
  const runs = (response.workflow_runs as WorkflowRun[]).filter(run => run && run.head_sha === candidate.sourceSha &&
    run.repository?.full_name === candidate.repository && run.head_repository?.full_name === candidate.repository &&
    run.path === `.github/workflows/${file}` && run.name === name &&
    (release ? run.event === "push" && (run.head_branch === "main" || run.head_branch === candidate.releaseBranch)
      : ["push", "pull_request", "merge_group"].includes(run.event)) &&
    Number.isSafeInteger(run.id) && run.id > 0 && Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0)
    .sort((left, right) => right.id - left.id || right.run_attempt - left.run_attempt);
  const latest = runs[0];
  // GitHub normally returns one row per run. Never take an older attempt from a repeated ID.
  const passed = (run: WorkflowRun) => run.status === "completed" && run.conclusion === "success";
  const selected = release ? runs.find((run, i) => run.id !== runs[i - 1]?.id && passed(run)) ?? latest : latest;
  const succeeded = !!selected && passed(selected);
  const red = latest?.status === "completed" && !["success", "cancelled", "skipped", "neutral"].includes(latest.conclusion ?? "");
  const warning = release && red
    ? `The newest ${name} run ${latest.id} attempt ${latest.run_attempt} ` +
      (latest.conclusion === "failure" ? "failed." : `concluded ${latest.conclusion ?? "without a conclusion"}.`) +
      (succeeded ? ` Using successful run ${selected.id} attempt ${selected.run_attempt} for the same commit.` : "")
    : undefined;
  return { workflow: name, runId: selected?.id ?? 0, attempt: selected?.run_attempt ?? 0, succeeded,
    ...(warning ? { warning } : {}),
    ...(latest?.status === "completed" && !succeeded ? { failed: String(latest.conclusion ?? "without a conclusion") } : {}) };
}

export function assertRequiredCI(evidence: RequiredCIEvidence, required: readonly RequiredWorkflow[] = REQUIRED_CI,
  failure = "Exact-source Preflight and CodeQL must both succeed before any provider or feed mutation"): void {
  requireCheck(evidence.length === required.length && required.every(check => evidence.some(item => item.workflow === check.name && item.succeeded)),
    failure);
}

/** `failFast` stops as soon as a required run has concluded without success,
 * instead of polling the full window for a rerun. Automatic Alpha uses it: a
 * waiting runtime job holds the Alpha publication lock, and a new push to
 * main, not a release rerun, is the recovery. */
export async function waitForRequiredCI(read: () => Promise<RequiredCIEvidence>,
  options: Parameters<typeof poll>[1] & { failFast?: boolean } = {}, required: readonly RequiredWorkflow[] = REQUIRED_CI) {
  const { failFast = false, ...pollOptions } = options;
  return poll(async () => {
    const evidence = await read();
    if (required.every(check => evidence.some(item => item.workflow === check.name && item.succeeded))) return evidence;
    const failed = failFast ? evidence.find(item => item.failed && required.some(check => check.name === item.workflow)) : undefined;
    if (failed) throw new PromotionError(`Exact-source ${failed.workflow} run ${failed.runId} attempt ${failed.attempt} concluded ${failed.failed}; ` +
      "stopping now instead of waiting for a rerun. A new push to main ships the next candidate.");
    return false;
  }, { attempts: 660, timeoutMs: 110 * 60_000, ...pollOptions });
}
