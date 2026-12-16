// Keep in sync with projectMergeState in apps/control-plane/src/cloud/github-api.ts, which deploys on its own and
// imports no workspace package.

import type { PR } from "./types";

/** GitHub's GraphQL pull request fields REST does not report, in the shape every PR read returns: the review
 * decision (null when the base branch requires none) and the merge queue entry (null when not queued; its 1-based
 * position null when GitHub did not report one). */
export function projectPrMergeState(
  pull: { reviewDecision?: unknown; mergeQueueEntry?: unknown } | null | undefined,
): Pick<PR, "reviewDecision" | "mergeQueue"> {
  if (!pull) return {};
  const decision = typeof pull.reviewDecision === "string" ? pull.reviewDecision.toLowerCase() : null;
  const entry = pull.mergeQueueEntry && typeof pull.mergeQueueEntry === "object"
    ? pull.mergeQueueEntry as { position?: unknown }
    : null;
  const position = entry?.position;
  return {
    reviewDecision:
      decision === "approved" || decision === "changes_requested" || decision === "review_required" ? decision : null,
    mergeQueue: entry
      ? { position: typeof position === "number" && Number.isSafeInteger(position) && position > 0 ? position : null }
      : null,
  };
}
