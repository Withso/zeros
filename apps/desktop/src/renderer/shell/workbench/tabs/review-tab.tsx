// ──────────────────────────────────────────────────────────
// ReviewView — the PR review surface (the Review tab's body)
// ──────────────────────────────────────────────────────────
//
// The header reads in rows (review-overview.tsx), then Overview / Description
// / Activity / Checks / Commits. Overview holds Git status (the branch on this
// machine, from the shared PR status island), PR status (the pull request on
// the host, with the one Merge) and Comments, beside the rail. All provider
// data flows through ONE live snapshot store (review-data.ts — stale-while-
// revalidate, event-bus + adaptive polling) behind the ReviewProvider seam
// (review-provider.ts). The published diff, where Post to PR works, stays one
// step from Overview's rail until posting moves to the Changes tab.
//
// Mounted ONLY for a workspace with a PR (ReviewSurface guards + renders the
// empty state). "Add to chat" drops composed text into the active chat's
// composer.

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Pencil } from "lucide-react";

import { gitDiff, type PR } from "../../../platform/git";
import { useGithubReview } from "@/renderer/features/code-review/use-github-review";
import {
  useWorkspaceStore,
  useWorkspaceDispatch,
} from "@/renderer/state/store";
import { notifyWorkspacesChanged } from "@/renderer/state/use-projects";
import { Button, ButtonShortcut, Textarea } from "@/renderer/shared/ui/primitives";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { ReviewDescriptionMarkdown } from "./review-description-markdown";
import { useCodeReview } from "@/renderer/features/code-review/use-code-review";
import { LatestGenerationFlight } from "@/renderer/shared/lib/latest-generation-flight";

import { parseUnifiedDiffFiles, type ChangedFile } from "./changes-parse";
import { useScrollMemoryRef } from "../../scroll-memory";
import { chatForAutoFix, setAutoFix, useAutoFix } from "../../pr/auto-fix";
import { usePrIslandKind } from "../../pr/pr-island-state-store";
import { registerPrWorkspaceCacheForget } from "../../pr/pr-cache-forget";
import { clearReviewPrStatusView, stabilizeReviewPrStatusView } from "../../pr/pr-status-stability";
import { claimWorkspaceGitAction, releaseWorkspaceGitAction, useWorkspaceGitActionClaim } from "../../pr/workspace-git-action-claims";
import {
  type ReviewMergeMethod,
  type ReviewProvider,
} from "../../pr/review-provider";
import { reviewFilesShowable, reviewFilesStillFresh } from "./review-files-freshness";
import {
  humanGitError,
  reviewReadFailure,
  reviewStatusPending,
  reviewStatusUnavailable,
  useReviewLiveData,
} from "./review-data";
import { useReviewGithubFailure } from "../../pr/review-github-failure";
import { githubAutoMergeReachable } from "../../../platform/cloud-github-pr";
import { mergeFailureToast } from "../../pr/merge-failure-toast";
import { useWaitForAllChecks } from "../../../features/settings/wait-for-all-checks";
import { activityCount, composerChatFor, derivePrStatusView, isPrStatusViewChecking, approvingViewer, reviewCommentViewer, summarizeChecks } from "./review-model";
import {
  githubPullRequestRepository,
  reviewCommentDocument,
  reviewCommentFileName,
  reviewCommentSourceKey,
  sortReviewComments,
  threadCommentItems,
  timelineCommentItems,
  type ReviewCommentItem,
} from "@/renderer/features/code-review/review-comment-reference";
import { CommentsSection, ReviewCommentsSkeleton } from "./review-comments";
import { reviewRepositoryLabel } from "./review-repository-label";
import { ErrorCallout } from "./review-shared-components";
import {
  PrStatusCard,
  ReviewHeaderLoading,
  ReviewOverviewLoading,
  ReviewHeader,
  ReviewKnownHeader,
  ReviewOverviewLayout,
  ReviewRail,
  ReviewSection,
  ReviewSubnav,
  SUBTAB_FRAME,
  type ReviewChangeCounts,
} from "./review-overview";
import { ReviewChangesSection } from "./review-changes";
import {
  WorkbenchEmptyState,
  WorkbenchTabToolbar,
  useWorkbenchStatusSource,
} from "../tab-status";
import { ReviewCommitsSection } from "./review-commits";
import { ReviewChecksSection } from "./review-checks";
import { useReviewCheckAnnotations, useReviewCheckLogs } from "./review-check-annotations";
import { useReviewCommitChats } from "./review-commit-chats";
import { ReviewTimelineSection } from "./review-timeline";
import type { ReviewSubtab } from "../tab-model";

let appendCounter = 0;

/** The sign-in probe answers a boolean, not an error. Give the gate one stable
 *  rejection so the banner names the connection like any refused read. */
const GITHUB_SIGNED_OUT = Object.assign(
  new Error("GitHub did not confirm a signed-in account."),
  { code: "NOT_AUTHENTICATED" },
);

// Published PR diffs are bounded per-workspace snapshots. The provider-backed PR
// model already uses stale-while-revalidate; matching that behavior here keeps
// the Changes count/list complete through workspace switches and deck eviction.
interface ReviewFilesSnapshot { files: ChangedFile[]; headSha?: string; baseSha?: string }
const EMPTY_REVIEW_FILES: ChangedFile[] = [];
const reviewFilesCache = new Map<string, ReviewFilesSnapshot>();
const MAX_REVIEW_FILE_SNAPSHOTS = 32;

