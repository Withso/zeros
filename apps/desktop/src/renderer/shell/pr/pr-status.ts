// ──────────────────────────────────────────────────────────
// pr-status — derive the PR status island's single "current" state
// ──────────────────────────────────────────────────────────
//
// The island shows ONE state at a time with (0..2) action buttons. Which state
// wins is a priority decision over three data sources:
//   • gitStatus       → local truth (conflicts, uncommitted, ahead/behind)
//   • ghPrGet.pr      → GitHub truth (draft/ready/merged/closed + mergeableState)
//   • ghPrChecks      → CI truth (pending / failed counts)
//
// Priority (first match wins): terminal PR states (merged / closed) → local
// blockers you must fix before anything else (conflicts → uncommitted →
// diverged → ahead → behind) → the PR's own readiness (draft → merge queue →
// checks → mergeable state). This
// mirrors the natural "fix your working tree, then look at the PR" workflow.
//
// Every branch is pure + data-in/data-out so the whole matrix is unit tested.
// ──────────────────────────────────────────────────────────

import type { ChangeCounts, PR, PrCheck, PrChecksPartial, PrState, StatusResult } from "../../platform/git";
import { checkCounts, checkOutcome, hasUnseenCheckTrouble } from "../workbench/tabs/review-model";
import { parsePrUrl } from "./pr-url-match";

export type PrIslandTone =
  | "neutral"
  | "success"
  | "warning"
  | "merged"
  | "danger"
  | "closed";

/** What a button does when clicked. `prompt` sends a brief to the active chat
 *  (the agent does the git work — Resolve / Commit & Push / Update branch);
 *  `push` / `pull` / `ready` / `merge` / `continue` / `archive` act DIRECTLY in
 *  the engine (2026-07-19: no agent round-trip — the button shows an inline
 *  spinner and the status flips as soon as the op lands); `show-checks` opens
 *  the Review tab's Checks sub-tab. */
export type PrIslandActionBehavior =
  | "prompt"
  | "push"
  | "pull"
  | "ready"
  | "merge"
  | "continue"
  | "archive"
  | "show-checks"
  | "auto-merge"
  | "cancel-auto-merge";

export type PrIslandActionKind =
  | "resolve"
  | "commit-and-push"
  | "push"
  | "pull"
  | "update-from-base"
  | "ready-for-review"
  | "continue"
  | "merge"
  | "archive"
  | "show-checks"
  | "merge-when-ready"
  | "cancel-auto-merge";

export interface PrIslandActionClaim {
  readonly kind: PrIslandActionKind;
  readonly behavior: PrIslandActionBehavior;
}

/** A synchronous claim shared by prompt and direct island actions. React state
 * disables the rendered controls, but it is not visible to another handler in
 * the same event frame; this ref-shaped guard closes that double-fire window.
 * Archive may replace a prompt claim because archiving deliberately stops that
 * agent turn; every other pair remains single-flight. */
export function claimPrIslandAction(
  claim: { current: PrIslandActionClaim | null },
  action: PrIslandActionClaim,
): PrIslandActionClaim | null {
  if (
    claim.current != null &&
    !(action.behavior === "archive" && claim.current.behavior === "prompt")
  ) {
    return null;
  }
  const owner = { kind: action.kind, behavior: action.behavior };
  claim.current = owner;
  return owner;
}

/** Release by owner identity, so an old async completion can never unlock a
 * replacement Archive or a later operation of the same kind. */
export function releasePrIslandAction(
  claim: { current: PrIslandActionClaim | null },
  owner: PrIslandActionClaim,
): void {
  if (claim.current === owner) claim.current = null;
}

export interface PrIslandAction {
  kind: PrIslandActionKind;
  label: string;
  behavior: PrIslandActionBehavior;
  /** Visual weight: `primary` = filled, `secondary` = outline, `dashed` = ghost. */
  variant: "primary" | "secondary" | "dashed";
  disabledReason?: string;
}

export interface PrIslandState {
  /** Stable machine id (for tests / analytics), e.g. `ready-to-merge`. */
  kind: string;
  /** Human label shown left of the buttons, e.g. `Ready to merge`. */
  label: string;
  note?: string;
  tone: PrIslandTone;
  actions: PrIslandAction[];
}

