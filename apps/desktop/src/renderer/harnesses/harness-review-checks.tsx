// Development-only fixture for the Review Checks rows that open to show why a run failed, from its output or annotations.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { createRoot } from "react-dom/client";
import type { PrCheck, PrCheckAnnotations } from "../platform/git";
import type { ReviewProvider } from "../shell/pr/review-provider";
import { ReviewChecksSection } from "../shell/workbench/tabs/review-checks";
import { useReviewCheckAnnotations } from "../shell/workbench/tabs/review-check-annotations";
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
  check("lint", "failure", { checkRunId: 41 }),
  check("e2e", "cancelled", { checkRunId: 42 }),
  check("docs", "timed_out", { checkRunId: 43 }),
  check("legacy", "failure"),
  check("build", "success", { checkRunId: 44 }),
];

// GitHub's annotations: lint's waits for the smoke to release it, e2e's fails and docs has none.
declare global {
  interface Window {
    __checkAnnotationReads: number[];
    __releaseCheckAnnotations: () => void;
  }
}
window.__checkAnnotationReads = [];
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
} as Pick<ReviewProvider, "cacheKey" | "hostOrigin" | "getCheckAnnotations"> as ReviewProvider;

function Checks() {
  const checkAnnotations = useReviewCheckAnnotations({ provider, workspaceId: "harness", prNumber: 7, headSha: "a".repeat(40) });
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
    />
  );
}

createRoot(document.getElementById("root")!).render(
  <TooltipProvider>
    <main className="bg-bg1 text-fg1 min-h-screen p-10">
      <div className="mx-auto flex max-w-xl flex-col gap-3">
        <Checks />
      </div>
    </main>
  </TooltipProvider>,
);
