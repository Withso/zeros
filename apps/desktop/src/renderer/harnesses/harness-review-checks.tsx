// Development-only fixture for the Review Checks rows that open to show why a run failed.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { createRoot } from "react-dom/client";
import type { PrCheck } from "../platform/git";
import { ReviewChecksSection } from "../shell/workbench/tabs/review-checks";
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
  check("deploy", "startup_failure", { required: true, reason: "Job not started\nNo runner matches the label gpu." }),
  check("lint", "failure"),
  check("build", "success"),
];

createRoot(document.getElementById("root")!).render(
  <TooltipProvider>
    <main className="bg-bg1 text-fg1 min-h-screen p-10">
      <div className="mx-auto flex max-w-xl flex-col gap-3">
        <ReviewChecksSection
          data={{ checks, deployments: [], total: 3, passed: 1, failed: 2, pending: 0 }}
          loading={false}
          error={null}
          prNumber={7}
          branch="topic"
          onAddToChat={() => {}}
          onRetry={() => {}}
        />
      </div>
    </main>
  </TooltipProvider>,
);