export interface PrStatusInputs {
  /** The workspace's persisted PR state (fast, always available). */
  prState: PrState | null;
  /** Local working-tree truth from gitStatus. `ahead`/`behind` are null when
   *  the branch has no upstream (or the engine build predates the field). */
  status: {
    uncommitted: number;
    conflicts: boolean;
    ahead: number | null;
    behind: number | null;
  };
  /** Live GitHub PR metadata (null until ghPrGet resolves). */
  pr: {
    state: PrState;
    /** GitHub `mergeable_state`: clean/dirty/behind/blocked/unstable/draft/unknown/has_hooks. */
    mergeableState: string;
    isMergeable: boolean | null;
    mergedAt: number | null;
    canMerge?: boolean;
    allowedMergeMethods?: PR["allowedMergeMethods"];
    url?: string;
    /** Commits the BASE has that this PR's head doesn't (GitHub compare) —
     *  fetched only when `mergeable_state` is `behind`, so the "Require branch
     *  to be up to date" label can show the real count. Null/undefined =
     *  unknown. */
    behindBy?: number | null;
    reviewDecision?: PR["reviewDecision"];
    mergeQueue?: PR["mergeQueue"];
    requestedReviewers?: PR["requestedReviewers"];
    autoMerge?: PR["autoMerge"];
    canEnableAutoMerge?: boolean;
    canDisableAutoMerge?: boolean;
  } | null;
  /** Live check rollup (null until ghPrChecks resolves). */
  checks: {
    pending: number;
    failed: number;
    total: number;
    checks?: readonly Pick<PrCheck, "name" | "status" | "conclusion" | "required">[];
    expected?: readonly { name: string }[];
    partial?: Pick<PrChecksPartial, "unseen">;
  } | null;
}

/** The checkout's own part of the state, from its two Git reads. */
export function prLocalStatus(
  status: Pick<StatusResult, "conflicted" | "conflictState" | "ahead" | "behind"> | null,
  counts: Pick<ChangeCounts, "uncommitted"> | null,
): PrStatusInputs["status"] {
  return {
    // This MUST be the HEAD-vs-worktree net comparison. Porcelain bucket
    // addition double-counts paths and falsely reports a staged-add then
    // disk-delete (`AD`) as pending work even though its net diff is empty.
    uncommitted: counts?.uncommitted ?? 0,
    conflicts: status
      ? status.conflicted.length > 0 || status.conflictState != null
      : false,
    ahead: status?.ahead ?? null,
    behind: status?.behind ?? null,
  };
}

/** The bar prioritizes the next local action. The shared mark still warns about GitHub blockers. */
export function prMarkKind(kind: string, { pr, checks }: PrStatusInputs, waitForAllChecks: boolean): string | undefined {
  if (!pr || pr.state !== "ready") return kind;
  if (pr.mergeableState === "dirty") return "merge-conflicts";
  if (pr.reviewDecision === "changes_requested" ||
      checks?.checks?.some(check => check.required && checkOutcome(check) === "failed")) return "unable-to-merge";
  // While GitHub computes mergeability keep the last mark, which may differ from the bar's last action.
  if (kind === "checking" && !(waitForAllChecks && checks?.partial)) return undefined;
  if (kind === "ready-to-merge") {
    if (pr.reviewDecision === "review_required") return "review-required";
    if (checks?.pending || checks?.checks?.some(check => checkOutcome(check) === "waiting")) return "checks-pending";
  }
  return kind;
}

const commits = (n: number) => (n === 1 ? "commit" : "commits");

