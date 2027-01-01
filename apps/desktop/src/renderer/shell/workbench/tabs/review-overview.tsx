// ──────────────────────────────────────────────────────────
// Review Overview — the header rows, sub-tabs and the Overview body
// ──────────────────────────────────────────────────────────
//
// The pull request reads top down: its header in rows, then Overview's Git
// status (the branch on this machine), PR status (the pull request on the
// host, with the one Merge) and Comments (people, review apps, agents and
// code scanning), with the rail beside them. Below the rail's container width it
// folds into Details after PR status.

import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  CircleCheck,
  CircleDot,
  CircleX,
  Clock,
  Copy,
  ExternalLink,
  FileDiff,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Globe,
  MessageSquare,
  MoreHorizontal,
} from "lucide-react";

import { AUTO_FIX_WORDS } from "../../../../../shared/auto-fix";
import type { PR, PrDeployment, PrLabel, PrPerson, PrTimelineItem } from "../../../platform/git";
import {
  GITHUB_MERGE_METHODS,
  GITHUB_REVIEW_KEY,
  readPreferredMergeMethod,
  savePreferredMergeMethod,
  selectMergeMethod,
} from "../../../platform/pr-merge-method";
import {
  Badge,
  Button,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
  Tabs,
  TabsList,
  TabsTrigger,
  Tooltip,
} from "@/renderer/shared/ui/primitives";
import { SplitButton } from "@/renderer/shared/ui/primitives/split-button";
import { Popover, PopoverContent, PopoverTrigger } from "@/renderer/shared/ui/primitives/popover";
import { SkeletonLine } from "@/renderer/shared/ui/primitives/skeleton";
import { Switch } from "@/renderer/shared/ui/primitives/switch";
import { cn } from "@/renderer/shared/ui/cn";
import { copyWithToast } from "../../pr/copy-with-toast";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { humanGitError } from "./review-data";
import { GitStatusCard, STATUS_CARD } from "../../pr/git-status-card";
import { prMergeDisabledReason } from "../../pr/pr-status";
import type { WorkspaceGitActionClaim } from "../../pr/workspace-git-action-claims";
import type { ReviewMergeMethod, ReviewProvider } from "../../pr/review-provider";
import { AGENT_WORKING_REASON } from "../../pr/use-agent-working";
import type { ReviewSubtab } from "../tab-model";
import { AuthorAvatar, OutcomeGlyph } from "./review-shared-components";
import {
  appDisplayName,
  deploymentState,
  isBotLogin,
  latestReviewsByAuthor,
  mergeMethodDetail,
  relTime,
  reviewActionBlockReason,
  viewableDeployments,
  type ChecksSummary,
  type PrStatusView,
} from "./review-model";

// ── header ──────────────────────────────────────────────────

const STATE_CHIP: Record<PR["state"], { label: string; icon: typeof GitPullRequest; className: string }> = {
  draft: { label: "Draft", icon: GitPullRequestDraft, className: "bg-bg2 text-fg2" },
  ready: { label: "Open", icon: GitPullRequest, className: "bg-green-bg text-green-on-bg" },
  merged: { label: "Merged", icon: GitMerge, className: "bg-violet-bg text-violet-on-bg" },
  closed: { label: "Closed", icon: GitPullRequestClosed, className: "bg-red-bg text-red-on-bg" },
};

export interface ReviewChangeCounts {
  files: number;
  additions: number;
  deletions: number;
}

function DiffStat({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="inline-flex shrink-0 gap-1 tabular-nums">
      <span className="text-green-text">+{additions}</span>
      <span className="text-red-text">−{deletions}</span>
    </span>
  );
}

function BranchChip({ children, title, shrink }: { children: string; title: string; shrink?: boolean }) {
  return (
    <span
      title={title}
      className={cn(
        "bg-bg2 text-fg2 text-3xxs inline-flex h-6 min-w-0 items-center rounded-full px-2.5 leading-4",
        shrink ? "shrink" : "shrink-0",
      )}
    >
      <span className="truncate">{children}</span>
    </span>
  );
}