/** Refresh generation + completion time of each cached diff, so a remount on
 *  an unchanged generation can skip re-pulling a base diff it just parsed.
 *  The explicit Retry path deletes the entry to force a pull. */
const reviewFilesMeta = new Map<string, { refreshKey: number; at: number }>();
const reviewFileRequests = new LatestGenerationFlight<ReviewFilesSnapshot>();
type ReviewFilesRevision = readonly [
  refreshKey: number,
  prHeadSha: string | undefined,
  prBaseSha: string | undefined,
  reviewHeadSha: string | undefined,
  reviewBaseSha: string | undefined,
];
interface ReviewFileRequestVersion {
  revision: ReviewFilesRevision;
  generation: number;
  validateResult: boolean;
  retry: boolean;
  consumers: number;
  promise?: Promise<ReviewFilesSnapshot>;
}
// Remote review polls can change the comparison without a Git refresh signal.
// Share one generation per observed revision, across consumers and remounts.
// Keep its promise through consumer publication, including the gap after the
// transport settles. Cancelled consumers cannot retire a version still in use.
const reviewFileRequestVersions = new Map<string, ReviewFileRequestVersion>();
let reviewFileRequestGeneration = 0;
const reviewFileRequestOwners = new Set<{
  workspaceId: string;
  key: string;
  cancelled: boolean;
}>();

registerPrWorkspaceCacheForget((workspaceId) => {
  for (const key of new Set([
    ...reviewFilesCache.keys(),
    ...reviewFilesMeta.keys(),
    ...reviewFileRequestVersions.keys(),
  ])) {
    const [, owner] = JSON.parse(key) as [string, string, number, string];
    if (owner !== workspaceId) continue;
    reviewFilesCache.delete(key);
    reviewFilesMeta.delete(key);
    reviewFileRequestVersions.delete(key);
    reviewFileRequests.forget(key);
  }
  for (const request of reviewFileRequestOwners) {
    if (request.workspaceId !== workspaceId) continue;
    request.cancelled = true;
    reviewFileRequests.forget(request.key);
    reviewFileRequestOwners.delete(request);
  }
});

function reviewFilesKey(providerKey: string, workspaceId: string, prNumber: number, baseBranch: string): string {
  return JSON.stringify([providerKey, workspaceId, prNumber, baseBranch]);
}

function cacheReviewFiles(
  key: string,
  snapshot: ReviewFilesSnapshot,
  refreshKey: number,
): void {
  reviewFilesCache.delete(key);
  reviewFilesCache.set(key, snapshot);
  reviewFilesMeta.set(key, { refreshKey, at: Date.now() });
  while (reviewFilesCache.size > MAX_REVIEW_FILE_SNAPSHOTS) {
    const oldest = reviewFilesCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    reviewFilesCache.delete(oldest);
    reviewFilesMeta.delete(oldest);
  }
}

// ── merge-method memory ──────────────────────────────────────

// ── main view ────────────────────────────────────────────────