// Button factories — keep labels/variants in one place.
const resolveAction: PrIslandAction = {
  kind: "resolve",
  label: "Resolve",
  behavior: "prompt",
  variant: "secondary",
};
const commitPushAction: PrIslandAction = {
  kind: "commit-and-push",
  label: "Commit & Push",
  behavior: "prompt",
  variant: "secondary",
};
// Push / Pull / Ready-for-review are DIRECT engine actions (2026-07-19): the
// work is deterministic (nothing for an agent to decide), so the button acts
// immediately and the island's next settled batch shows the new state.
const pushAction: PrIslandAction = {
  kind: "push",
  label: "Push",
  behavior: "push",
  variant: "secondary",
};
const pullAction: PrIslandAction = {
  kind: "pull",
  label: "Pull",
  behavior: "pull",
  variant: "secondary",
};
const updateFromBaseAction: PrIslandAction = {
  kind: "update-from-base",
  label: "Update branch",
  behavior: "prompt",
  variant: "secondary",
};
const readyAction: PrIslandAction = {
  kind: "ready-for-review",
  label: "Ready for review",
  behavior: "ready",
  variant: "secondary",
};
const mergeAction: PrIslandAction = {
  kind: "merge",
  label: "Merge",
  behavior: "merge",
  variant: "primary",
};

export function prMergeDisabledReason(pr: {
  canMerge?: boolean;
  url?: PR["url"];
  allowedMergeMethods?: PR["allowedMergeMethods"];
}): string | undefined {
  if (pr.allowedMergeMethods?.length === 0 && pr.canMerge !== false)
    return "This repository has no merge method enabled.";
  if (pr.canMerge !== false) return;
  const target = pr.url && parsePrUrl(pr.url);
  return target
    ? `You don't have permission to merge in ${target.owner}/${target.repo}`
    : "You don't have permission to merge this pull request";
}
// Merge when ready turns on GitHub auto-merge; GitHub merges once required checks and reviews pass.
const mergeWhenReadyAction: PrIslandAction = {
  kind: "merge-when-ready",
  label: "Merge when ready",
  behavior: "auto-merge",
  variant: "primary",
};
const cancelAutoMergeAction: PrIslandAction = {
  kind: "cancel-auto-merge",
  label: "Cancel",
  behavior: "cancel-auto-merge",
  variant: "secondary",
};
const showChecksAction: PrIslandAction = {
  kind: "show-checks",
  label: "Show checks",
  behavior: "show-checks",
  variant: "secondary",
};
// Continue = start the NEXT unit of work in the same worktree: the engine
// creates + checks out a fresh branch and clears the PR fields; the chats and
// working tree stay exactly as they are (direct — no agent message).
const continueAction: PrIslandAction = {
  kind: "continue",
  label: "Continue",
  behavior: "continue",
  variant: "dashed",
};
const archiveAction: PrIslandAction = {
  kind: "archive",
  label: "Archive",
  behavior: "archive",
  variant: "primary",
};

/** Ready for review and cancelling auto-merge only change PR metadata while a turn edits the branch. */
export function isActionGatedWhileAgentWorking(
  action: PrIslandAction,
): boolean {
  return action.behavior !== "archive" && action.behavior !== "show-checks" &&
    action.behavior !== "ready" && action.behavior !== "cancel-auto-merge";
}

/** A prompt claim lasts for the complete agent turn, so it must inherit the
 * agent-working policy instead of freezing every newly derived action. Direct
 * mutations still block Archive, which could remove their worktree mid-write;
 * Show checks is pure navigation and remains safe in either case. */
export function isActionDisabledByIslandClaim(
  runningBehavior: PrIslandActionBehavior | null,
  action: PrIslandAction,
): boolean {
  if (runningBehavior == null || action.behavior === "show-checks")
    return false;
  return runningBehavior !== "prompt" || isActionGatedWhileAgentWorking(action);
}

export const PR_CHECKING_STATE: PrIslandState = {
  kind: "checking",
  label: "Checking mergeability…",
  tone: "neutral",
  actions: [],
};

