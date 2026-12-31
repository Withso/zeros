// ──────────────────────────────────────────────────────────
// review-provider — the host-neutral seam under the Review tab
// ──────────────────────────────────────────────────────────
//
// Everything the Review surface reads or writes goes through ONE typed
// interface (`ReviewProvider`) instead of calling the GitHub façade directly.
// Today the only implementation is GitHub (delegating to `@/renderer/platform/git`, which
// rides the engine bridge → Octokit); GitLab / Bitbucket land later by adding
// a provider here and teaching `resolveReviewProvider` to pick it from the
// workspace's origin host — zero changes in the UI or the live-data store.
//
// The wire types (PR / PrChecksResult / PrCommitSummary / PrTimelineItem) are
// intentionally provider-neutral already — "PR" reads as "merge request" for
// GitLab without loss — so they stay the shared vocabulary rather than gaining
// a parallel copy.

import {
  ghAuthStatus,
  ghPrAutoMerge,
  ghPrChecks,
  ghPrCheckAnnotations,
  ghPrCheckLog,
  ghPrComment,
  ghPrCommits,
  ghPrGet,
  ghPrMarkReady,
  ghPrUpdate,
  ghPrMerge,
  ghPrReviews,
  ghPrRerunFailed,
  type AuthStatusResult,
  type PR,
  type PrChecksResult,
  type PrCheckAnnotations,
  type PrCheckLog,
  type PrCommitSummary,
  type PrTimelineItem,
} from "../../platform/git";
import { approvePr, getPrReviewDiff } from "../../platform/github-review";
import { retryCloudPrReviewDiff } from "../../platform/cloud-pr-direct";
import { GITHUB_MERGE_METHOD_LABELS } from "../../platform/pr-merge-method";
import { noticeBranchDeletion } from "./branch-deletion-notice";
import type { PrReviewDiff } from "@zeros/protocol/github-review";

export type ForgeFamily =
  | "github"
  | "gitlab"
  | "bitbucket-cloud"
  | "bitbucket-server";

/** Provider-defined identifier. Its vocabulary is intentionally not a shared
 * union: GitLab exposes a project policy and Bitbucket has no rebase method. */
export type ReviewMergeMethod = string;

export interface ReviewMergeMethodOption {
  id: ReviewMergeMethod;
  label: string;
}

/** Identifies one reviewable unit (a PR / MR) inside a workspace. */
export interface ReviewTarget {
  workspaceId: string;
  /** Canonical provider instance host, so a target can never be silently sent
   * through the wrong adapter. */
  hostOrigin: string;
  /** Number shown in the provider's web URL. For GitLab this is the project-
   * scoped iid, never the instance-global id. */
  reviewRef: string;
  /** Writes: the head and base the clicked view shows, checked before the write applies. */
  revision?: { headSha?: string; baseSha?: string };
}

export interface ReviewProviderCapabilities {
  reviewNoun: "pull request" | "merge request";
  /** Repository-effective options; UI renders this list rather than assuming
   * GitHub's three merge strategies. */
  mergeMethods: readonly ReviewMergeMethodOption[];
}

export interface ReviewProvider {
  family: ForgeFamily;
  /** Canonical hostname for this adapter instance. */
  hostOrigin: string;
  /** Exact-key cache partition, including the provider instance. */
  cacheKey: string;
  /** Human label for the external host ("GitHub"). */
  hostLabel: string;
  capabilities: ReviewProviderCapabilities;
  authStatus(workspaceId?: string): Promise<AuthStatusResult>;
  getPr(target: ReviewTarget): Promise<PR>;
  getChecks(target: ReviewTarget): Promise<PrChecksResult>;
  /** A failed check run's annotations, read when someone opens a check without a reason. */
  getCheckAnnotations?(target: ReviewTarget, checkRunId: number): Promise<PrCheckAnnotations>;
  /** A GitHub Actions job's log, read when someone opens its check. */
  getCheckLog?(target: ReviewTarget, checkRunId: number): Promise<PrCheckLog>;
  getCommits(target: ReviewTarget): Promise<PrCommitSummary[]>;
  /** Reviews + conversation comments, oldest-first. */
  getTimeline(target: ReviewTarget): Promise<PrTimelineItem[]>;
  /** Published diff with a verified head; required before posting line comments. */
  getDiff?(target: ReviewTarget): Promise<PrReviewDiff>;
  /** An explicit Retry: a published diff the host could not produce for this revision is read once more. */
  retryDiff?(target: ReviewTarget): void;
  addComment(
    target: ReviewTarget,
    body: string,
  ): Promise<{ id: number; url: string }>;
  merge(target: ReviewTarget, method: ReviewMergeMethod): Promise<{ sha: string }>;
  cancelAutoMerge?(target: ReviewTarget): Promise<void>;
  markReady(target: ReviewTarget): Promise<PR>;
  /** Replace the description; Description offers Edit only when present. */
  updateBody?(target: ReviewTarget, body: string): Promise<PR>;
  /** Rename the pull request; the header title is editable only when present. */
  updateTitle?(target: ReviewTarget, title: string): Promise<PR>;
  /** Start the head commit's failed runs again; Checks offers Re-run failed
   *  only when present. */
  rerunFailedChecks?(target: ReviewTarget, headSha: string): Promise<{ rerun: number }>;
  /** Submit an approving review of the target's revision; Review offers Approve only when present. */
  approve?(target: ReviewTarget): Promise<void>;
}