export function ReviewView({
  provider,
  workspaceId,
  cwd,
  baseBranch,
  branch,
  prNumber,
  prUrl,
  repoSlug,
  refreshKey,
  active,
  agentWorking,
  sub,
  onSubChange,
  gitStatus,
  fixInstructions,
}: {
  provider: ReviewProvider;
  workspaceId: string;
  cwd: string;
  baseBranch: string;
  /** The workspace's head branch (labels + fix-check prompts). */
  branch: string;
  prNumber: number;
  prUrl: string | null;
  /** Workspace-list refresh scope after merge / ready writes. */
  repoSlug: string | null;
  refreshKey: number;
  /** Is the Review tab the visible workbench tab? Gates live polling. */
  active: boolean;
  /** An agent turn is reshaping this workspace, so Merge waits. */
  agentWorking: boolean;
  /** Owning worktree Review tab's durable inner destination. */
  sub: ReviewSubtab;
  /** Commit an explicit inner destination to the owning tab. */
  onSubChange: (sub: ReviewSubtab) => void;
  /** Overview's Git status card: the shared PR status island in its
   *  git-status presentation, owned by the surface that knows the workspace. */
  gitStatus?: React.ReactNode;
  /** The repository's Fix errors prompt, appended to failing-check briefs. */
  fixInstructions?: string;
}) {
  const repositoryLabel = reviewRepositoryLabel(workspaceId, repoSlug);
  const filesKey = reviewFilesKey(provider.cacheKey, workspaceId, prNumber, baseBranch);
  const { snap, refresh, postComment, merge, cancelAutoMerge, markReady, updateBody, updateTitle, rerunFailedChecks, approve } = useReviewLiveData({
    provider,
    workspaceId,
    prNumber,
    refreshKey,
    active,
  });
  const checkAnnotations = useReviewCheckAnnotations({
    provider,
    workspaceId,
    prNumber,
  });
  const checkLogs = useReviewCheckLogs({ provider, workspaceId, prNumber });
  const islandKind = usePrIslandKind(workspaceId, prNumber);
  const acting = useWorkspaceGitActionClaim(workspaceId);
  const [busy, setBusy] = useState(false);

  // One scroller hosts every sub-tab's body (the switch below swaps children
  // in place), and ReviewView itself remounts per workspace (key=workspace.id
  // upstream). Keyed memory per workspace+sub-tab restores the reader's place
  // both across sub-tab hops and across workspace round-trips.
  const bodyScrollRef = useScrollMemoryRef(
    JSON.stringify(["review", workspaceId, prNumber, sub]),
  );

  const dispatch = useWorkspaceDispatch();
  const activeChatId = useWorkspaceStore((s) => s.activeChatId);
  const chats = useWorkspaceStore((s) => s.chats);
  const autoFix = useAutoFix(workspaceId, cwd, prNumber, active);
  // Which chat made each commit: read only while a surface that names it shows.
  const commitChats = useReviewCommitChats(
    workspaceId,
    snap.commits,
    chats,
    active && (sub === "commits" || sub === "activity"),
  );
  const openChat = useCallback(
    (chatId: string) => dispatch({ type: "SET_ACTIVE_CHAT", id: chatId }),
    [dispatch],
  );
  const viewChecks = useCallback(() => onSubChange("checks"), [onSubChange]);
  const addToChat = useCallback(
    (text: string) => {
      appendCounter += 1;
      dispatch({
        type: "ENQUEUE_COMPOSER_APPEND",
        append: {
          id: `pr-review-${prNumber}-${appendCounter}`,
          text,
          chatId: activeChatId ?? null,
          source: "manual",
        },
      });
    },
    [dispatch, prNumber, activeChatId],
  );
  // Each comment becomes a composer pill backed by a small Markdown file, so
  // the agent reads the whole comment while the prompt stays short.
  const addCommentsToChat = useCallback(
    (items: readonly ReviewCommentItem[]) => {
      if (!items.length) return;
      const chatId = composerChatFor(chats, activeChatId);
      if (!chatId) {
        toast.info("Open a chat to add comments to it.");
        return;
      }
      // The PR URL names the base repository, so fork PRs read correctly.
      const repository = githubPullRequestRepository(snap.pr?.url || prUrl);
      appendCounter += 1;
      dispatch({
        type: "ENQUEUE_COMPOSER_APPEND",
        append: {
          id: `pr-review-${prNumber}-${appendCounter}`,
          text: "",
          chatId,
          source: "manual",
          attachments: items.map((item) => ({
            sourceKey: reviewCommentSourceKey(workspaceId, item.reference),
            name: reviewCommentFileName(item.reference),
            text: reviewCommentDocument(item, repository ?? githubPullRequestRepository(item.reference.url)),
            reference: item.reference,
          })),
        },
      });
    },
    [dispatch, prNumber, activeChatId, chats, workspaceId, snap.pr?.url, prUrl],
  );

  // ── published PR diff (Changes) — parent-owned so the sub-nav count and the
  //    section always agree; re-pulled on Git and remote comparison changes.
  // Seed the local diff from the last confirmed model for this workspace, unless the
  // PR's known head says that model belongs to another revision.
  const showableFiles = (retained: ReviewFilesSnapshot | undefined) =>
    reviewFilesShowable({ retained, publishedDiff: !!provider.getDiff, prHeadSha: snap.pr?.headSha }) ? retained : undefined;
  const [filesSnapshot, setFilesSnapshot] = useState<{
    key: string;
    files: ChangedFile[];
    headSha?: string;
    baseSha?: string;
    loading: boolean;
    error: unknown;
  }>(() => {
    const retained = showableFiles(reviewFilesCache.get(filesKey));
    return { key: filesKey, files: retained?.files ?? EMPTY_REVIEW_FILES, headSha: retained?.headSha, baseSha: retained?.baseSha,
      loading: !retained, error: null };
  });
  const cachedFiles = showableFiles(reviewFilesCache.get(filesKey));
  const files = useMemo(() => filesSnapshot.key === filesKey ? filesSnapshot.files : (cachedFiles?.files ?? EMPTY_REVIEW_FILES), [filesSnapshot, filesKey, cachedFiles]);
  const filesHeadSha = filesSnapshot.key === filesKey ? filesSnapshot.headSha : cachedFiles?.headSha;
  const filesBaseSha = filesSnapshot.key === filesKey ? filesSnapshot.baseSha : cachedFiles?.baseSha;
  const filesLoading =
    filesSnapshot.key === filesKey
      ? filesSnapshot.loading
      : cachedFiles === undefined;
  const filesError =
    filesSnapshot.key === filesKey ? filesSnapshot.error : null;
  const [filesReloadNonce, setFilesReloadNonce] = useState(0);
  const renamedPaths = useMemo(() => new Map(files.flatMap(file => file.oldPath ? [[file.oldPath, file.path] as const] : [])), [files]);
  const githubReview = useGithubReview({
    workspaceId: provider.family === "github" ? workspaceId : undefined,
    prNumber, cwd, active: active && (sub === "changes" || sub === "overview" || sub === "activity"),
    confirmedHeadSha: filesHeadSha, confirmedBaseSha: filesBaseSha, renamedPaths,
  });
  const reviewHeadSha = githubReview.snapshot?.headSha;
  const reviewBaseSha = githubReview.snapshot?.baseSha;
  // A published PR diff does not live in the worktree, so local refresh
  // generations (agent writes, builds) never re-download it; its head and base
  // SHAs are the comparison identity. A local base diff still follows them.
  const diffGeneration = provider.getDiff ? 0 : refreshKey;
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const retainedFiles = reviewFilesCache.get(filesKey);
    const shownFiles = reviewFilesShowable({ retained: retainedFiles, publishedDiff: !!provider.getDiff, prHeadSha: snap.pr?.headSha })
      ? retainedFiles : undefined;
    setFilesSnapshot({
      key: filesKey,
      files: shownFiles?.files ?? EMPTY_REVIEW_FILES,
      headSha: shownFiles?.headSha,
      baseSha: shownFiles?.baseSha,
      loading: shownFiles === undefined,
      error: null,
    });
    if (reviewFilesStillFresh({
      retained: retainedFiles, meta: reviewFilesMeta.get(filesKey), diffGeneration, publishedDiff: !!provider.getDiff,
      prHeadSha: snap.pr?.headSha, prBaseSha: snap.pr?.baseSha, reviewHeadSha, reviewBaseSha, now: Date.now(),
    })) {
      return;
    }
    const revision: ReviewFilesRevision = [
      diffGeneration,
      snap.pr?.headSha,
      snap.pr?.baseSha,
      reviewHeadSha,
      reviewBaseSha,
    ];
    const previousRequest = reviewFileRequestVersions.get(filesKey);
    const requestVersion: ReviewFileRequestVersion =
      previousRequest &&
      !previousRequest.retry &&
      previousRequest.revision.every(
        (value, index) => value === undefined || value === revision[index],
      )
        ? previousRequest
        : {
            revision,
            generation: ++reviewFileRequestGeneration,
            validateResult: false,
            retry: false,
            consumers: 0,
          };
    if (requestVersion === previousRequest) {
      // Metadata and the initial diff load in parallel. Learning a previously
      // unknown SHA does not invalidate that read; check its result instead.
      requestVersion.validateResult ||= requestVersion.revision.some(
        (value, index) => value !== revision[index],
      );
      requestVersion.revision = revision;
    }
    reviewFileRequestVersions.set(filesKey, requestVersion);
    const requestOwner = { workspaceId, key: filesKey, cancelled: false };
    reviewFileRequestOwners.add(requestOwner);
    requestVersion.consumers += 1;
    requestVersion.promise ??= reviewFileRequests
      .run(filesKey, requestVersion.generation, async () => {
        if (provider.getDiff) {
          const result = await provider.getDiff({ workspaceId, hostOrigin: provider.hostOrigin, reviewRef: String(prNumber) });
          return { files: parseUnifiedDiffFiles(result.patch), headSha: result.headSha, baseSha: result.baseSha };
        }
        const diff = await gitDiff({
          workspaceId,
          mode: "base",
          rawPatch: true,
        });
        return { files: parseUnifiedDiffFiles(diff.patch ?? "") };
      });
    void requestVersion.promise
      .then((nextFiles) => {
        if (
          cancelled ||
          requestOwner.cancelled ||
          reviewFileRequestVersions.get(filesKey) !== requestVersion
        )
          return;
        const [, prHead, prBase, reviewHead, reviewBase] = requestVersion.revision;
        if (
          provider.getDiff &&
          requestVersion.validateResult &&
          ((prHead && nextFiles.headSha !== prHead) ||
            (prBase && nextFiles.baseSha !== prBase) ||
            (reviewHead && nextFiles.headSha !== reviewHead) ||
            (reviewBase && nextFiles.baseSha !== reviewBase))
        ) {
          // This read predates the now-known comparison. Keep confirmed files
          // visible and start a fresh request without publishing the mismatch.
          requestVersion.retry = true;
          setFilesReloadNonce((nonce) => nonce + 1);
          return;
        }
        cacheReviewFiles(filesKey, nextFiles, diffGeneration);
        setFilesSnapshot({
          key: filesKey,
          files: nextFiles.files,
          headSha: nextFiles.headSha,
          baseSha: nextFiles.baseSha,
          loading: false,
          error: null,
        });
      })
      .catch((e) => {
        if (
          cancelled ||
          requestOwner.cancelled ||
          reviewFileRequestVersions.get(filesKey) !== requestVersion
        )
          return;
        setFilesSnapshot((current) =>
          current.key === filesKey
            ? { ...current, loading: false, error: reviewReadFailure(e) }
            : current,
        );
      })
      .finally(() => {
        reviewFileRequestOwners.delete(requestOwner);
        requestVersion.consumers -= 1;
        if (
          requestVersion.consumers === 0 &&
          reviewFileRequestVersions.get(filesKey) === requestVersion
        )
          reviewFileRequestVersions.delete(filesKey);
      });
    return () => {
      cancelled = true;
    };
  }, [active, provider, workspaceId, prNumber, baseBranch, filesKey, diffGeneration, filesReloadNonce, snap.pr?.headSha, snap.pr?.baseSha, reviewHeadSha, reviewBaseSha]);

  const pr = snap.pr;
  // A copy saved by an earlier launch, not yet confirmed by GitHub: it reads,
  // but its merge verdict and writes wait for the fresh read.
  const savedCopy = snap.restoredAt > 0;
  // The sign-in gate is the review's failure even when the published diff
  // was refused first: both are the same connection, named in the banner.
  const signedOut = snap.authed === false;
  const primaryError = useReviewGithubFailure(
    signedOut ? GITHUB_SIGNED_OUT : snap.error ?? filesError,
    { workspaceId, active, prUrl: snap.pr?.url || prUrl, prNumber },
  );
  const resourceError = useReviewGithubFailure(
    snap.resourceErrors.checks ??
      snap.resourceErrors.commits ??
      snap.resourceErrors.timeline ??
      (sub === "changes" ? githubReview.error : null),
    { workspaceId, active },
  );
  useWorkbenchStatusSource(
    {
      error: primaryError,
      pending: snap.refreshing || (!signedOut && filesLoading),
      primary: true,
      hasContent:
        !signedOut &&
        !!pr &&
        (sub === "changes"
          ? cachedFiles !== undefined || files.length > 0
          : sub === "commits"
            ? snap.commits !== null
            : sub === "checks"
              ? snap.checks !== null
              : sub === "activity"
                ? snap.timeline !== null
                : true),
      retry: async (request) => {
        // Only the person's Retry reads again a published diff the host could not produce for this revision.
        if (request?.explicit) provider.retryDiff?.({ workspaceId, hostOrigin: provider.hostOrigin, reviewRef: String(prNumber) });
        reviewFilesMeta.delete(filesKey);
        setFilesReloadNonce((n) => n + 1);
        await refresh();
      },
    },
    filesKey,
  );
  useWorkbenchStatusSource(
    {
      error: resourceError,
      pending:
        snap.refreshing ||
        (sub === "changes" && !!githubReview.source?.loading),
      retry: async () => {
        await Promise.allSettled([refresh(), githubReview.refresh()]);
      },
    },
    "review-resources",
  );
  const inlineViewer = githubReview.snapshot?.viewer;
  const commentViewer = useMemo(
    () => reviewCommentViewer({ login: snap.login, avatarUrl: snap.avatarUrl }, inlineViewer),
    [snap.login, snap.avatarUrl, inlineViewer],
  );
  const postAsViewer = useCallback(
    (body: string) => postComment(body, commentViewer),
    [postComment, commentViewer],
  );
  const checksSummary = summarizeChecks(snap.checks, snap.pr?.mergeableState);
  const inlineSnapshot = githubReview.snapshot;
  const threadsComplete =
    !!inlineSnapshot &&
    !inlineSnapshot.threadsTruncated &&
    inlineSnapshot.threads.every((thread) => !thread.commentsTruncated);
  const conversationCount = activityCount(snap.timeline, inlineSnapshot?.threads, threadsComplete);
  // The pull request's own totals; an older engine falls back to the diff.
  const changeCounts = useMemo<ReviewChangeCounts | null>(() => {
    const live = snap.pr;
    if (live && live.changedFiles != null && live.additions != null && live.deletions != null) {
      return { files: live.changedFiles, additions: live.additions, deletions: live.deletions };
    }
    if (filesLoading) return null;
    return files.reduce<ReviewChangeCounts>(
      (sum, file) => ({
        files: sum.files + 1,
        additions: sum.additions + (file.additions ?? 0),
        deletions: sum.deletions + (file.deletions ?? 0),
      }),
      { files: 0, additions: 0, deletions: 0 },
    );
  }, [snap.pr, files, filesLoading]);
  const waitForAllChecks = useWaitForAllChecks();
  const statusStabilityKey = `${workspaceId}#${provider.cacheKey}#${prNumber}@${snap.pr?.baseBranch ?? baseBranch}:${snap.pr?.headSha ?? "unknown"}`;
  const statusResolution = useMemo(() => {
    if (!snap.pr) return { view: null, coldChecking: false, mergeabilityChecking: false };
    const derived = derivePrStatusView({ pr: snap.pr, branch, checks: snap.checks, timeline: snap.timeline, fixInstructions, waitForAllChecks });
    const mergeabilityChecking = isPrStatusViewChecking(derived);
    const stable = stabilizeReviewPrStatusView(statusStabilityKey, derived);
    return { view: stable ?? derived, coldChecking: stable === null, mergeabilityChecking };
  }, [statusStabilityKey, snap.pr, branch, snap.checks, snap.timeline, fixInstructions, waitForAllChecks]);
  const statusView = statusResolution.view;
  const statusUnavailable = savedCopy ? !!snap.error : reviewStatusUnavailable(snap);
  const statusLoading = savedCopy
    ? !snap.error
    : reviewStatusPending(snap) || (statusResolution.coldChecking && !statusUnavailable);
  // Comments: the PR conversation, GitHub line comments, workspace comments
  // and code-scanning findings (the GitHub review source joins the last).
  const codeReview = useCodeReview({
    cwd,
    workspaceId,
    active: active && sub === "overview",
    refreshKey,
    external: githubReview.source,
  });
  // Unknown is not empty: Comments says it is reading, or that a read failed.
  const commentsLoading =
    (snap.timeline === null && !snap.resourceErrors.timeline) ||
    !!githubReview.source?.loading ||
    codeReview.loading;
  // Any source it couldn't fully read (a failed read, a refused GitHub
  // connection, annotations that didn't load, a truncated review). The
  // workbench banner owns the failure and its Retry; Comments only says so.
  const commentsIncomplete =
    !!snap.resourceErrors.timeline ||
    !!githubReview.error ||
    !!githubReview.notice ||
    !!codeReview.error ||
    !!codeReview.partial ||
    (provider.family === "github" && !!inlineSnapshot && !threadsComplete);
  // Overview's comment sources fail into the same banner as the PR's other
  // reads, with a Retry that reloads them; the header refresh doesn't.
  const commentSourceError = useReviewGithubFailure(
    sub === "overview" ? (githubReview.error ?? codeReview.error ?? null) : null,
    { workspaceId, active },
  );
  useWorkbenchStatusSource(
    {
      error: commentSourceError,
      pending: sub === "overview" && (!!githubReview.source?.loading || codeReview.loading),
      retry: async () => {
        await Promise.allSettled([githubReview.refresh(), codeReview.refresh()]);
      },
    },
    "review-comments",
  );
  const comments = useMemo(
    () =>
      sortReviewComments([
        ...timelineCommentItems(snap.timeline ?? [], prNumber),
        ...threadCommentItems(codeReview.threads, prNumber),
      ]),
    [snap.timeline, codeReview.threads, prNumber],
  );

  const runMerge = useCallback(
    async (method: ReviewMergeMethod) => {
      if (agentWorking || statusResolution.mergeabilityChecking || savedCopy) return;
      const owner = claimWorkspaceGitAction(workspaceId, { kind: "merge", behavior: "merge" });
      if (!owner) return;
      clearReviewPrStatusView(statusStabilityKey);
      setBusy(true);
      try {
        await merge(method);
        notifyWorkspacesChanged(repoSlug ?? undefined);
        toast.success(`PR #${prNumber} merged`);
      } catch (e) {
        mergeFailureToast(`Couldn’t merge PR #${prNumber}`, e, snap.pr?.url, humanGitError);
      } finally {
        setBusy(false);
        releaseWorkspaceGitAction(owner);
      }
    },
    [agentWorking, merge, prNumber, repoSlug, savedCopy, snap.pr?.url, statusResolution.mergeabilityChecking, statusStabilityKey, workspaceId],
  );

  const [approving, setApproving] = useState(false);
  const runApprove = useCallback(async () => {
    if (!approve || agentWorking || savedCopy) return;
    setApproving(true);
    try {
      await approve();
      toast.success(`Approved PR #${prNumber}`);
    } catch (e) {
      mergeFailureToast(`Couldn’t approve PR #${prNumber}`, e, snap.pr?.url, humanGitError,
        "Someone pushed to this PR after you loaded it, so Zeros didn't approve commits you haven't seen.");
    } finally {
      setApproving(false);
    }
  }, [agentWorking, approve, prNumber, savedCopy, snap.pr?.url]);
  const viewerLogin = commentViewer?.login ?? null;
  const approveOffer = useMemo(() => {
    const login = approve && !savedCopy ? approvingViewer(snap.pr, viewerLogin, snap.timeline) : null;
    return login ? { login, busy: approving, onApprove: () => void runApprove() } : null;
  }, [approve, approving, runApprove, savedCopy, snap.pr, snap.timeline, viewerLogin]);

  const runRerunFailed = useCallback(async () => {
    if (!rerunFailedChecks) return;
    try {
      const rerun = await rerunFailedChecks();
      if (rerun > 0) toast.success(rerun === 1 ? "Re-running 1 failed run" : `Re-running ${rerun} failed runs`);
      else toast.info("No failed runs to re-run", { description: "These checks come from apps Zeros can’t restart." });
    } catch (e) {
      toast.error("Couldn’t re-run the failed checks", { description: humanGitError(e) });
    }
  }, [rerunFailedChecks]);

  const runCancelAutoMerge = async () => {
    if (savedCopy || !cancelAutoMerge || !githubAutoMergeReachable(workspaceId)) return;
    const owner = claimWorkspaceGitAction(workspaceId, { kind: "cancel-auto-merge", behavior: "cancel-auto-merge" });
    if (!owner) return;
    clearReviewPrStatusView(statusStabilityKey);
    setBusy(true);
    try {
      await cancelAutoMerge();
      notifyWorkspacesChanged(repoSlug ?? undefined);
    } catch (e) {
      toast.error("Couldn’t cancel auto-merge", { description: humanGitError(e) });
    } finally {
      setBusy(false);
      releaseWorkspaceGitAction(owner);
    }
  };

  const runMarkReady = useCallback(async () => {
    if (savedCopy) return;
    const owner = claimWorkspaceGitAction(workspaceId, { kind: "ready-for-review", behavior: "ready" });
    if (!owner) return;
    clearReviewPrStatusView(statusStabilityKey);
    setBusy(true);
    try {
      await markReady();
      notifyWorkspacesChanged(repoSlug ?? undefined);
    } catch (e) {
      toast.error(`Couldn’t mark PR #${prNumber} as ready`, {
        description: humanGitError(e),
      });
    } finally {
      setBusy(false);
      releaseWorkspaceGitAction(owner);
    }
  }, [markReady, prNumber, repoSlug, savedCopy, statusStabilityKey, workspaceId]);

  // ── top-level gates ──
  if (signedOut) return <WorkbenchEmptyState type="review" />;
  if (!pr) {
    if (snap.error) {
      // The rows the workspace knows stay; the tab's banner names the failure
      // and offers Retry, and the body keeps the tab's one-line fallback.
      return (
        <div className="flex h-full min-h-0 flex-col" data-review-load-failed="">
          <WorkbenchTabToolbar>
            <ReviewKnownHeader
              prNumber={prNumber}
              repoSlug={repoSlug}
              hostLabel={provider.hostLabel}
              prUrl={prUrl}
              baseBranch={baseBranch}
              branch={branch}
            />
            <ReviewSubnav
              sub={sub}
              onSubChange={onSubChange}
              activityCount={null}
              commitsCount={null}
              checksCount={null}
              checks={summarizeChecks(null)}
            />
          </WorkbenchTabToolbar>
          <WorkbenchEmptyState type="review" />
        </div>
      );
    }
    return (
      <ReviewPendingShell
        branch={branch}
        baseBranch={baseBranch}
        prNumber={prNumber}
        repoSlug={repositoryLabel}
        sub={sub}
        onSubChange={onSubChange}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <WorkbenchTabToolbar>
        <ReviewHeader
          pr={pr}
          repoSlug={repositoryLabel}
          hostLabel={provider.hostLabel}
          prUrl={prUrl}
          changes={changeCounts}
          deployments={snap.checks?.deployments}
          autoFix={autoFix && {
            state: autoFix,
            onChange: (on) => void setAutoFix({ workspaceId, prNumber, chatId: chatForAutoFix(chats, activeChatId), on }),
          }}
          savedAt={savedCopy && snap.error ? snap.restoredAt : null}
          onRefresh={() => void refresh()}
          onSaveTitle={savedCopy ? null : updateTitle}
        />
        <ReviewSubnav
          sub={sub}
          onSubChange={onSubChange}
          activityCount={conversationCount}
          commitsCount={snap.commits?.length ?? null}
          checksCount={snap.checks?.total ?? null}
          checks={checksSummary}
        />
      </WorkbenchTabToolbar>
      {/* ── body ── */}
      <div ref={bodyScrollRef} className="min-h-0 flex-1 overflow-auto">
        {sub === "overview" && statusView && (
          <ReviewOverviewLayout
            gitStatus={gitStatus}
            prStatus={
              <PrStatusCard
                view={statusView}
                loading={statusLoading}
                unavailable={statusUnavailable}
                confirmed={!savedCopy}
                mergeabilityChecking={statusResolution.mergeabilityChecking}
                provider={provider}
                pr={pr}
                islandKind={islandKind}
                agentWorking={agentWorking}
                acting={acting?.behavior ?? null}
                busy={busy}
                commitCount={snap.commits?.length ?? null}
                baseBranch={pr.baseBranch}
                onMerge={(method) => void runMerge(method)}
                onCancelAutoMerge={pr.autoMerge && cancelAutoMerge && githubAutoMergeReachable(workspaceId) ? runCancelAutoMerge : undefined}
                onMarkReady={() => void runMarkReady()}
                onAddToChat={addToChat}
                approve={approveOffer}
              />
            }
            comments={
              <CommentsSection
                loading={commentsLoading}
                incomplete={commentsIncomplete}
                items={comments}
                owner={workspaceId}
                prNumber={prNumber}
                cwd={cwd}
                snapshotKey={JSON.stringify([provider.family, provider.hostOrigin, provider.cacheKey, workspaceId, repoSlug, cwd, prNumber])}
                onAddToChat={addCommentsToChat}
              />
            }
            detailsLoading={changeCounts === null}
            rail={
              <ReviewRail
                pr={pr}
                timeline={snap.timeline}
                changes={changeCounts}
                onOpenChanges={() => onSubChange("changes")}
              />
            }
          />
        )}
        {sub === "changes" && (
          <>
            <div className="border-border1 flex h-10 items-center border-b px-3">
              <Button variant="ghost" size="compact" className="text-fg2" onClick={() => onSubChange("overview")}>
                <ArrowLeft aria-hidden />
                Overview
              </Button>
            </div>
            <ReviewChangesSection
              key={JSON.stringify([provider.cacheKey, workspaceId, prNumber])}
              workspaceId={workspaceId}
              cwd={cwd}
              active={active && sub === "changes"}
              refreshKey={refreshKey}
              reviewExternal={githubReview.source}
              files={files}
              loading={filesLoading}
              error={null}
              baseBranch={baseBranch}
              onRetry={() => {
                reviewFilesMeta.delete(filesKey);
                setFilesReloadNonce((n) => n + 1);
              }}
            />
          </>
        )}
        {sub === "description" && (
          <div className={SUBTAB_FRAME}>
            <DescriptionSection key={pr.number} pr={pr} hostLabel={provider.hostLabel} onSave={savedCopy ? null : updateBody} />
          </div>
        )}
        {sub === "commits" && (
          <div className={SUBTAB_FRAME}>
            <ReviewCommitsSection
              commits={snap.commits}
              loading={snap.refreshing}
              error={null}
              prUrl={pr.url || prUrl}
              onRetry={() => void refresh()}
              chats={commitChats}
              onOpenChat={openChat}
              incoming={snap.commitsIncoming}
            />
          </div>
        )}
        {sub === "checks" && (
          <div className={SUBTAB_FRAME}>
            <ReviewChecksSection
              data={snap.checks}
              loading={snap.refreshing}
              error={null}
              prNumber={pr.number}
              branch={branch || pr.headBranch}
              onAddToChat={addToChat}
              onRetry={() => void refresh()}
              onRerunFailed={rerunFailedChecks && !savedCopy ? runRerunFailed : undefined}
              checkAnnotations={checkAnnotations}
              fixInstructions={fixInstructions}
              active={active}
              checkLogs={checkLogs}
              mergeableState={pr.mergeableState}
              checksUrl={`${pr.url || prUrl}/checks`}
            />
          </div>
        )}
        {sub === "activity" && (
          <ReviewTimelineSection
            pr={pr}
            prNumber={pr.number}
            commits={snap.commits}
            timeline={snap.timeline}
            loading={snap.refreshing}
            error={null}
            scrollKey={JSON.stringify([
              "review-timeline",
              workspaceId,
              pr.number,
            ])}
            hostLabel={provider.hostLabel}
            viewer={commentViewer}
            onAddCommentsToChat={addCommentsToChat}
            threads={githubReview.snapshot?.threads ?? null}
            threadsComplete={threadsComplete}
            cwd={cwd}
            onPostComment={postAsViewer}
            onRetry={() => void refresh()}
            checks={snap.checks}
            chats={commitChats}
            onOpenChat={openChat}
            onViewChecks={viewChecks}
          />
        )}
      </div>
    </div>
  );
}