/** Resolve the single state the island renders. */
export function derivePrIslandState(
  input: PrStatusInputs,
  /** `autoMerge`: Settings › Git & PR › Merging offers Merge when ready, and this workspace's backend supports it. */
  options: { allowContinue?: boolean; waitForAllChecks?: boolean; autoMerge?: boolean } = {},
): PrIslandState {
  const { prState, status, pr } = input;
  const prStateEff = pr?.state ?? prState;
  const mergeable = pr?.mergeableState?.toLowerCase() ?? null;

  // 1. Terminal PR states — nothing local matters once it's merged/closed.
  if (prStateEff === "merged" || pr?.mergedAt != null) {
    return {
      kind: "merged",
      label: "Merged",
      tone: "merged",
      actions:
        options.allowContinue === false
          ? [archiveAction]
          : [continueAction, archiveAction],
    };
  }
  if (prStateEff === "closed") {
    // Terminal but NOT celebratory — the red row (tone "closed") with the
    // lone filled Archive. The island renders a GitPullRequestClosed glyph
    // next to this label.
    return {
      kind: "closed",
      label: "Closed",
      tone: "closed",
      actions: [archiveAction],
    };
  }

  // 2. Local blockers — fix the working tree before looking at the PR.
  if (status.conflicts) {
    return {
      kind: "merge-conflicts",
      label: "Merge conflicts",
      tone: "warning",
      actions: [resolveAction],
    };
  }
  if (status.uncommitted > 0) {
    return {
      kind: "uncommitted",
      label: "Uncommitted changes",
      tone: "neutral",
      actions: [commitPushAction],
    };
  }
  if ((status.ahead ?? 0) > 0 && (status.behind ?? 0) > 0) {
    const ahead = status.ahead as number;
    const behind = status.behind as number;
    return {
      kind: "diverged",
      label: `${ahead} ahead and ${behind} behind`,
      tone: "neutral",
      // Rebase/autostash first; the resulting ahead-only state then offers
      // Push. An ordinary push from a diverged branch can never fast-forward.
      actions: [pullAction],
    };
  }
  if ((status.ahead ?? 0) > 0) {
    const n = status.ahead as number;
    return {
      kind: "ahead",
      label: `Ahead by ${n} ${commits(n)}`,
      tone: "neutral",
      actions: [pushAction],
    };
  }
  if ((status.behind ?? 0) > 0) {
    const n = status.behind as number;
    return {
      kind: "behind",
      label: `Behind by ${n} ${commits(n)}`,
      tone: "neutral",
      actions: [pullAction],
    };
  }

  // 3. Draft — offer "Ready for review".
  if (prStateEff === "draft" || mergeable === "draft") {
    return {
      kind: "draft",
      label: "Draft PR open",
      tone: "neutral",
      actions: [readyAction],
    };
  }

  // 4. Open PR readiness — needs GitHub metadata. The island only derives a
  //    state AFTER its initial fetch round settles (loading shows a spinner
  //    row instead — see PrStatusIsland), so a null pr here means GitHub
  //    metadata is genuinely unavailable (offline / gh unauthenticated), and
  //    "PR open" is the honest fallback rather than a loading flash.
  if (!pr) {
    return { kind: "pr-open", label: "PR open", tone: "neutral", actions: [] };
  }

  // Queued — GitHub merges it once the queue's own checks pass, so the
  // head's checks and Merge no longer apply.
  if (pr.mergeQueue) {
    const position = pr.mergeQueue.position;
    return {
      kind: "merge-queue",
      label: "In merge queue",
      ...(position != null && position > 0 ? { note: `position ${position}` } : {}),
      tone: "neutral",
      actions: [],
    };
  }

  const rows = input.checks?.checks ?? [];
  const counts = input.checks ? checkCounts(input.checks) : null;
  const requiredRows = (outcome: "pending" | "waiting") =>
    rows.filter((check) => check.required === true && checkOutcome(check) === outcome).length;
  const pendingRequired = requiredRows("pending") + (input.checks?.expected?.length ?? 0);
  const waitingRequired = requiredRows("waiting");
  const failedChecks = rows.filter((check) => checkOutcome(check) === "failed");
  const pending = Math.max(counts?.pending ?? 0, pendingRequired);
  const failed = Math.max(counts?.failed ?? 0, failedChecks.length);
  const waiting = counts?.waiting ?? 0;
  const nonRequired = failedChecks.filter((check) => check.required !== true);
  const optional = nonRequired.filter((check) => check.required === false);
  const unknown = nonRequired.filter((check) => check.required === undefined);
  const requiredFailure = nonRequired.length < failedChecks.length;
  const confirmedOptional = optional.length > 0 && optional.length === failed;
  // GitHub's unstable verdict still allows a merge. The check list can lag the
  // verdict, so a known required failure or missing requirement still blocks.
  const passing = (mergeable === "clean" || mergeable === "has_hooks") &&
    pr.isMergeable !== false && failed === 0 && pending === 0 && waiting === 0;
  const mergeableWithChecks = pr.isMergeable === true &&
    (mergeable === "unstable" || (mergeable === "clean" || mergeable === "has_hooks") && confirmedOptional);
  // A token that can't read every check still has GitHub's verdict that one of them hasn't passed.
  const unseenTrouble = hasUnseenCheckTrouble(input.checks, mergeable);
  // Wait for every check: optional checks that fail, run or wait hold Merge like required ones.
  const optionalHold = options.waitForAllChecks === true && (failed > 0 || pending > 0 || waiting > 0 || unseenTrouble);

  // Auto-merge armed (here or on GitHub): GitHub merges by itself once it can, so the bar says so and offers Cancel.
  if (pr.autoMerge) {
    const plural = (n: number) => `${n} ${n === 1 ? "check" : "checks"}`;
    const note = failed > 0
      ? `${plural(failed)} failed`
      : pending + waiting > 0
        ? `waiting for ${plural(pending + waiting)}`
        : pr.reviewDecision === "review_required" ? "waiting for review" : undefined;
    return {
      kind: "auto-merge",
      label: "Auto-merge on",
      ...(note ? { note } : {}),
      tone: failed > 0 ? "danger" : "neutral",
      actions: [
        ...(failed > 0 ? [showChecksAction] : []),
        ...(pr.canDisableAutoMerge !== false ? [cancelAutoMergeAction] : []),
      ],
    };
  }
  // GitHub auto-merge waits only for required checks, so with Wait for every check on it is offered only while
  // nothing optional is still running, which a partial list can't tell.
  const optionalRunning = rows.some((check) => check.required !== true &&
    (checkOutcome(check) === "pending" || checkOutcome(check) === "waiting"));
  const offerAutoMerge = options.autoMerge === true && pr.canEnableAutoMerge === true &&
    !(options.waitForAllChecks === true && (optionalRunning || !!input.checks?.partial));
  const autoMergeActions = (): PrIslandAction[] => {
    if (!offerAutoMerge) return [];
    const disabledReason = prMergeDisabledReason(pr);
    return [disabledReason ? { ...mergeWhenReadyAction, disabledReason } : mergeWhenReadyAction];
  };
  if (!optionalHold && !requiredFailure && pendingRequired === 0 && waitingRequired === 0 && (passing || mergeableWithChecks)) {
    const note = [checkFailureNote(optional, true), checkFailureNote(unknown, false),
      unseenTrouble ? "a check hasn't passed" : input.checks?.partial && mergeable === "unstable" ? "some checks may be missing" : ""]
      .filter(Boolean).join(" · ");
    const disabledReason = prMergeDisabledReason(pr);
    return {
      kind: "ready-to-merge",
      label: "Ready to merge",
      ...(note ? { note } : {}),
      tone: "success",
      actions: [disabledReason ? { ...mergeAction, disabledReason } : mergeAction],
    };
  }

  if (unseenTrouble && optionalHold) {
    return {
      kind: "checks-unseen",
      label: "A check hasn't passed",
      note: "this GitHub token can't show which",
      tone: "neutral",
      actions: [showChecksAction],
    };
  }

  // 4a. A known failure wins over "pending". Checks run CONCURRENTLY, so a PR
  //     commonly has one check already failed while others are still in flight
  //     (GitHub's `unstable` state). Surfacing the failure + Show-checks now —
  //     rather than a calm "pending" that hides it — is the correct signal.
  //     With a check rollup the label counts the damage ("1/6 checks failed");
  //     an `unstable` verdict with no failed rollup keeps the generic label.
  if (failed > 0 || (mergeable === "unstable" && pendingRequired === 0 && waitingRequired === 0 && !optionalHold)) {
    const total = input.checks?.total ?? 0;
    return {
      kind: "unable-to-merge",
      label:
        failed > 0 && total > 0
          ? `${failed}/${total} ${total === 1 ? "check" : "checks"} failed`
          : "Unable to merge",
      tone: "danger",
      actions: [showChecksAction],
    };
  }

  // 4b. A run waits for someone's approval on GitHub (an environment's
  //     reviewers, or an outside contributor's workflow). It stays put until
  //     approved, so it outranks runs that will finish by themselves.
  if (waiting > 0) {
    return {
      kind: "checks-waiting",
      label: `${waiting} ${waiting === 1 ? "check" : "checks"} waiting for approval`,
      tone: "neutral",
      actions: [showChecksAction, ...autoMergeActions()],
    };
  }

  // 4c. CI still running and nothing has failed yet — no action, just wait.
  if (pending > 0) {
    return {
      kind: "checks-pending",
      label: `${pending} ${pending === 1 ? "check" : "checks"} pending…`,
      tone: "neutral",
      actions: autoMergeActions(),
    };
  }

  // 4d. GitHub-side merge state.
  switch (mergeable) {
    case "dirty":
      return {
        kind: "merge-conflicts",
        label: "Merge conflicts",
        tone: "warning",
        actions: [resolveAction],
      };
    case "behind": {
      // The repo requires branches to be current before merging ("Require
      // branches to be up to date"). Count from GitHub's compare when
      // available so the label says how far behind.
      const n = pr.behindBy ?? null;
      return {
        kind: "behind-base",
        label:
          n != null && n > 0
            ? `Require branch to be up to date ( ${n} ${commits(n)} behind )`
            : "Require branch to be up to date",
        tone: "neutral",
        actions: [updateFromBaseAction],
      };
    }
    case "blocked": {
      if (pr.reviewDecision === "review_required") {
        const note = shortList((pr.requestedReviewers ?? []).map((person) => person.login));
        return {
          kind: "review-required",
          label: "Waiting for review",
          ...(note ? { note } : {}),
          tone: "neutral",
          actions: [],
        };
      }
      const unseen = input.checks?.partial?.unseen ?? [];
      return {
        kind: "blocked",
        label: "Blocked from merging",
        ...(unseen.length > 0 ? { note: `${shortList(unseen)} not shown` } : {}),
        tone: "neutral",
        actions: unseen.length > 0 ? autoMergeActions() : [],
      };
    }
    default:
      break;
  }

  // 4e. Mergeability still computing on GitHub's side, or an unknown state.
  return PR_CHECKING_STATE;
}

