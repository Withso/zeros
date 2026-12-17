// Keep in sync with projectMergeState in apps/control-plane/src/cloud/github-api.ts, which deploys on its own and
// imports no workspace package.

import type { PR } from "./types";

/** GitHub's GraphQL pull request fields REST does not report, in the shape every PR read returns: the review
 * decision (null when the base branch requires none), the merge queue entry (null when not queued; its 1-based
 * position null when GitHub did not report one), and auto-merge: the armed request (null when off) and whether the
 * viewer may turn it on or off. An auto-merge field GitHub did not report stays absent. */
export function projectPrMergeState(
  pull: {
    reviewDecision?: unknown;
    mergeQueueEntry?: unknown;
    autoMergeRequest?: unknown;
    viewerCanEnableAutoMerge?: unknown;
    viewerCanDisableAutoMerge?: unknown;
  } | null | undefined,
): Pick<PR, "reviewDecision" | "mergeQueue" | "autoMerge" | "canEnableAutoMerge" | "canDisableAutoMerge"> {
  if (!pull) return {};
  const decision = typeof pull.reviewDecision === "string" ? pull.reviewDecision.toLowerCase() : null;
  const entry = pull.mergeQueueEntry && typeof pull.mergeQueueEntry === "object"
    ? pull.mergeQueueEntry as { position?: unknown }
    : null;
  const position = entry?.position;
  const request = pull.autoMergeRequest && typeof pull.autoMergeRequest === "object"
    ? pull.autoMergeRequest as { mergeMethod?: unknown; enabledAt?: unknown }
    : null;
  const method = typeof request?.mergeMethod === "string" ? request.mergeMethod.toLowerCase() : null;
  const enabledAt = typeof request?.enabledAt === "string" ? Date.parse(request.enabledAt) : NaN;
  return {
    reviewDecision:
      decision === "approved" || decision === "changes_requested" || decision === "review_required" ? decision : null,
    mergeQueue: entry
      ? { position: typeof position === "number" && Number.isSafeInteger(position) && position > 0 ? position : null }
      : null,
    ...("autoMergeRequest" in pull
      ? {
          autoMerge: request
            ? {
                method: method === "squash" || method === "merge" || method === "rebase" ? method : null,
                enabledAt: Number.isFinite(enabledAt) ? enabledAt : null,
              }
            : null,
        }
      : {}),
    ...(typeof pull.viewerCanEnableAutoMerge === "boolean" ? { canEnableAutoMerge: pull.viewerCanEnableAutoMerge } : {}),
    ...(typeof pull.viewerCanDisableAutoMerge === "boolean" ? { canDisableAutoMerge: pull.viewerCanDisableAutoMerge } : {}),
  };
}
