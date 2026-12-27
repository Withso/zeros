// Development-only fixture for the Review Checks rows that open to show why a run failed, from its output or annotations,
// and a finished GitHub Actions run's job log.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { createRoot } from "react-dom/client";
import type { PrCheck, PrCheckAnnotations, PrCheckLog } from "../platform/git";
import type { ReviewProvider } from "../shell/pr/review-provider";
import { ReviewChecksSection } from "../shell/workbench/tabs/review-checks";
import { useReviewCheckAnnotations, useReviewCheckLogs } from "../shell/workbench/tabs/review-check-annotations";
import { TooltipProvider } from "../shared/ui/primitives/tooltip";

const check = (name: string, conclusion: string | null, extra: Partial<PrCheck> = {}): PrCheck => ({
  name,
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  detailsUrl: `https://github.com/example/fixture/actions/runs/1/job/${name}`,
  startedAt: 1_767_225_600_000,
  completedAt: conclusion ? 1_767_225_660_000 : null,
  ...extra,
});
const checks = [
  check("deploy", "startup_failure", { required: true, reason: "Job not started\nNo runner matches the label gpu.", checkRunId: 40 }),
  check("lint", "failure", { checkRunId: 41, rerunnable: true }),
  check("e2e", "cancelled", { checkRunId: 42 }),
  check("docs", "timed_out", { checkRunId: 43 }),
  check("legacy", "failure"),
  check("build", "success", { checkRunId: 44, rerunnable: true }),
];

// GitHub's annotations: lint's waits for the smoke to release it, e2e's fails and docs has none.
declare global {
  interface Window {
    __checkAnnotationReads: number[];
    __releaseCheckAnnotations: () => void;
    __checkLogReads: number[];
  }
}
window.__checkAnnotationReads = [];
window.__checkLogReads = [];
const stamp = (second: number) => `2026-01-01T00:${String(Math.floor(second / 60) % 60).padStart(2, "0")}:${String(second % 60).padStart(2, "0")}.0000000Z`;
// lint's log ends in a failure; build's is longer than the first view shows.
const lintLog = [
  "##[group]Run pnpm lint", "pnpm lint", "##[endgroup]", "> zeros@0.1.0 lint", "> eslint apps/desktop/src",
  "", "apps/desktop/src/renderer/shell/app-sidebar.tsx", "  174:3  error  'pendingGroupOf' is defined but never used  no-unused-vars",
  "", "✖ 1 problem (1 error, 0 warnings)", "##[error]Process completed with exit code 1.",
].map((line, n) => `${stamp(n)} ${line}`).join("\n");
const buildLog = Array.from({ length: 420 }, (_, n) => `${stamp(n)} ${n % 50 === 0 ? `##[group]Step ${n / 50 + 1}` : `vite building chunk ${n}`}`)
  .join("\n");
const held: Array<() => void> = [];
window.__releaseCheckAnnotations = () => held.splice(0).forEach((release) => release());
const provider = {
  cacheKey: "github:harness",
  hostOrigin: "github.com",
  getCheckAnnotations: (_target, checkRunId) => {
    window.__checkAnnotationReads.push(checkRunId);
    if (checkRunId === 42) return Promise.reject(new Error("unavailable"));
    if (checkRunId === 43) return Promise.resolve({ reason: null });
    return new Promise<PrCheckAnnotations>((resolve) =>
      held.push(() => resolve({ reason: "Process completed with exit code 1." })));
  },
  getCheckLog: (_target, checkRunId) => {
    window.__checkLogReads.push(checkRunId);
    return Promise.resolve<PrCheckLog>({ log: checkRunId === 41 ? lintLog : buildLog, truncated: false });
  },
} as Pick<ReviewProvider, "cacheKey" | "hostOrigin" | "getCheckAnnotations" | "getCheckLog"> as ReviewProvider;

function Checks() {
  const checkAnnotations = useReviewCheckAnnotations({ provider, workspaceId: "harness", prNumber: 7 });
  const checkLogs = useReviewCheckLogs({ provider, workspaceId: "harness", prNumber: 7 });
  return (
    <ReviewChecksSection
      data={{ checks, deployments: [], total: 6, passed: 1, failed: 5, pending: 0 }}
      loading={false}
      error={null}
      prNumber={7}
      branch="topic"
      onAddToChat={() => {}}
      onRetry={() => {}}
      checkAnnotations={checkAnnotations}
      checkLogs={checkLogs}
    />
  );
}

// ?partial: what a fine-grained GitHub token can read of the same checks.
function PartialChecks() {
  const jobs = checks.filter((c) => c.rerunnable);
  return (
    <ReviewChecksSection
      data={{ checks: jobs, deployments: [], total: 2, passed: 1, failed: 1, pending: 0,
        partial: { refused: ["statuses"], unseen: ["ci-ok"] } }}
      loading={false}
      error={null}
      prNumber={7}
      branch="topic"
      onAddToChat={() => {}}
      onRetry={() => {}}
      mergeableState="unstable"
      checksUrl="https://github.com/example/fixture/pull/7/checks"
    />
  );
}

createRoot(document.getElementById("root")!).render(
  <TooltipProvider>
    <main className="bg-bg1 text-fg1 min-h-screen p-10">
      <div className="mx-auto flex max-w-xl flex-col gap-3">
        {new URLSearchParams(location.search).has("partial") ? <PartialChecks /> : <Checks />}
      </div>
    </main>
  </TooltipProvider>,
);