/** "priya-shah, sam-lee +2" — two by name and the rest as a count. */
function shortList(names: readonly string[]): string {
  const named = names.slice(0, 2).join(", ");
  return names.length > 2 ? `${named} +${names.length - 2}` : named;
}

function checkFailureNote(checks: readonly { conclusion: string | null }[], optional: boolean): string {
  const cancelled = checks.filter((check) => check.conclusion === "cancelled").length;
  return ([[checks.length - cancelled, "failed"], [cancelled, "cancelled"]] as const)
    .filter(([count]) => count > 0)
    .map(([count, outcome]) => `${count} ${optional ? "optional " : ""}${count === 1 ? "check" : "checks"} ${outcome}`)
    .join(" · ");
}

const LOCAL_KINDS = new Set(["merge-conflicts", "uncommitted", "diverged", "ahead", "behind"]);

/** Review's Git status card: the branch on this machine. Local blockers win in
 * the island's order, then the branch's place against its base (GitHub's
 * `dirty` and `behind`); the pull request's own verdict belongs to PR status.
 * A merged or closed pull request still reports the branch. */
export function deriveGitStatus(input: PrStatusInputs): PrIslandState {
  const local = derivePrIslandState({ ...input, prState: "ready", pr: null, checks: null });
  if (LOCAL_KINDS.has(local.kind)) return local;
  const mergeable = input.pr?.mergeableState?.toLowerCase() ?? null;
  if (mergeable === "dirty") {
    return {
      kind: "merge-conflicts",
      label: "Conflicts with the base branch",
      tone: "warning",
      actions: [resolveAction],
    };
  }
  if (mergeable === "behind") {
    const n = input.pr?.behindBy ?? null;
    return {
      kind: "behind-base",
      label: n != null && n > 0 ? `${n} ${commits(n)} behind the base branch` : "Behind the base branch",
      tone: "neutral",
      actions: [updateFromBaseAction],
    };
  }
  return { kind: "up-to-date", label: "Branch is up to date", tone: "success", actions: [] };
}