/** Paint only workspace-owned PR identity during the first provider read: the
 * number and branches in their final rows, the sub-tabs, and skeletons where
 * the title and cards will land, so nothing moves when the pull request
 * arrives. It invents no provider state, title, counts or mergeability. */
function ReviewPendingShell({
  branch,
  baseBranch,
  prNumber,
  repoSlug,
  sub,
  onSubChange,
}: {
  branch: string;
  baseBranch: string;
  prNumber: number;
  repoSlug: string | null;
  sub: ReviewSubtab;
  onSubChange: (sub: ReviewSubtab) => void;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col" aria-busy="true">
      <ReviewHeaderLoading
        prNumber={prNumber}
        repoSlug={repoSlug}
        baseBranch={baseBranch}
        branch={branch}
      />
      <ReviewSubnav
        sub={sub}
        onSubChange={onSubChange}
        activityCount={null}
        commitsCount={null}
        checksCount={null}
        checks={summarizeChecks(null)}
      />
      <div className="min-h-0 flex-1">
        {sub === "overview" ? <ReviewOverviewLoading comments={<ReviewCommentsSkeleton />} baseBranch={baseBranch} /> : null}
      </div>
    </div>
  );
}

// ── description ──────────────────────────────────────────────

/** The body as Markdown, with Edit when the provider can write it. Saving
 * keeps the draft and says why if the write fails. */
