import type {
  PrCommentResult,
  PrInlineReview,
  PrLineCommentInput,
  PrReviewTarget,
  PrReviewDiff,
  PrThreadReplyInput,
  PrThreadResolveInput,
} from "@zeros/protocol/github-review";
import { requestCloudGithubPrFor } from "./cloud-github-pr";
import { readCloudPr, readCloudPrReviewDiff } from "./cloud-pr-direct";
import { getActiveBridge } from "./bridge/active-bridge";
import { workspaceOp } from "./bridge/workspace-bridge";
import type { PrViewRevision } from "./git";

function request<T>(op: string, input: PrReviewTarget & { kind?: string }): Promise<T> {
  const cloud = requestCloudGithubPrFor(input.workspaceId, op, { ...input });
  if (cloud) return cloud as Promise<T>;
  const bridge = getActiveBridge();
  if (!bridge)
    return Promise.reject(
      new Error("Connect to the workspace to read or post review comments."),
    );
  // Two 8s metadata reads surround the 30s patch read. Each can retry once.
  const timeout = op === "gh.prReviewDiff" ? 120_000 : 60_000;
  // The view's revision binds a cloud write; the engine's own `gh` reads the PR as it is.
  const { revision: _revision, ...params } = input as typeof input & { revision?: unknown };
  return workspaceOp(bridge, op, params, timeout) as Promise<T>;
}
export function getPrInlineReview(
  input: PrReviewTarget,
): Promise<PrInlineReview> {
  // Conductor's model: this Mac reads a cloud PR's threads from GitHub itself; the control plane only when it cannot.
  const cloud = readCloudPr(input.workspaceId, "inline", input.prNumber,
    () => requestCloudGithubPrFor(input.workspaceId, "gh.prInlineReview", { ...input }) as Promise<PrInlineReview> | null);
  return cloud ?? request("gh.prInlineReview", input);
}
export function getPrReviewDiff(input: PrReviewTarget & { kind?: string }): Promise<PrReviewDiff> {
  // Conductor's model: this Mac reads a cloud PR's diff from GitHub itself; the control plane only when it cannot.
  const cloud = readCloudPrReviewDiff(input.workspaceId, input.prNumber,
    () => requestCloudGithubPrFor(input.workspaceId, "gh.prReviewDiff", { ...input }) as Promise<PrReviewDiff> | null);
  return cloud ?? request("gh.prReviewDiff", input);
}
// The same actor-bound cloud grant covers all comment kinds; an omitted kind remains a conversation comment.
export function postPrLineComment(
  input: PrLineCommentInput,
): Promise<PrCommentResult> {
  return request("gh.prComment", { ...input, kind: "line" });
}
/** `revision`: the inline snapshot the thread was read from; a cloud write applies to exactly that revision. */
export function replyPrReviewThread(
  input: PrThreadReplyInput & { revision?: PrViewRevision },
): Promise<PrCommentResult> {
  return request("gh.prComment", { ...input, kind: "reply" });
}
export function setPrReviewThreadResolved(
  input: PrThreadResolveInput & { revision?: PrViewRevision },
): Promise<void> {
  return request("gh.prComment", { ...input, kind: "resolve" });
}

/** An approving review of the shown revision; GitHub (Local) or the control plane (cloud) refuses a moved head. */
export function approvePr(
  input: PrReviewTarget & { revision: { headSha: string; baseSha: string } },
): Promise<PrCommentResult> {
  const { revision, ...target } = input;
  const cloud = requestCloudGithubPrFor(input.workspaceId, "gh.prComment", { ...input, kind: "approve" });
  if (cloud) return cloud as Promise<PrCommentResult>;
  return request("gh.prComment", { ...target, ...revision, kind: "approve" });
}