/** Opens the head commit's deployment: one opens directly, several list in a menu. Hidden without an address. */
function ViewDeployment({ deployments }: { deployments: readonly PrDeployment[] | undefined }) {
  const viewable = useMemo(() => viewableDeployments(deployments), [deployments]);
  if (viewable.length === 0) return null;
  if (viewable.length === 1) {
    const only = viewable[0]!;
    return (
      <Tooltip label={only.url!.replace(/^https?:\/\//, "")}>
        <Button asChild variant="ghost" size="standard" className="text-fg2 mr-0.5" data-review-view-deployment="">
          <a href={only.url!} target="_blank" rel="noreferrer">
            <Globe aria-hidden />
            View deployment
          </a>
        </Button>
      </Tooltip>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="standard" className="text-fg2 mr-0.5" data-review-view-deployment="">
          <Globe aria-hidden />
          View deployment
          <ChevronDown aria-hidden className="text-fg3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-56">
        {viewable.map((d) => (
          <DropdownMenuItem key={d.url} asChild data-review-deployment-option={d.environment}>
            <a href={d.url!} target="_blank" rel="noreferrer">
              <Globe aria-hidden />
              <span className="min-w-0 truncate">{d.environment}</span>
              <span className="text-fg3 ml-auto shrink-0 pl-4 text-xs">{deploymentState(d).label}</span>
            </a>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A typed or pasted title as GitHub keeps it: one line, no outer spaces. */
export function normalizePrTitle(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The title, renamed in place: double-click makes the heading itself
 * editable, so only the caret and selection change. Enter or leaving it saves;
 * Escape restores. A failed save keeps the text and says why. */
function ReviewTitle({ title, onSave }: { title: string; onSave: ((title: string) => Promise<void>) | null }) {
  const ref = useRef<HTMLHeadingElement>(null);
  const [editing, setEditing] = useState(false);
  const editingRef = useRef(false);
  const savingRef = useRef(false);
  const startEditing = () => {
    if (!onSave || editingRef.current) return;
    editingRef.current = true;
    setEditing(true);
  };
  const stopEditing = () => {
    editingRef.current = false;
    setEditing(false);
  };
  useLayoutEffect(() => {
    const node = ref.current;
    if (!editing || !node) return;
    // The editable heading owns its text while editing; React never writes it.
    node.textContent = title;
    node.focus();
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(node);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    // Seeded once per edit: a refresh while editing must not replace the draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);
  const commit = async () => {
    const node = ref.current;
    if (!onSave || !node || !editingRef.current || savingRef.current) return;
    const next = normalizePrTitle(node.textContent ?? "");
    if (!next || next === title) {
      stopEditing();
      return;
    }
    savingRef.current = true;
    node.setAttribute("aria-busy", "true");
    try {
      await onSave(next);
      stopEditing();
    } catch (error) {
      toast.error("Couldn’t rename the pull request", { description: humanGitError(error) });
    } finally {
      savingRef.current = false;
      node.removeAttribute("aria-busy");
    }
  };
  const cls = "text-fg1 m-0 mt-0.5 min-h-7 text-lg leading-7 font-semibold [overflow-wrap:anywhere]";
  if (!editing) {
    return (
      <h2 key="title" data-review-title="" className={cls} onDoubleClick={onSave ? startEditing : undefined}>
        {title}
      </h2>
    );
  }
  return (
    <h2
      key="editing"
      ref={ref}
      data-review-title=""
      data-editing=""
      role="textbox"
      aria-label="Pull request title"
      aria-multiline="false"
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      spellCheck
      className={cn(cls, "cursor-text outline-none")}
      onBeforeInput={(event) => {
        if (savingRef.current) event.preventDefault();
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") {
          event.preventDefault();
          void commit();
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (!savingRef.current) stopEditing();
        }
      }}
      // Leaving the window is not leaving the title: it keeps editing until the window returns.
      onBlur={() => {
        if (document.hasFocus()) void commit();
      }}
    />
  );
}

interface ReviewAutoFix { state: "on" | "off"; onChange: (on: boolean) => void }

function AutoFixSwitch({ state, onChange }: ReviewAutoFix) {
  return (
    <label data-review-auto-fix={state} className="text-fg2 inline-flex h-7 min-w-0 cursor-pointer items-center text-xs whitespace-nowrap">
      {AUTO_FIX_WORDS.label}
      <Switch checked={state === "on"} onCheckedChange={onChange} className="ml-2" />
      <span aria-hidden className="w-3 min-w-0" />
    </label>
  );
}

/** State; repo and number; title; author and branches; age and size. Only
 * Auto-fix, View deployment, Open on the host and More stay in the header:
 * Merge, Ready for review and Archive live in PR status. */
export function ReviewHeader({
  pr,
  repoSlug,
  hostLabel,
  prUrl,
  changes,
  deployments,
  autoFix = null,
  savedAt = null,
  onRefresh,
  onSaveTitle = null,
}: {
  pr: PR;
  repoSlug: string | null;
  hostLabel: string;
  prUrl: string | null;
  changes: ReviewChangeCounts | null;
  /** The head commit's deployments, from its checks read. */
  deployments?: readonly PrDeployment[];
  /** Absent where Auto-fix doesn't exist. */
  autoFix?: ReviewAutoFix | null;
  /** When the shown copy was saved, if GitHub could not confirm it this launch. */
  savedAt?: number | null;
  onRefresh: () => void;
  /** Renames the pull request; absent when it can't be renamed here. */
  onSaveTitle?: ((title: string) => Promise<void>) | null;
}) {
  const chip = STATE_CHIP[pr.state];
  const StateIcon = chip.icon;
  const url = prUrl ?? pr.url;
  const age =
    pr.state === "merged" && pr.mergedAt
      ? `Merged ${relTime(pr.mergedAt)}`
      : pr.state === "closed"
        ? `Closed ${relTime(pr.updatedAt)}`
        : `Opened ${relTime(pr.createdAt)}`;
  return (
    <header data-review-header="" className="@container/header flex min-h-52 shrink-0 flex-col px-5 pt-4 pb-3.5">
      <div className="flex min-h-7 min-w-0 flex-wrap items-start gap-0.5">
        <span
          data-review-state={pr.state}
          className={cn(
            "mt-0.5 inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs leading-4.5 font-medium [&_svg]:size-3.5",
            chip.className,
          )}
        >
          <StateIcon aria-hidden />
          {chip.label}
        </span>
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-0.5 pl-1 empty:hidden @max-[273px]/header:order-last @max-[273px]/header:basis-full">
          {autoFix && (pr.state === "ready" || pr.state === "draft") ? <AutoFixSwitch {...autoFix} /> : null}
          <ViewDeployment deployments={deployments} />
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {url ? (
            <IconButton size="standard" label={`Open pull request #${pr.number} on ${hostLabel}`} asChild>
              <a href={url} target="_blank" rel="noreferrer">
                <ExternalLink aria-hidden />
              </a>
            </IconButton>
          ) : null}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton size="standard" label="More pull request actions">
                <MoreHorizontal aria-hidden />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {url ? <DropdownMenuItem onSelect={() => copyWithToast(url, "link")}>Copy link</DropdownMenuItem> : null}
              <DropdownMenuItem onSelect={() => copyWithToast(pr.headBranch, "branch name")}>Copy branch name</DropdownMenuItem>
              <DropdownMenuItem onSelect={onRefresh}>Refresh</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <p className="text-fg3 m-0 mt-3 text-xs tabular-nums">
        {repoSlug ? `${repoSlug} · ` : ""}#{pr.number}
      </p>
      <ReviewTitle key={pr.number} title={pr.title} onSave={onSaveTitle} />
      <div className="mt-3 flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2">
        <span className="text-fg2 inline-flex min-w-0 items-center gap-2 text-xs">
          <AuthorAvatar login={pr.authorLogin} avatarUrl={pr.authorAvatarUrl ?? null} />
          <span className="truncate">{pr.authorLogin}</span>
        </span>
        <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
          <BranchChip title="Base branch">{pr.baseBranch}</BranchChip>
          <ArrowLeft aria-label="from" className="text-fg3 size-3.5 shrink-0" />
          <BranchChip title={pr.headBranch} shrink>
            {pr.headBranch}
          </BranchChip>
          <IconButton size="compact" label={`Copy ${pr.headBranch}`} onClick={() => copyWithToast(pr.headBranch, "branch name")}>
            <Copy aria-hidden />
          </IconButton>
        </span>
      </div>
      <p className="text-fg3 m-0 mt-2.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
        <span>{age}</span>
        {changes ? (
          <>
            <span aria-hidden>·</span>
            <span>{changes.files === 1 ? "1 file" : `${changes.files} files`}</span>
            <span className="ml-1">
              <DiffStat additions={changes.additions} deletions={changes.deletions} />
            </span>
          </>
        ) : null}
        {savedAt ? (
          <>
            <span aria-hidden>·</span>
            <span data-review-saved-copy="">{`Saved copy from ${relTime(savedAt)}`}</span>
          </>
        ) : null}
      </p>
    </header>
  );
}

export function ReviewHeaderLoading({
  prNumber,
  repoSlug,
  baseBranch,
  branch,
}: {
  prNumber: number;
  repoSlug: string | null;
  baseBranch: string;
  branch: string;
}) {
  return (
    <header data-review-header="" data-review-header-loading="" className="flex min-h-52 shrink-0 flex-col px-5 pt-4 pb-3.5">
      <div className="flex min-h-7 min-w-0 items-center gap-0.5">
        <SkeletonLine className="h-6 w-16 rounded-full" />
        <span className="flex-1" />
        <SkeletonLine className="size-7 rounded-md" />
        <SkeletonLine className="size-7 rounded-md" />
      </div>
      <p className="text-fg3 m-0 mt-3 text-xs tabular-nums">
        {repoSlug ? `${repoSlug} · ` : ""}#{prNumber}
      </p>
      <div aria-hidden data-review-header-title-skeleton="" className="mt-0.5 flex h-14 flex-col justify-between">
        <SkeletonLine className="h-3.5 w-full max-w-2xl" />
        <SkeletonLine className="h-3.5 w-2/3 max-w-2xl" />
      </div>
      <div className="mt-3 flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2">
        <span className="inline-flex min-w-0 items-center gap-2 text-xs">
          <SkeletonLine className="size-5 rounded-full" />
          <SkeletonLine className="h-3.5 w-20" />
        </span>
        <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
          <BranchChip title="Base branch">{baseBranch}</BranchChip>
          <ArrowLeft aria-label="from" className="text-fg3 size-3.5 shrink-0" />
          <BranchChip title={branch} shrink>{branch}</BranchChip>
          <SkeletonLine className="size-6 rounded-md" />
        </span>
      </div>
      <p data-review-header-age-skeleton="" className="text-fg3 m-0 mt-2.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
        <SkeletonLine className="h-4.5 w-24" />
      </p>
    </header>
  );
}

/** The header rows the workspace already knows before GitHub answers: the
 *  repository and number, the branches and Open on GitHub. Shown when the
 *  pull request read fails, above the tab's banner with Retry. */
export function ReviewKnownHeader({
  prNumber,
  repoSlug,
  hostLabel,
  prUrl,
  baseBranch,
  branch,
}: {
  prNumber: number;
  repoSlug: string | null;
  hostLabel: string;
  prUrl: string | null;
  baseBranch: string;
  branch: string;
}) {
  return (
    <header data-review-header="" data-review-header-known="" className="flex min-h-52 shrink-0 flex-col px-5 pt-4 pb-3.5">
      <div className="flex min-h-7 min-w-0 items-center gap-0.5">
        <span className="flex-1" />
        {prUrl ? (
          <IconButton size="standard" label={`Open pull request #${prNumber} on ${hostLabel}`} asChild>
            <a href={prUrl} target="_blank" rel="noreferrer">
              <ExternalLink aria-hidden />
            </a>
          </IconButton>
        ) : null}
      </div>
      <p className="text-fg3 m-0 text-xs tabular-nums">
        {repoSlug ? `${repoSlug} · ` : ""}#{prNumber}
      </p>
      <div className="mt-3 flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2">
        <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
          <BranchChip title="Base branch">{baseBranch}</BranchChip>
          <ArrowLeft aria-label="from" className="text-fg3 size-3.5 shrink-0" />
          <BranchChip title={branch} shrink>
            {branch}
          </BranchChip>
          <IconButton size="compact" label={`Copy ${branch}`} onClick={() => copyWithToast(branch, "branch name")}>
            <Copy aria-hidden />
          </IconButton>
        </span>
      </div>
    </header>
  );
}

// ── sub-tabs ────────────────────────────────────────────────

/** Overview, Description, Activity, Checks and Commits: the workbench's 28px
 * chrome pills. The published diff ("changes") is reached from Overview, so
 * Overview stays selected over it. */
export function ReviewSubnav({
  sub,
  onSubChange,
  activityCount,
  commitsCount,
  checksCount,
  checks,
}: {
  sub: ReviewSubtab;
  onSubChange: (sub: ReviewSubtab) => void;
  activityCount: number | null;
  commitsCount: number | null;
  checksCount: number | null;
  checks: ChecksSummary;
}) {
  const count = (n: number | null) =>
    n != null && n > 0 ? <span className="text-fg3 font-normal tabular-nums">{n}</span> : null;
  return (
    <Tabs value={sub === "changes" ? "overview" : sub} onValueChange={(next) => onSubChange(next as ReviewSubtab)}>
      <TabsList
        variant="chrome"
        aria-label="Pull request sections"
        className="border-border1 flex h-auto w-full shrink-0 border-b px-4 pt-0 pb-2"
      >
        <TabsTrigger variant="chrome" value="overview" className="font-medium">
          Overview
        </TabsTrigger>
        <TabsTrigger variant="chrome" value="description" className="font-medium">
          Description
        </TabsTrigger>
        <TabsTrigger variant="chrome" value="activity" className="font-medium">
          Activity
          {count(activityCount)}
        </TabsTrigger>
        <TabsTrigger variant="chrome" value="checks" className="font-medium">
          {checks.tone !== "none" ? (
            <OutcomeGlyph
              outcome={checks.tone === "failure" ? "failed" : checks.tone === "success" ? "passed" : checks.tone}
            />
          ) : null}
          Checks
          {count(checksCount)}
        </TabsTrigger>
        <TabsTrigger variant="chrome" value="commits" className="font-medium">
          Commits
          {count(commitsCount)}
        </TabsTrigger>
      </TabsList>
    </Tabs>
  );
}

// ── shared card recipe ──────────────────────────────────────

/** Overview's card (git-status-card.tsx owns it); rows divide with border1. */
export const REVIEW_CARD = STATUS_CARD;
const ROW = "border-border1 flex min-h-11 min-w-0 items-center gap-2.5 py-1.5 pr-2.5 pl-3.5 [&+&]:border-t";
const ROW_HEAD = "min-h-13 py-2";

/** Description, Activity, Checks and Commits sit in Overview's inset. */
export const SUBTAB_FRAME = "flex min-w-0 flex-col gap-5 px-5 pt-5 pb-7";

export function ReviewSection({
  title,
  count,
  action,
  children,
}: {
  title: string;
  count?: number;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-2">
      <div className="text-fg1 flex min-h-7 min-w-0 items-center gap-1.5 text-xs font-medium">
        <span>{title}</span>
        {count != null && count > 0 ? <span className="text-fg3 font-normal tabular-nums">{count}</span> : null}
        <span className="flex-1" />
        {action}
      </div>
      {children}
    </section>
  );
}

// ── PR status ───────────────────────────────────────────────

const VERDICT_ICON: Record<PrStatusView["tone"], { icon: typeof CircleCheck; className: string }> = {
  success: { icon: CircleCheck, className: "text-green-text" },
  danger: { icon: CircleX, className: "text-red-text" },
  neutral: { icon: CircleDot, className: "text-fg3" },
  merged: { icon: GitMerge, className: "text-violet-on-bg" },
  closed: { icon: GitPullRequestClosed, className: "text-red-on-bg" },
};

const BLOCKER_ICON: Record<string, { icon: typeof CircleX; className: string }> = {
  check: { icon: CircleX, className: "text-red-text" },
  review: { icon: FileDiff, className: "text-red-text" },
  "awaiting-review": { icon: Clock, className: "text-fg3" },
  conflicts: { icon: GitMerge, className: "text-yellow-text" },
  behind: { icon: ArrowLeft, className: "text-fg3" },
  requirements: { icon: CircleDot, className: "text-fg3" },
};

/** The pull request on the host: the verdict, the one action, only what blocks
 * it with Add to chat, and what is done. Merge is green when it can run and a
 * quiet outline when it can't; the island's state decides which. */
export function PrStatusCard({
  view,
  loading = false,
  unavailable = false,
  confirmed = true,
  mergeabilityChecking = false,
  provider,
  pr,
  islandKind,
  agentWorking,
  acting,
  busy,
  commitCount,
  baseBranch,
  onMerge,
  onCancelAutoMerge,
  onMarkReady,
  onAddToChat,
  approve,
}: {
  view: PrStatusView;
  loading?: boolean;
  unavailable?: boolean;
  /** False while the PR is a saved copy: even Ready for review waits for GitHub. */
  confirmed?: boolean;
  mergeabilityChecking?: boolean;
  provider: ReviewProvider;
  pr: PR;
  islandKind: string | null;
  agentWorking: boolean;
  acting: WorkspaceGitActionClaim["behavior"] | null;
  busy: boolean;
  /** The PR's commits, for the merge menu's descriptions; null until read. */
  commitCount: number | null;
  baseBranch: string;
  onMerge: (method: ReviewMergeMethod) => void;
  onCancelAutoMerge?: () => void;
  onMarkReady: () => void;
  onAddToChat: (text: string) => void;
  /** Present when the viewer may approve: an open, ready PR someone else opened that they have not approved yet. */
  approve?: { login: string; busy: boolean; onApprove: () => void } | null;
}) {
  const readyAction = view.action === "ready" && confirmed;
  const armed = !!pr.autoMerge && confirmed;
  if (loading && !readyAction && !armed) return <PrStatusLoadingCard action={view.action !== null} />;
  if (unavailable && !readyAction && !armed) return <PrStatusUnavailableCard />;
  const mergeDisabledReason = agentWorking
    ? AGENT_WORKING_REASON
    : mergeabilityChecking
      ? reviewActionBlockReason("checking", "merge") ?? "GitHub is still checking mergeability."
      : prMergeDisabledReason(pr) ?? reviewActionBlockReason(islandKind, "merge") ??
        (acting && !busy ? "Another Git action is running" : null);
  const statusUnknown = loading || unavailable;
  const summary = unavailable
    ? "Merge readiness unavailable"
    : loading
      ? view.detail
      : [view.detail, view.done].filter(Boolean).join(" · ");
  const blockers = statusUnknown && !armed ? [] : view.blockers;
  const Verdict = VERDICT_ICON[view.tone];
  return (
    <div data-review-pr-status={loading ? "loading" : unavailable ? "unavailable" : ""} aria-busy={loading || undefined} className={REVIEW_CARD}>
      <div data-review-pr-status-header="" className={cn(ROW, ROW_HEAD)}>
        <Verdict.icon aria-hidden className={cn("size-4 shrink-0", Verdict.className)} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-fg1 truncate text-xs font-medium">{view.title}</span>
          {summary ? <span data-review-pr-status-summary="" title={summary} className="text-fg3 min-w-0 truncate text-3xxs leading-4">{summary}</span> : null}
        </div>
        {(view.action === "merge" || armed) && approve && !statusUnknown ? (
          <ApproveAction
            login={approve.login}
            busy={approve.busy}
            reason={agentWorking ? AGENT_WORKING_REASON : null}
            onApprove={approve.onApprove}
          />
        ) : null}
        {view.action === "merge" ? (
          <MergeAction
            provider={provider}
            allowedMethods={pr.allowedMergeMethods}
            disabledReason={mergeDisabledReason}
            busy={busy}
            commitCount={commitCount}
            baseBranch={baseBranch}
            onMerge={onMerge}
          />
        ) : view.action === "cancel-auto-merge" && armed && onCancelAutoMerge ? (
          <Button variant="secondary" disabled={!!acting && acting !== "prompt"} loading={busy} onClick={onCancelAutoMerge}>
            Cancel
          </Button>
        ) : view.action === "ready" ? (
          <ReadyAction
            reason={reviewActionBlockReason(islandKind, "ready") ??
              (acting && acting !== "prompt" && !busy ? "Another Git action is running" : null)}
            busy={busy}
            onMarkReady={onMarkReady}
          />
        ) : null}
      </div>
      {blockers.map((blocker) => {
        const Icon = BLOCKER_ICON[blocker.kind] ?? BLOCKER_ICON.requirements;
        return (
          <div key={blocker.id} data-review-blocker={blocker.kind} className={ROW}>
            <Icon.icon aria-hidden className={cn("size-4 shrink-0", Icon.className)} />
            <span className="text-fg1 min-w-0 flex-1 truncate text-xs">{blocker.title}</span>
            {blocker.chatText ? (
              <Button
                variant="ghost"
                size="compact"
                className="text-fg2"
                onClick={() => onAddToChat(blocker.chatText as string)}
              >
                Add to chat
              </Button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function PrStatusUnavailableCard() {
  return (
    <div data-review-pr-status="unavailable" className={REVIEW_CARD}>
      <div data-review-pr-status-header="" className={cn(ROW, ROW_HEAD)}>
        <CircleX aria-hidden className="text-fg3 size-4 shrink-0" />
        <span className="text-fg3 min-w-0 flex-1 truncate text-xs">Status unavailable</span>
      </div>
    </div>
  );
}

function PrStatusLoadingCard({ action }: { action: boolean }) {
  return (
    <div data-review-pr-status="loading" aria-busy="true" className={cn(REVIEW_CARD, "border-transparent")}>
      <div data-review-pr-status-header="" className={cn(ROW, ROW_HEAD)}>
        <SkeletonLine className="size-4 rounded-full" />
        <div aria-hidden className="flex min-w-0 flex-1 flex-col gap-0.5">
          <SkeletonLine className="h-3.5 w-32 max-w-full" />
          <SkeletonLine className="h-3.5 w-24 max-w-full" />
        </div>
        {action ? (
          <span aria-hidden data-review-pr-action-skeleton="" className="block h-7 w-24 shrink-0">
            <SkeletonLine className="h-full w-full rounded-md" />
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function ReviewOverviewLoading({ comments, baseBranch }: { comments: React.ReactNode; baseBranch: string }) {
  return (
    <div data-review-overview-loading="" aria-busy="true">
      <ReviewOverviewLayout
        gitStatus={
          <GitStatusCard
            state={null}
            checklist={{ uncommitted: null, ahead: null, behind: null, conflicts: null, behindBase: null, baseBranch }}
            actionState={() => ({ running: false, disabled: false, reason: null })}
            onAction={() => {}}
          />
        }
        prStatus={<PrStatusLoadingCard action={false} />}
        comments={<ReviewSection title="Comments">{comments}</ReviewSection>}
        detailsLoading
        rail={
          <ReviewSection title="Changes">
            <span aria-hidden data-review-details-skeleton="" className="block h-3.5 w-24">
              <SkeletonLine className="h-full w-full" />
            </span>
            <SkeletonLine className="h-7 w-24 rounded-md" />
          </ReviewSection>
        }
      />
    </div>
  );
}

function blockedTooltip(node: React.ReactElement, reason: string | null) {
  return reason ? (
    <Tooltip label={reason}>
      {/* The span keeps the tooltip live over the disabled control. */}
      <span className="inline-flex shrink-0">{node}</span>
    </Tooltip>
  ) : (
    node
  );
}

export function MergeAction({
  provider,
  allowedMethods,
  disabledReason,
  busy,
  commitCount,
  baseBranch,
  onMerge,
}: {
  provider: ReviewProvider;
  allowedMethods: PR["allowedMergeMethods"];
  disabledReason: string | null;
  busy: boolean;
  commitCount: number | null;
  baseBranch: string;
  onMerge: (method: ReviewMergeMethod) => void;
}) {
  const methods = provider.capabilities.mergeMethods.filter(({ id }) =>
    allowedMethods === undefined || allowedMethods.some((method) => method === id));
  const [method, setMethod] = useState(() => readPreferredMergeMethod(provider.cacheKey));
  const defaults = provider.cacheKey === GITHUB_REVIEW_KEY
    ? GITHUB_MERGE_METHODS.map((id) => methods.find((candidate) => candidate.id === id))
      .filter((candidate) => candidate !== undefined)
    : methods;
  const selectedId = selectMergeMethod(defaults.map(({ id }) => id), method);
  const selected = defaults.find(({ id }) => id === selectedId);
  if (!selected) return blockedTooltip(
    <Button variant="secondary" disabled>Merge</Button>,
    disabledReason ?? "This repository has no merge method enabled.",
  );
  const reason = disabledReason;
  return blockedTooltip(
    <SplitButton
      variant={reason ? "secondary" : "merge"}
      disabled={!!reason}
      menuDisabled={busy}
      loading={busy}
      onClick={() => onMerge(selected.id)}
      menuLabel="Choose merge method"
      menu={
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuLabel>Merge method</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={selected.id}
            onValueChange={(next) => {
              setMethod(next);
              savePreferredMergeMethod(provider.cacheKey, next);
            }}
          >
            {methods.map((candidate) => {
              const detail = mergeMethodDetail(candidate.id, commitCount, baseBranch);
              return (
                <DropdownMenuRadioItem key={candidate.id} value={candidate.id} data-merge-method={candidate.id}>
                  <span className="flex min-w-0 flex-col">
                    <span>{candidate.label}</span>
                    {detail ? <span className="text-fg3 text-3xxs leading-4">{detail}</span> : null}
                  </span>
                </DropdownMenuRadioItem>
              );
            })}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      }
    >
      {selected.label}
    </SplitButton>,
    reason,
  );
}

/** A secondary Approve with a short confirm: approving publishes a review under the viewer's GitHub account. */
function ApproveAction({
  login,
  busy,
  reason,
  onApprove,
}: {
  login: string;
  busy: boolean;
  reason: string | null;
  onApprove: () => void;
}) {
  const [open, setOpen] = useState(false);
  return blockedTooltip(
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="secondary" disabled={!!reason} loading={busy}>
          <Check />
          Approve
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" size="sm" className="flex flex-col gap-3 p-3">
        <p className="text-fg1 m-0 text-xs">Approve this pull request on GitHub as {login}?</p>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" size="compact" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="compact"
            onClick={() => {
              setOpen(false);
              onApprove();
            }}
          >
            Approve
          </Button>
        </div>
      </PopoverContent>
    </Popover>,
    reason,
  );
}

function ReadyAction({
  reason,
  busy,
  onMarkReady,
}: {
  reason: string | null;
  busy: boolean;
  onMarkReady: () => void;
}) {
  return blockedTooltip(
    <Button variant="primary" disabled={!!reason} loading={busy} onClick={onMarkReady}>
      Ready for review
    </Button>,
    reason,
  );
}

// ── rail ────────────────────────────────────────────────────

const REVIEW_STATE_ICON: Record<string, { icon: typeof CircleCheck; className: string; label: string }> = {
  APPROVED: { icon: CircleCheck, className: "text-green-text", label: "Approved" },
  CHANGES_REQUESTED: { icon: FileDiff, className: "text-red-text", label: "Requested changes" },
  COMMENTED: { icon: MessageSquare, className: "text-fg3", label: "Commented" },
  DISMISSED: { icon: CircleDot, className: "text-fg3", label: "Dismissed" },
};

function RailSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-1.5">
      <span className="text-fg3 text-3xxs leading-4 font-medium">{title}</span>
      {children}
    </section>
  );
}

function PersonRow({ person, trailing }: { person: PrPerson; trailing?: React.ReactNode }) {
  return (
    <div className="text-fg1 flex min-h-6 min-w-0 items-center gap-2 text-xs">
      <AuthorAvatar login={person.login} avatarUrl={person.avatarUrl} />
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="min-w-0 truncate">{appDisplayName(person.login)}</span>
        {isBotLogin(person.login) ? <Badge variant="neutral">Bot</Badge> : null}
      </span>
      {trailing}
    </div>
  );
}

function linkedIssues(body: string): number[] {
  const found = new Set<number>();
  for (const match of body.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/gi)) {
    found.add(Number(match[1]));
  }
  return [...found];
}

/** Reviewers with their verdicts, assignees, labels, the linked issue and the
 * change counts with Open changes. A section with nothing to show is left out;
 * Changes always shows. */
export function ReviewRail({
  pr,
  timeline,
  changes,
  onOpenChanges,
}: {
  pr: PR;
  timeline: readonly PrTimelineItem[] | null;
  changes: ReviewChangeCounts | null;
  onOpenChanges: () => void;
}) {
  const reviewers = useMemo(() => {
    const standing = latestReviewsByAuthor(timeline ?? []).filter((review) => review.author !== pr.authorLogin);
    const seen = new Set(standing.map((review) => review.author));
    const requested = (pr.requestedReviewers ?? []).filter((person) => !seen.has(person.login));
    return [
      ...requested.map((person) => ({ person, state: null as string | null })),
      ...standing.map((review) => ({
        person: { login: review.author, avatarUrl: review.authorAvatarUrl },
        state: review.state,
      })),
    ];
  }, [timeline, pr.authorLogin, pr.requestedReviewers]);
  const issues = useMemo(() => linkedIssues(pr.body), [pr.body]);
  const repoUrl = pr.url.replace(/\/pull\/\d+.*$/, "");
  const labels: readonly PrLabel[] = pr.labels ?? [];
  return (
    <aside data-review-rail="" className="flex min-w-0 flex-col gap-5">
      {reviewers.length > 0 ? (
        <RailSection title="Reviewers">
          {reviewers.map(({ person, state }) => {
            const mark = state ? REVIEW_STATE_ICON[state] : null;
            return (
              <PersonRow
                key={person.login}
                person={person}
                trailing={
                  mark ? (
                    <mark.icon aria-label={mark.label} className={cn("size-3.5 shrink-0", mark.className)} />
                  ) : (
                    <span className="text-fg3 text-3xxs leading-4">Requested</span>
                  )
                }
              />
            );
          })}
        </RailSection>
      ) : null}
      {pr.assignees && pr.assignees.length > 0 ? (
        <RailSection title="Assignees">
          {pr.assignees.map((person) => (
            <PersonRow key={person.login} person={person} />
          ))}
        </RailSection>
      ) : null}
      {labels.length > 0 ? (
        <RailSection title="Labels">
          <div className="flex min-w-0 flex-wrap gap-1.5">
            {labels.map((label) => (
              <span
                key={label.name}
                className="border-border2 text-fg1 text-3xxs inline-flex h-5 max-w-full min-w-0 items-center gap-1.5 rounded-full border px-2 leading-4"
              >
                <span
                  aria-hidden
                  className="size-2 shrink-0 rounded-full"
                  // A label's own colour from the host, not a theme colour.
                  style={{ background: label.color ? `#${label.color}` : "var(--fg3)" }}
                />
                <span className="truncate">{label.name}</span>
              </span>
            ))}
          </div>
        </RailSection>
      ) : null}
      {issues.length > 0 ? (
        <RailSection title={issues.length === 1 ? "Linked issue" : "Linked issues"}>
          {issues.map((issue) => (
            <a
              key={issue}
              href={`${repoUrl}/issues/${issue}`}
              target="_blank"
              rel="noreferrer"
              className="text-fg1 hover:text-fg1 inline-flex min-h-6 items-center gap-2 text-xs no-underline"
            >
              <CircleDot aria-hidden className="text-green-text size-3.5 shrink-0" />
              <span className="text-fg3 tabular-nums">#{issue}</span>
            </a>
          ))}
        </RailSection>
      ) : null}
      <RailSection title="Changes">
        {changes ? (
          <span className="text-fg1 inline-flex items-center gap-1.5 text-xs">
            {changes.files === 1 ? "1 file" : `${changes.files} files`}
            <DiffStat additions={changes.additions} deletions={changes.deletions} />
          </span>
        ) : (
          <span aria-hidden data-review-details-skeleton="" className="block h-3.5 w-24">
            <SkeletonLine className="h-full w-full" />
          </span>
        )}
        <Button variant="ghost" size="compact" className="text-fg2 -ml-1.5 w-fit" onClick={onOpenChanges}>
          Open changes
          <ArrowRight aria-hidden />
        </Button>
      </RailSection>
    </aside>
  );
}

/** Git status, PR status and Comments beside the rail; below the rail's
 * container width the rail follows Comments as Details. */
export function ReviewOverviewLayout({
  gitStatus,
  prStatus,
  comments,
  rail,
  detailsLoading = false,
}: {
  gitStatus: React.ReactNode;
  prStatus: React.ReactNode;
  comments: React.ReactNode;
  rail: React.ReactNode;
  detailsLoading?: boolean;
}) {
  return (
    <div className="@container/review">
      <div
        data-review-overview=""
        className="grid min-w-0 grid-cols-1 items-start gap-6 px-5 pt-5 pb-7 @3xl/review:grid-cols-[minmax(0,1fr)_224px] @3xl/review:gap-8"
      >
        <div className="flex min-w-0 flex-col gap-6">
          {gitStatus ? <ReviewSection title="Git status">{gitStatus}</ReviewSection> : null}
          <ReviewSection title="PR status">{prStatus}</ReviewSection>
          {comments}
          <div className="@3xl/review:hidden">
            <ReviewSection title="Details">
              <div className={cn(REVIEW_CARD, "p-3.5", detailsLoading && "border-transparent")}>{rail}</div>
            </ReviewSection>
          </div>
        </div>
        <div className="hidden @3xl/review:block">{rail}</div>
      </div>
    </div>
  );
}