function DescriptionSection({
  pr,
  hostLabel,
  onSave,
}: {
  pr: PR;
  hostLabel: string;
  onSave: ((body: string) => Promise<void>) | null;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    if (!onSave || draft == null || saving) return;
    setSaving(true);
    setError(null);
    try {
      await onSave(draft);
      setDraft(null);
    } catch (e) {
      setError(humanGitError(e));
    } finally {
      setSaving(false);
    }
  };
  const edit =
    onSave && draft == null ? (
      <Button
        variant="ghost"
        size="compact"
        className="text-fg2"
        onClick={() => {
          setError(null);
          setDraft(pr.body);
        }}
      >
        <Pencil aria-hidden />
        Edit
      </Button>
    ) : null;
  return (
    <ReviewSection title="Description" action={edit}>
      {draft != null ? (
        <div data-review-description-editor="" className="flex min-w-0 flex-col gap-2">
          <Textarea
            aria-label="Pull request description"
            value={draft}
            maxLength={60_000}
            autoFocus
            rows={12}
            className="min-h-48 font-mono text-xs leading-5"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void save();
              }
            }}
          />
          {error ? <ErrorCallout text={error} /> : null}
          <div className="flex items-center gap-2">
            <span className="text-fg3 text-3xxs flex-1 leading-4">Saves to {hostLabel}</span>
            <Button variant="ghost" size="compact" disabled={saving} onClick={() => setDraft(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              size="compact"
              aria-keyshortcuts="Meta+Enter Control+Enter"
              loading={saving}
              disabled={draft === pr.body}
              onClick={() => void save()}
            >
              Save
              <ButtonShortcut keys="⌘↵" />
            </Button>
          </div>
        </div>
      ) : pr.body.trim() ? (
        <div className="zeros-agent-md zeros-agent-md--panel [&_.zeros-md-prose>:first-child]:mt-0 [&_.zeros-md-prose>:last-child]:mb-0">
          <ReviewDescriptionMarkdown body={pr.body} baseRepositoryPrivate={pr.baseRepositoryPrivate} />
        </div>
      ) : (
        <p className="text-fg3 m-0 text-xs">No description yet.</p>
      )}
    </ReviewSection>
  );
}