function githubPrNumber(target: ReviewTarget): number {
  if (target.hostOrigin !== "github.com" || !/^[1-9]\d*$/.test(target.reviewRef)) {
    throw new Error("Invalid GitHub review target");
  }
  const prNumber = Number(target.reviewRef);
  if (!Number.isSafeInteger(prNumber)) {
    throw new Error("Invalid GitHub pull request number");
  }
  return prNumber;
}

function githubArgs(target: ReviewTarget): {
  workspaceId: string;
  prNumber: number;
  revision?: { headSha?: string; baseSha?: string };
} {
  return {
    workspaceId: target.workspaceId,
    prNumber: githubPrNumber(target),
    ...(target.revision ? { revision: target.revision } : {}),
  };
}

const githubProvider: ReviewProvider = {
  family: "github",
  hostOrigin: "github.com",
  cacheKey: "github:github.com",
  hostLabel: "GitHub",
  capabilities: {
    reviewNoun: "pull request",
    mergeMethods: [
      { id: "squash", label: GITHUB_MERGE_METHOD_LABELS.squash },
      { id: "merge", label: GITHUB_MERGE_METHOD_LABELS.merge },
      { id: "rebase", label: GITHUB_MERGE_METHOD_LABELS.rebase },
    ],
  },
  authStatus: (workspaceId) => ghAuthStatus(workspaceId),
  getPr: (target) => ghPrGet(githubArgs(target)),
  getChecks: (target) => ghPrChecks(githubArgs(target)),
  getCheckAnnotations: (target, checkRunId) => ghPrCheckAnnotations({ ...githubArgs(target), checkRunId }),
  getCheckLog: (target, checkRunId) => ghPrCheckLog({ ...githubArgs(target), checkRunId }),
  getCommits: (target) => ghPrCommits(githubArgs(target)),
  getTimeline: (target) => ghPrReviews(githubArgs(target)),
  getDiff: (target) => getPrReviewDiff(githubArgs(target)),
  // Only a cloud PR's diff is remembered as one GitHub could not produce; a Local read keeps nothing to forget.
  retryDiff: (target) => retryCloudPrReviewDiff(target.workspaceId, githubPrNumber(target)),
  addComment: (target, body) =>
    ghPrComment({ ...githubArgs(target), body }),
  merge: (target, method) => {
    if (method !== "squash" && method !== "merge" && method !== "rebase") {
      throw new Error(`Unsupported GitHub merge method: ${method}`);
    }
    return ghPrMerge({ ...githubArgs(target), method }).then((result) => {
      noticeBranchDeletion(result);
      return result;
    });
  },
  cancelAutoMerge: async (target) => {
    await ghPrAutoMerge({ ...githubArgs(target), enable: false });
  },
  markReady: (target) => ghPrMarkReady(githubArgs(target)),
  updateBody: (target, body) => ghPrUpdate({ ...githubArgs(target), body }),
  updateTitle: (target, title) => ghPrUpdate({ ...githubArgs(target), title }),
  rerunFailedChecks: (target, headSha) => ghPrRerunFailed({ ...githubArgs(target), headSha }),
  approve: async (target) => {
    const { headSha, baseSha } = target.revision ?? {};
    if (!headSha || !baseSha) throw new Error("Refresh the pull request before approving it.");
    await approvePr({ workspaceId: target.workspaceId, prNumber: githubPrNumber(target), revision: { headSha, baseSha } });
  },
};

/** Pick the provider for an explicit workspace origin host. Unsupported hosts
 * return null; they must never fall through to GitHub with misleading auth UI
 * or API traffic. */
export function resolveReviewProvider(
  originHost: string | null | undefined,
): ReviewProvider | null {
  const host = originHost?.trim().toLowerCase().replace(/\.$/, "") ?? "";
  return host === "github.com" ||
    host === "www.github.com" ||
    host === "ssh.github.com"
    ? githubProvider
    : null;
}
