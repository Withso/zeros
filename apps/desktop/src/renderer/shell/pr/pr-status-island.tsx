// The shared Changes/Review PR row: one derived state ("Draft PR open", "Ready
// to merge", "Merged", …) with the button that resolves it. Inputs are net
// change counts, gitStatus, ghPrGet and ghPrChecks. Local changes refetch on
// useGitRefreshKey, GitHub changes on app resume and a bounded active-only
// poll, and a merged or closed PR stops recurring refreshes
// (pr-status-refresh.ts). Git state can publish before GitHub; PR readiness
// waits for its complete observation, and a last-known cache
// (persisted per workspace#pr) repaints instantly after a remount or relaunch.
// Prompt actions auto-send a brief to the active chat; direct actions run in
// the engine and flip the state optimistically.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { announceMergedArchive } from "./merged-archive";
import { mergeFailureToast } from "./merge-failure-toast";
import { noticeBranchDeletion } from "./branch-deletion-notice";
import { githubSettingsToastAction } from "./pr-github-access";
import { useOpenGithubSettings } from "../../features/settings/use-open-github-settings";
import { defaultGithubMergeMethod, GITHUB_MERGE_METHOD_LABELS, mergeButtonTooltip } from "../../platform/pr-merge-method";
import { autoMergeWhenReady } from "../../platform/merge-preferences";
import { githubAutoMergeReachable } from "../../platform/cloud-github-pr";
import { allChecksHoldReason, useWaitForAllChecks } from "../../features/settings/wait-for-all-checks";
import {
  Archive as ArchiveIcon,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  GitMergeConflict,
  GitPullRequestArrow,
  GitPullRequestClosed,
  ListChecks,
  Play,
} from "lucide-react";

import { cn } from "../../shared/ui/cn";
import { CommitPushIcon } from "../../features/agent/auto-action";
import { Tooltip } from "@/renderer/shared/ui/primitives";
import { toast } from "../../shared/ui/primitives/elements";
import {
  ghPrAutoMerge,
  ghPrChecks,
  ghPrGet,
  ghPrMarkReady,
  ghPrMergeDefault,
  preservePrMergeCapabilities,
  ghPrSync,
  gitErrorDescription,
  gitPull,
  gitPush,
  isGitErrorShape,
  type PR,
  type ChangeCounts,
  type PrChecksResult,
  type StatusResult,
  type Workspace,
} from "../../platform/git";
import {
  changeCountsForGeneration,
  statusForGeneration,
} from "../workbench/tabs/changes-tab";
import { gitHubSaysChecksPassed } from "../workbench/tabs/review-model";
import { notifyWorkspacesChanged } from "../../state/use-projects";
import { useArchiveWorkspace } from "../../state/archive-actions";
import { triggerGitRefresh, useGitRefreshKey } from "../use-git-refresh-key";
import { GithubDeclined } from "../../platform/bridge/remote-unavailable";
import { changeErrorDescription, showPendingChange } from "./pending-remote-change";
import { remoteActions, type RemoteCheckout } from "./remote-checkout";
import { useShowReviewTab } from "./use-open-review-tab";
import { openPrOnGithub, PrBadgeMenu } from "./pr-badge-menu";
import { isMacPlatform } from "../../platform/mac";
import { GitStatusCard } from "./git-status-card";
import {
  autoMergeActions,
  deriveGitStatus,
  derivePrIslandState,
  PR_CHECKING_STATE,
  isActionDisabledByIslandClaim,
  isActionGatedWhileAgentWorking,
  type PrStatusInputs,
  type PrIslandAction,
  type PrIslandActionBehavior,
  type PrIslandActionKind,
  type PrIslandState,
  type PrIslandTone,
  prLocalStatus,
} from "./pr-status";
import { buildActionPrompt, promptActionBubble } from "./pr-action-prompts";
import { useRepositoryPrompts, withRepositoryInstructions } from "./repository-prompts";
import {
  clearPrIslandStability,
  stabilizeGitStatusState,
  stabilizePrIslandState,
} from "./pr-status-stability";
import {
  getPrIslandLastState,
  rememberPrIslandLastState,
} from "./pr-island-last-state";
import { holdPrIslandKind, publishPrIslandKind } from "./pr-island-state-store";
import { getPullRequestReading, usePullRequestReading, withNewerReading } from "./pull-request-readings";
import { useResolvedSettings } from "../../features/settings/use-settings";
import { useCloudGithubPrDocument, useCloudGithubPrScope } from "../../platform/use-cloud-github-pr";
import { cloudGithubPrScope } from "../../platform/cloud-github-pr-scope";
import { useGitRemote } from "../../features/settings/use-git-remote";
import { useSendToActiveChat } from "./use-send-to-active-chat";
import {
  AGENT_WORKING_REASON,
  useWorkspaceAgentWorking,
} from "./use-agent-working";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import {
  classifyPrStatusEffectTrigger,
  effectivePrPollState,
  isTerminalPrState,
  PR_STATUS_FULL_POLL_MS,
  shouldPollPrStatus,
  shouldReconcileWorkspacePrState,
  shouldRefreshPrStatusOnResume,
} from "./pr-status-refresh";
import { optimisticPushGeneration } from "./pr-status-optimistic";
import { invalidateWorkspacePrRefs } from "./pr-ref-version";
import { registerPrWorkspaceCacheForget } from "./pr-cache-forget";
import { useDocumentActive } from "../../state/use-document-active";
import { isCloudWorkspace, parseCloudScopedId } from "../../platform/bridge/cloud-workspace-key";
import { cloudPrRefVersion } from "../../platform/cloud-github-pr";
import { documentIsForeground } from "../../shared/lib/element-activity";
import { CloudPrStatusReads } from "./cloud-pr-status-reads";
import {
  canContinueOnNewBranch,
  continueWorkspaceOnNewBranch,
  stageContinueNote,
  toastContinued,
} from "./continue-on-new-branch";
import {
  claimWorkspaceGitAction, releaseWorkspaceGitAction, useWorkspaceGitActionClaim,
  type WorkspaceGitActionClaim,
} from "./workspace-git-action-claims";
import { GIT_SHORTCUTS, useGitShortcutRequests, type SurfaceGitShortcut } from "./git-shortcuts";

const ISLAND_SHORTCUTS: readonly SurfaceGitShortcut[] = ["commit-and-push", "pull", "merge"];

interface PrStatusIslandProps {
  workspace: Workspace;
  active: boolean;
  /** Direct host-only lifecycle actions are absent in browser/relay sessions. */
  localDesktop: boolean;
  /** The workspace is on another computer. */
  computer?: RemoteCheckout;
  /** The row above Changes, or Review Overview's Git status card. Both read,
   *  claim and gate the same way; only what they draw differs. */
  presentation?: "row" | "git-status";
}

// Tone → row surface + bottom hairline. Every open-PR state shares the
// neutral raised surface; green, violet, and red mark terminal states.
// The surface + action treatments resolve via the --pr-status-* semantic
// tokens (styles/semantic-tokens.css). neutral/warning/danger share one
// surface — defined once so the shared treatment can't drift per key.
const OPEN_CARD = "bg-[var(--pr-status-surface)] border-border2";
const SUCCESS_CHIP =
  "border-[var(--pr-status-chip-border-success)] text-green-text hover:text-green-on-bg";
const WARNING_CHIP =
  "border-[var(--pr-status-chip-border-warning)] text-yellow-text hover:text-yellow-on-bg";
const CARD_TONE: Record<PrIslandTone, string> = {
  neutral: OPEN_CARD,
  warning: OPEN_CARD,
  danger: OPEN_CARD,
  success: "bg-green-bg border-green-text/10",
  merged: "bg-violet-bg border-violet-text/10",
  closed: "bg-red-bg border-red-text/10",
};
const LABEL_TONE: Record<PrIslandTone, string> = {
  neutral: "text-fg1",
  warning: "text-fg1",
  danger: "text-fg1",
  success: "text-green-text",
  merged: "text-violet-text",
  closed: "text-red-on-bg",
};
// "View PR ↗" chip — a quiet per-tone outline (muted ramp shades via the
// --pr-status-chip-border-* semantics), constant across every state.
const CHIP_BASE =
  "inline-flex shrink-0 items-center gap-0.5 rounded-sm border px-1.5 py-0.5 text-xs tabular-nums transition-colors duration-fast ease-out";
const CHIP_TONE: Record<PrIslandTone, string> = {
  neutral: SUCCESS_CHIP,
  warning: WARNING_CHIP,
  danger: WARNING_CHIP,
  success: SUCCESS_CHIP,
  merged:
    "border-[var(--pr-status-chip-border-merged)] text-violet-on-bg hover:text-violet-text",
  closed:
    "border-[var(--pr-status-chip-border-closed)] text-red-on-bg hover:text-red-text",
};

/** The island's View PR chip. A click shows Review; ⌘-click (Ctrl-click off
 * Mac) and middle-click open the PR on GitHub; right-click is the PR badge menu. */
export function ViewPrChip({ prNumber, url, className, onShow }: {
  prNumber: number | null;
  url: string | null;
  className: string;
  /** Without it there is no Review here, and a click opens GitHub. */
  onShow?: () => void;
}) {
  const label = !onShow
    ? `Open pull request #${prNumber} on GitHub`
    : url
    ? `Show pull request #${prNumber} · ${isMacPlatform() ? "⌘" : "Ctrl"}-click to open on GitHub`
    : `Show pull request #${prNumber}`;
  return (
    <Tooltip label={label}>
      <PrBadgeMenu pulls={prNumber != null ? [{ number: prNumber, url }] : []}>
        <button
          type="button"
          data-pr-view-chip=""
          onClick={(event) => {
            if (url && (!onShow || (isMacPlatform() ? event.metaKey : event.ctrlKey))) openPrOnGithub(url);
            else onShow?.();
          }}
          onAuxClick={(event) => {
            if (event.button !== 1 || !url) return;
            event.preventDefault();
            openPrOnGithub(url);
          }}
          className={cn(CHIP_BASE, className)}
        >
          View PR
          <ArrowUpRight className="size-3" />
        </button>
      </PrBadgeMenu>
    </Tooltip>
  );
}

const ACTION_ICON: Partial<
  Record<
    PrIslandActionKind,
    React.ComponentType<{ className?: string; strokeWidth?: number | string }>
  >
> = {
  resolve: GitMergeConflict,
  "commit-and-push": CommitPushIcon,
  push: ArrowUp,
  pull: ArrowDown,
  "update-from-base": ArrowDown,
  "ready-for-review": GitPullRequestArrow,
  merge: GitPullRequestArrow,
  archive: ArchiveIcon,
  continue: Play,
  "show-checks": ListChecks,
  "merge-when-ready": GitPullRequestArrow,
};

/** PR heads (`dataKey@head`) GitHub refused auto-merge for this session: their bar falls back to the normal Merge. */
const autoMergeRefused = new Set<string>();
function rememberAutoMergeRefused(key: string): void {
  autoMergeRefused.add(key);
  if (autoMergeRefused.size > 64) autoMergeRefused.delete(autoMergeRefused.values().next().value!);
}

function mergeWhenReadyTooltip(allowed: PR["allowedMergeMethods"]): string {
  const method = defaultGithubMergeMethod(allowed);
  return method ? `Auto-merge · ${GITHUB_MERGE_METHOD_LABELS[method]} once GitHub’s requirements are met` : "Auto-merge";
}

// `enabled:` hovers (not `disabled:pointer-events-none`): a disabled button
// must still receive pointer events so its Tooltip can explain WHY it's
// disabled (e.g. the agent-working gate); the `disabled` attribute alone
// already blocks clicks. `disabled:opacity-50` doubles as the in-flight dim.
const BTN_BASE =
  "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-sm px-2.5 text-xs font-medium transition-colors duration-fast ease-out disabled:opacity-50";

/** Per-variant, tone-aware button chrome. Open-PR secondary buttons use the
 *  filled theme-adaptive action treatment
 *  (light in dark themes, mauve in Light — --pr-status-action-*), Merge is the
 *  green fill, Continue the violet fill, Archive the white primary. */
function actionButtonClass(action: PrIslandAction, tone: PrIslandTone): string {
  if (action.variant === "primary") {
    if (action.kind === "merge" || action.kind === "merge-when-ready") {
      return "bg-green-text text-[var(--pr-status-merge-fg)] enabled:hover:opacity-90";
    }
    // Archive. On the Light closed row the dark inverted fill reads harsh on
    // the salmon surface — flip to a white bordered button.
    return cn(
      "bg-primary-button-bg text-primary-button-fg enabled:hover:opacity-90",
      tone === "closed" &&
        "[[data-theme=light]_&]:border [[data-theme=light]_&]:border-border3 [[data-theme=light]_&]:bg-bg1 [[data-theme=light]_&]:text-fg1 [[data-theme=light]_&]:enabled:hover:bg-bg1-hover",
    );
  }
  if (action.variant === "dashed") {
    // Merged-row Continue — filled violet, theme-adaptive label.
    return "bg-[var(--pr-status-continue-bg)] text-[var(--pr-status-continue-fg)] enabled:hover:opacity-90";
  }
  // Secondary. On the open-PR rows this is the filled theme-adaptive
  // action button; elsewhere it stays a quiet outline.
  if (tone === "neutral" || tone === "warning" || tone === "danger") {
    return "bg-[var(--pr-status-action-bg)] text-[var(--pr-status-action-fg)] enabled:hover:opacity-90";
  }
  return "border border-border3 bg-transparent text-fg1 enabled:hover:bg-bg2";
}

/** EMPTY_PR (number 0) means "no live GitHub data yet" — treat as absent so the
 *  state machine falls back to the persisted prState instead of a bogus draft. */
function livePr(pr: PR | null): PR | null {
  return pr && pr.number > 0 ? pr : null;
}

/** Git and GitHub observations retain their own completion boundaries. */
interface IslandData {
  status: StatusResult | null;
  counts: ChangeCounts | null;
  pr: PR | null;
  checks: PrChecksResult | null;
  githubLoaded: boolean;
  /** When the look at GitHub behind `pr` and `checks` began. */
  githubAt: number;
  refreshing: boolean;
  /** Refresh generation + completion time of the round that produced this
   *  batch — lets a remount skip refetching data that is still fresh. */
  refreshKey: number;
  refsVersion: number;
  at: number;
}

/** Last settled data per `workspaceId#prNumber` — survives the island's
 *  unmount/remount cycle (inactive workbench tabs unmount) so a tab switch
 *  re-renders the last-known status instantly instead of a loading flash.
 *  Bounded by the number of live workspaces with PRs. */
const lastKnownData = new Map<string, IslandData>();
const MAX_PR_ISLAND_SNAPSHOTS = 64;
const cloudPrReads = new CloudPrStatusReads();
// A cached observation may outlive many Git broadcasts. Reconcile its durable
// PR state once; a new observation permits another attempt. Weak references
// do not retain evicted or deleted workspace results.
const reconciledCloudPrReads = new WeakSet<object>();

function rememberIslandData(key: string, data: IslandData): void {
  lastKnownData.delete(key);
  lastKnownData.set(key, data);
  while (lastKnownData.size > MAX_PR_ISLAND_SNAPSHOTS) {
    const oldest = lastKnownData.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    lastKnownData.delete(oldest);
  }
}

// Deletion purge (pr-cache-forget): a permanently deleted workspace can never
// render this island again — drop its settled batches. Archive intentionally
// keeps them: restore reuses the id, and the retained batch is what repaints
// the restored island instantly. The `#` in the prefix guards against one
// workspace id being a prefix of another.
registerPrWorkspaceCacheForget((workspaceId) => {
  cloudPrReads.forgetWorkspace(workspaceId);
  const prefix = `${workspaceId}#`;
  for (const key of lastKnownData.keys()) {
    if (key.startsWith(prefix)) lastKnownData.delete(key);
  }
});

/** How long a settled batch satisfies a remount on the SAME refresh
 *  generation. Navigation (workspace hops, Changes↔Review) inside this window
 *  renders the cached batch with zero GitHub calls; an actual git/DB change
 *  bumps the refresh key and always refetches. Matches the Review store's
 *  full-poll cadence. */
const ISLAND_FRESH_MS = PR_STATUS_FULL_POLL_MS;

export function PrStatusIsland({
  workspace,
  active,
  localDesktop,
  presentation = "row",
  computer,
}: PrStatusIslandProps) {
  const local = !!workspace.path && !computer && !isCloudWorkspace(workspace.path) && !isCloudWorkspace(workspace.id) && !parseCloudScopedId(workspace.id);
  const cloudDocument = useCloudGithubPrDocument(workspace.id);
  const scope = useCloudGithubPrScope(workspace.id);
  const nativeReads = computer ? computer.connected : local || cloudDocument?.status === "ready" || cloudDocument?.status === "busy";
  const elsewhere = !!computer, agentsPush = !computer || computer.agentsPush;
  const foreground = useDocumentActive(active, true);
  const observing = foreground;
  const prNumber = workspace.prNumber;
  const sendToChat = useSendToActiveChat(workspace.path);
  // The repo's configured push/PR remote — action prompts must name the same
  // remote the engine's own git ops use.
  const remote = useGitRemote(workspace.repoRoot);
  const conflictInstructions = useRepositoryPrompts(workspace, foreground && !computer).resolve_merge_conflicts;
  const waitForAllChecks = useWaitForAllChecks();
  const autoMergeSetting = autoMergeWhenReady.use();
  const [, setAutoMergeRefusals] = useState(0);
  const refreshKey = useGitRefreshKey(workspace.path, workspace.id, observing);
  const refsVersion = cloudPrRefVersion(workspace.id);
  // Focus workbench's pinned Review tab — shared by the View-PR chip and the
  // Show-checks action (which lands directly on its Checks sub-tab).
  const showPr = useShowReviewTab();

  const dataKey = `${workspace.id}#${prNumber ?? "none"}${local ? "" : `@${computer ? computer.account : scope}`}`;
  // Live state carries its key so a prNumber change can never render another
  // PR's stale batch; until this key's fetch lands we fall back to the module
  // cache (instant on remount) and only then to the loading row.
  const [live, setLive] = useState<{ key: string; data: IslandData } | null>(
    null,
  );
  // Timestamp, not a boolean: after the forced round settles, later local
  // refresh generations can use the normal freshness check again.
  const [forceRefreshAt, setForceRefreshAt] = useState(0);
  const lastRequestAtRef = useRef(0);
  // The dataKey active on the previous effect run. Hidden retained surfaces
  // clear it, so every false→true reveal is an activation even though their
  // semantic dataKey and component instance remain unchanged.
  const activationKeyRef = useRef<string | null>(null);
  const ownData =
    live && live.key === dataKey
      ? live.data
      : (lastKnownData.get(dataKey) ?? null);
  const reading = usePullRequestReading(workspace.id, local ? prNumber : null);
  const data = useMemo(() => ownData && withNewerReading(ownData, reading), [ownData, reading]);
  // Stability is scoped to the exact GitHub head/base generation. A push from
  // another client must never inherit the preceding head's ready state.
  const stabilityKey = data?.pr
    ? `${dataKey}@${data.pr.baseBranch}:${data.pr.headSha ?? "unknown"}`
    : `${dataKey}@unconfirmed`;
  // The claimed prompt/direct operation. Its button swaps to a spinner;
  // mutating peers disable, while pure navigation — and Archive during an
  // agent prompt it deliberately stops — follow the shared action policy.
  const acting = useWorkspaceGitActionClaim(workspace.id);
  const claimAction = useCallback(
    (
      kind: PrIslandActionKind,
      behavior: PrIslandActionBehavior,
    ): WorkspaceGitActionClaim | null => claimWorkspaceGitAction(workspace.id, { kind, behavior }),
    [workspace.id],
  );
  const finishAction = releaseWorkspaceGitAction;
  const archiveWorkspace = useArchiveWorkspace();
  // Park git-mutating actions while an agent turn is in flight (see
  // isActionGatedWhileAgentWorking for the policy).
  const agentWorking = useWorkspaceAgentWorking(workspace);
  const mergedHead = data?.pr?.state === "merged" && data.pr.headBranch === workspace.branch ? data.pr.headSha : null;
  const localSettings = useResolvedSettings(workspace.path, workspace.repoRoot, foreground && local && !!mergedHead, workspace.organizationId ?? undefined);
  const archiveEnabled = local ? !localSettings.readError && (localSettings.resolved?.effective.git as { archive_on_merge?: boolean } | undefined)?.archive_on_merge === true : data?.status?.archiveOnMerge === true;
  const [deferred, setDeferred] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!foreground || !archiveEnabled || deferred !== workspace.id) return;
    const timer = window.setTimeout(() => { setDeferred(null); setRetry(n => n + 1); }, 30_000);
    return () => window.clearTimeout(timer);
  }, [foreground, archiveEnabled, deferred, workspace.id]);
  const archiveAttempt = useRef<string | null>(null);
  useEffect(() => {
    if (!foreground || !archiveEnabled || agentWorking || !mergedHead || !prNumber || workspace.prState !== "merged") return;
    // The engine's reader records a merge before the check that moves the row on; archiving waits for that check.
    if (local && workspace.status === "in-review") return;
    const key = JSON.stringify([workspace.id, prNumber, mergedHead, refreshKey, retry]);
    if (archiveAttempt.current === key) return;
    archiveAttempt.current = key;
    void archiveWorkspace(workspace, {
      mergedPullRequest: { number: prNumber, head: mergedHead },
      onDeferred: () => setDeferred(workspace.id),
      onArchived: announceMergedArchive,
    });
  }, [foreground, archiveEnabled, retry, agentWorking, workspace, local, prNumber, mergedHead, refreshKey, archiveWorkspace]);
  const pushRetryKey = active && !agentWorking ? `${dataKey}@${workspace.branch}` : null;
  const activePushRetryKey = useRef<string | null>(null);
  useEffect(() => {
    activePushRetryKey.current = pushRetryKey;
    return () => { activePushRetryKey.current = null; };
  }, [pushRetryKey]);

  // Fetch local and GitHub state when the workspace, PR, refresh signal or
  // external-refresh boundary changes; local reads coalesce with the Changes
  // surfaces, and a failed source keeps its last-known value. A remount on an
  // unchanged generation with a fresh batch fetches nothing, and a merged or
  // closed batch also ignores refresh-key bumps (the guards below).
  useEffect(() => {
    // Blur pauses the same surface; it is not a new tab activation. Keep
    // terminal-state suppression and same-key navigation freshness intact.
    if (active && !observing) return;
    const effectTrigger = classifyPrStatusEffectTrigger(
      activationKeyRef.current,
      observing && prNumber != null,
      dataKey,
    );
    activationKeyRef.current = effectTrigger.activeDataKey;
    if (!effectTrigger.trigger || prNumber == null) return;
    const prev = lastKnownData.get(dataKey);
    const prevEffectiveState = prev
      ? effectivePrPollState(livePr(prev.pr), workspace.prState)
      : null;
    // Freshness: a terminal (merged/closed) batch stays valid across refresh
    // generations — the suppression below deliberately lets its refreshKey
    // drift behind local git activity, and requiring an exact match here would
    // turn every tab re-activation into a refetch the batch doesn't need.
    if (
      prev &&
      !prev.refreshing &&
      prev.refsVersion === refsVersion &&
      (prev.refreshKey === refreshKey ||
        isTerminalPrState(prevEffectiveState)) &&
      Date.now() - prev.at < ISLAND_FRESH_MS &&
      forceRefreshAt <= prev.at
    ) {
      return;
    }
    // Terminal PRs don't change from local git activity, so a refresh-key bump
    // skips the round; a merged PR once refetched every few seconds forever.
    // Activation and an explicit force still run, so a reopened PR recovers.
    // Re-derived on every run, never latched.
    if (
      prev &&
      !prev.refreshing &&
      prev.refsVersion === refsVersion &&
      forceRefreshAt <= prev.at &&
      !shouldPollPrStatus(prevEffectiveState, effectTrigger.trigger)
    ) {
      return;
    }
    const githubAt = lastRequestAtRef.current = Date.now();
    let cancelled = false;
    const readGithub = () => Promise.allSettled([
      ghPrGet({ workspaceId: workspace.id, prNumber }),
      ghPrChecks({ workspaceId: workspace.id, prNumber }),
    ]);
    const publish = (update: Partial<IslandData>) => {
      if (cancelled || cloudGithubPrScope(workspace.id) !== scope || cloudPrRefVersion(workspace.id) !== refsVersion) return;
      const prev = lastKnownData.get(dataKey);
      const next: IslandData = {
        status: null, counts: null, pr: null, checks: null, githubLoaded: false, githubAt: 0, refreshing: false, at: 0,
        ...prev, ...update,
        refreshKey, refsVersion,
      };
      rememberIslandData(dataKey, next);
      setLive({ key: dataKey, data: next });
    };
    let remaining = nativeReads ? 2 : 1;
    const settle = (update: Partial<IslandData>) => {
      remaining -= 1;
      publish({ ...update, refreshing: remaining > 0, ...(remaining === 0 ? { at: Date.now() } : {}) });
    };
    publish({ refreshing: true });
    if (nativeReads) void Promise.allSettled([
      statusForGeneration(workspace.id, refreshKey, workspace.path),
      changeCountsForGeneration(workspace.id, refreshKey),
    ]).then(([status, counts]) => settle({
      ...(status.status === "fulfilled" ? { status: status.value } : {}),
      ...(counts.status === "fulfilled" ? { counts: counts.value } : {}),
    }));
    void (local || elsewhere ? readGithub() : cloudPrReads.read(dataKey, readGithub, refsVersion)).then(([p, c]) => {
      if (cancelled || cloudGithubPrScope(workspace.id) !== scope || cloudPrRefVersion(workspace.id) !== refsVersion) return;
      const complete = p.status === "fulfilled" && c.status === "fulfilled";
      settle({
        // For another computer the row goes on with what its files say, so half of GitHub's answer must not read as "Ready to merge".
        ...(p.status === "fulfilled" && (complete || !elsewhere) ? { pr: p.value } : {}),
        ...(c.status === "fulfilled" ? { checks: c.value } : {}),
        ...(complete ? { githubAt } : {}),
        githubLoaded: complete || elsewhere,
      });
      if (
        p.status === "fulfilled" && !elsewhere &&
        (local || !reconciledCloudPrReads.has(p)) &&
        shouldReconcileWorkspacePrState(workspace.prState, p.value.state)
      ) {
        if (!local) reconciledCloudPrReads.add(p);
        // ghPrGet supplies detailed mergeability for this row; ghPrSync is the
        // durable/cross-device reconciliation path for an external draft,
        // ready, closed, or merged transition. It broadcasts only as a write
        // op, and the native façade coalesces concurrent Review/island probes.
        void ghPrSync(workspace.id)
          .then((synced) => {
            if (synced) notifyWorkspacesChanged(workspace.repoSlug);
          })
          .catch(() => {});
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    observing,
    active,
    local,
    elsewhere,
    workspace.id,
    workspace.path,
    workspace.prState,
    workspace.repoSlug,
    prNumber,
    dataKey,
    refreshKey,
    refsVersion,
    forceRefreshAt,
    nativeReads,
    scope,
  ]);

  // External GitHub changes never reach the file watcher, so refresh on app
  // resume and with a slow poll while this row is visible; hidden tabs stay
  // inert. Merged or closed PRs mute both lanes, since only a reopen changes
  // them; the gate reads the current batch on each event.
  useEffect(() => {
    if (!active || prNumber == null) return;
    const requestExternalRefresh = (trigger: "interval" | "resume") => {
      if (document.visibilityState !== "visible") return;
      if (!documentIsForeground()) return;
      const batch = lastKnownData.get(dataKey);
      if (
        !shouldPollPrStatus(
          effectivePrPollState(livePr(batch?.pr ?? null), workspace.prState),
          trigger,
        )
      ) {
        return;
      }
      const now = Date.now();
      const latestActivity = Math.max(batch?.at ?? 0, lastRequestAtRef.current);
      if (!shouldRefreshPrStatusOnResume(latestActivity, now)) return;
      // Claim this boundary synchronously so visibilitychange + focus coalesce.
      lastRequestAtRef.current = now;
      setForceRefreshAt(now);
    };
    const timer = observing ? window.setInterval(
      () => requestExternalRefresh("interval"),
      PR_STATUS_FULL_POLL_MS,
    ) : undefined;
    // Keep the return listener while this surface is selected. It advances
    // the force generation promptly even when its interval was disarmed.
    const onResume = () => requestExternalRefresh("resume");
    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("focus", onResume);
    return () => {
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("focus", onResume);
    };
  }, [active, observing, dataKey, prNumber, workspace.prState, local]);

  /** Patch the current settled batch in place (optimistic transition after a
   *  direct action lands) — the derived state flips INSTANTLY; the refresh-key
   *  refetch the engine write triggers then confirms it. */
  const applyOptimistic = useCallback(
    (mutate: (d: IslandData) => IslandData) => {
      if (cloudGithubPrScope(workspace.id) !== scope) return;
      if (!local) cloudPrReads.forget(dataKey);
      const prev = lastKnownData.get(dataKey);
      if (!prev) return;
      const next = {
        ...mutate(withNewerReading(prev, local ? getPullRequestReading(workspace.id, prNumber) : null)),
        githubAt: Date.now(),
      };
      rememberIslandData(dataKey, next);
      setLive({ key: dataKey, data: next });
    },
    [dataKey, local, workspace.id, prNumber, scope],
  );

  const openGithubSettings = useOpenGithubSettings();
  const actionErrorToast = useCallback((title: string, err: unknown) => {
    toast.error(title, { description: changeErrorDescription(err), ...githubSettingsToastAction(err, openGithubSettings) });
  }, [openGithubSettings]);

  /** Direct engine actions: push, pull, ready, merge, and continue. They emit no
   *  agent message; the button shows a spinner and applies an optimistic state. */
  const runDirect = useCallback(
    async (action: PrIslandAction) => {
      const owner = claimAction(action.kind, action.behavior);
      if (!owner) return;
      // The action is about to invalidate the current state on purpose — the
      // stability mask must not resurrect it over a following transient.
      clearPrIslandStability(stabilityKey);
      try {
        switch (action.behavior) {
          case "push": {
            const pushed = await gitPush({ workspaceId: workspace.id });
            applyOptimistic((d) => ({
              ...d,
              ...optimisticPushGeneration(d, pushed),
            }));
            break;
          }
          case "pull": {
            // Behind and diverged states pull with the branch's Git pull
            // setting + autostash, keeping a racing local commit/edit safe
            // rather than failing.
            const res = await gitPull({
              workspaceId: workspace.id,
              ...(!elsewhere && { autoStash: true }),
            });
            // A conflicted pull RESOLVES (with the conflict list) rather
            // than throwing — treating it as success would paint "up to date"
            // over a mid-pull tree. Skip the optimistic patch; the op's
            // refresh generation re-derives the Merge-conflicts state, whose
            // Resolve button hands the cleanup to the agent.
            if (res.conflicts.length > 0) {
              toast.error("Pull hit merge conflicts", {
                description:
                  "Use Resolve to have the agent finish the merge and push.",
              });
              break;
            }
            applyOptimistic((d) => ({
              ...d,
              status: d.status ? { ...d.status, behind: 0 } : d.status,
              at: Date.now(),
            }));
            break;
          }
          case "ready": {
            if (prNumber == null) break;
            const pr = await ghPrMarkReady({
              workspaceId: workspace.id,
              prNumber,
              revision: { headSha: data?.pr?.headSha, baseSha: data?.pr?.baseSha },
            });
            // GitHub recomputes mergeable_state asynchronously — right after
            // the mutation it can still echo "draft", which would re-derive
            // the Draft state and make the click look ignored. Coerce that
            // lagging echo to "unknown" ("Checking mergeability…") until the
            // confirming refetch settles.
            const patched =
              pr.state !== "draft" && pr.mergeableState === "draft"
                ? { ...pr, mergeableState: "unknown" }
                : pr;
            applyOptimistic((d) => ({
              ...d,
              pr: preservePrMergeCapabilities(patched, d.pr),
              at: Date.now(),
            }));
            notifyWorkspacesChanged(workspace.repoSlug);
            break;
          }
          case "merge": {
            if (prNumber == null || !data?.pr) break;
            const merged = await ghPrMergeDefault({
              workspaceId: workspace.id,
              prNumber,
            }, data.pr);
            applyOptimistic((d) => ({
              ...d,
              pr: d.pr
                ? {
                    ...d.pr,
                    state: "merged",
                    mergedAt: Date.now(),
                    mergeCommitSha: merged.sha,
                  }
                : d.pr,
              at: Date.now(),
            }));
            notifyWorkspacesChanged(workspace.repoSlug);
            toast.success(`PR #${prNumber} merged`);
            noticeBranchDeletion(merged);
            break;
          }
          case "auto-merge": {
            if (prNumber == null || !data?.pr) break;
            const method = defaultGithubMergeMethod(data.pr.allowedMergeMethods);
            if (!method) throw new Error("This repository has no merge method enabled.");
            const armed = await ghPrAutoMerge({
              workspaceId: workspace.id,
              prNumber,
              enable: true,
              method,
              revision: { headSha: data.pr.headSha, baseSha: data.pr.baseSha },
            });
            applyOptimistic((d) => ({
              ...d,
              // Whoever just armed it may cancel it; the confirming read replaces both.
              pr: d.pr ? { ...d.pr, autoMerge: armed.autoMerge ?? { method, enabledAt: Date.now() }, canDisableAutoMerge: true } : d.pr,
              at: Date.now(),
            }));
            invalidateWorkspacePrRefs([workspace.id]);
            toast.success(`Auto-merge on for PR #${prNumber}`);
            break;
          }
          case "cancel-auto-merge": {
            if (prNumber == null || !data?.pr) break;
            await ghPrAutoMerge({
              workspaceId: workspace.id,
              prNumber,
              enable: false,
              revision: { headSha: data.pr.headSha, baseSha: data.pr.baseSha },
            });
            applyOptimistic((d) => ({ ...d, pr: d.pr ? { ...d.pr, autoMerge: null, canEnableAutoMerge: false } : d.pr, at: Date.now() }));
            invalidateWorkspacePrRefs([workspace.id]);
            break;
          }
          case "continue": {
            if (!localDesktop) break;
            // Same worktree + chats, fresh branch from the target generation;
            // GitHub's merge SHA is the exact offline fallback for Local.
            const baseBranch = data?.pr?.baseBranch ?? workspace.baseBranch;
            const res = await continueWorkspaceOnNewBranch(workspace, {
              baseBranch,
              mergedSha: data?.pr?.mergeCommitSha ?? undefined,
            });
            notifyWorkspacesChanged(workspace.repoSlug);
            const noted = stageContinueNote(workspace, {
              previousBranch: workspace.branch,
              branch: res.branch,
              baseBranch,
              mergedPr: prNumber,
              startCommit: res.startCommit,
              conflicts: res.conflicts,
            });
            toastContinued(res, noted);
            break;
          }
        }
      } catch (err) {
        if (err instanceof GithubDeclined || showPendingChange(err, workspace.id, action.behavior === "pull" ? "Pull" : "Push")) return;
        if (action.behavior === "push" && isGitErrorShape(err) && err.code === "FIRST_PUSH_PROBE_UNAVAILABLE") {
          const canRetry = () => pushRetryKey !== null && activePushRetryKey.current === pushRetryKey &&
            cloudGithubPrScope(workspace.id) === scope;
          if (canRetry()) {
            toast.error(err.message, {
              action: {
                label: "Retry",
                onClick: async () => {
                  if (canRetry()) await runDirect(action);
                },
              },
            });
          } else toast.error(err.message);
          return;
        }
        if (action.behavior === "auto-merge") {
          // GitHub refused (auto-merge off for the repository, no permission, or mergeable now): say why and offer
          // the normal Merge for this head instead.
          rememberAutoMergeRefused(`${dataKey}@${data?.pr?.headSha ?? ""}`);
          setAutoMergeRefusals((n) => n + 1);
          toast.error("Couldn't turn on auto-merge", { description: gitErrorDescription(err) });
          return;
        }
        const title =
          action.behavior === "merge"
            ? "Couldn't merge PR"
            : action.behavior === "cancel-auto-merge"
              ? "Couldn't cancel auto-merge"
            : action.behavior === "push"
              ? "Couldn't push"
              : action.behavior === "pull"
                ? "Couldn't pull"
                : action.behavior === "ready"
                  ? "Couldn't mark ready for review"
                  : "Couldn't continue on a new branch";
        if (action.behavior === "merge") mergeFailureToast(title, err, data?.pr?.url ?? workspace.prUrl);
        else actionErrorToast(title, err);
      } finally {
        finishAction(owner);
        if (elsewhere) triggerGitRefresh(workspace.id);
      }
    },
    [
      claimAction,
      finishAction,
      elsewhere,
      data?.pr,
      stabilityKey,
      localDesktop,
      workspace,
      prNumber,
      applyOptimistic,
      actionErrorToast,
      pushRetryKey,
      scope,
      dataKey,
    ],
  );

  const handleArchive = useCallback(async () => {
    const owner = claimAction("archive", "archive");
    if (!owner) return;
    try {
      // Shared: stops any running agent turn, repoints the view (archiving the
      // workspace you're viewing would otherwise strand the open chat on a
      // deleted folder), and offers Undo.
      await archiveWorkspace(workspace);
    } finally {
      finishAction(owner);
    }
  }, [claimAction, finishAction, workspace, archiveWorkspace]);

  const runAction = useCallback(
    (action: PrIslandAction) => {
      switch (action.behavior) {
        case "archive":
          void handleArchive();
          return;
        case "show-checks":
          // The action names its complete destination; publish tab + sub-tab
          // together so no intermediate Review/previous-subtab frame exists.
          if (!elsewhere) showPr("checks");
          else if (workspace.prUrl) openPrOnGithub(`${workspace.prUrl}/checks`);
          return;
        case "prompt": {
          const owner = claimAction(action.kind, action.behavior);
          if (!owner) return;
          const pushed = data?.status;
          const brief = buildActionPrompt(action.kind, {
            baseBranch: workspace.baseBranch,
            remote,
            commitOnly: !agentsPush,
            publish: pushed?.pushBranch && pushed.pushRemote
              ? { remote: pushed.pushRemote, branch: pushed.pushBranch } : null,
            fork: pushed?.forkSource ?? null,
          });
          const text = brief && (action.kind === "resolve" || action.kind === "update-from-base")
            ? withRepositoryInstructions(brief, conflictInstructions)
            : brief;
          if (!text) {
            finishAction(owner);
            return;
          }
          // Auto-sent treatment: the bubble shows the short label + the
          // action's icon (blue "sent by Zeros" bubble, copy-only); the
          // agent receives the full brief.
          const bubble = promptActionBubble(action.kind);
          const sent = sendToChat({
            text,
            displayText: bubble?.label,
            autoAction: bubble?.autoAction,
            onSettled: () => finishAction(owner),
          });
          if (!sent) finishAction(owner);
          return;
        }
        default:
          void runDirect(action);
      }
    },
    [
      handleArchive,
      showPr,
      claimAction,
      finishAction,
      workspace.baseBranch,
      workspace.prUrl,
      elsewhere,
      remote,
      conflictInstructions,
      agentsPush,
      data?.status,
      sendToChat,
      runDirect,
    ],
  );

  // Native Git may arrive before the first complete GitHub observation;
  // retain the row's last derived status until both can establish readiness.
  const { status, counts, pr, checks } = data ?? {
    status: null,
    counts: null,
    pr: null,
    checks: null,
  };
  const inputs: PrStatusInputs | null = data && ((status && counts) || !nativeReads)
    ? {
          prState: workspace.prState,
          status: prLocalStatus(status, counts),
          pr: livePr(pr),
          checks,
      }
    : null;
  const options = {
    allowContinue: localDesktop && nativeReads && canContinueOnNewBranch(workspace),
    waitForAllChecks,
    autoMerge: autoMergeSetting && githubAutoMergeReachable(workspace.id) &&
      !autoMergeRefused.has(`${dataKey}@${pr?.headSha ?? ""}`),
  };
  const derived = inputs && data?.githubLoaded ? derivePrIslandState(inputs, options) : null;
  // A raw "checking" derivation (GitHub recomputing mergeability) is masked by
  // the generation's last definitive state, so a resume never flaps the row
  // (pr-status-stability.ts). Before the first settled batch, render the durable
  // last-known state while the fetch runs.
  const lastState = getPrIslandLastState(dataKey);
  // When only half of a read arrived, a remembered "Ready to merge" stands only if both halves still say so.
  const lastReadyHeld = waitForAllChecks && lastState?.kind === "ready-to-merge" && !!pr && (
    !checks || !!allChecksHoldReason(checks, pr.mergeableState) || !gitHubSaysChecksPassed(pr.mergeableState) ||
    (!!checks.partial && !data?.githubLoaded)
  );
  const state = derived
    ? stabilizePrIslandState(stabilityKey, derived, { verdictHoldsMerge: waitForAllChecks && !!checks?.partial })
    : lastReadyHeld ? PR_CHECKING_STATE : lastState;
  // A remembered verdict can outlive both the account’s opt-in and GitHub’s permission.
  const actions = state?.actions.flatMap(action => {
    if (action.behavior === "auto-merge" && state !== derived) {
      return derived?.kind === "checking" && inputs ? autoMergeActions(inputs, options) : [];
    }
    if (action.behavior === "cancel-auto-merge" &&
      (!pr?.autoMerge || pr.canDisableAutoMerge === false || !githubAutoMergeReachable(workspace.id))) return [];
    return action;
  }) ?? [];
  const island = state && {
    ...state,
    actions: computer ? remoteActions(actions, computer, { read: !!pr, conflicts: !!inputs?.status.conflicts }) : actions,
  };

  // Persist each freshly DERIVED render (never the fallback echoing itself,
  // never an unmasked "checking") so the next relaunch resumes from it. The
  // JSON dep collapses referentially-new-but-identical derivations into one
  // localStorage write.
  const persistJson =
    derived && state && state.kind !== "checking"
      ? JSON.stringify({ stabilityKey, state })
      : null;
  useEffect(() => {
    if (!persistJson) return;
    const { stabilityKey: sk, state } = JSON.parse(persistJson) as {
      stabilityKey: string;
      state: PrIslandState;
    };
    rememberPrIslandLastState(dataKey, sk, state);
  }, [dataKey, persistJson]);

  // While the raw derivation is stuck on "checking", re-probe with a bounded
  // backoff (5s → 10s → 20s) instead of waiting for the 60s poll. The budget is
  // per head/base generation and is not refunded by a definitive read in
  // between, which once sustained a ~5s loop while GitHub flapped.
  const rawKind = derived?.kind ?? (lastReadyHeld ? PR_CHECKING_STATE.kind : null);
  const dataAt = data?.at ?? 0;
  const checkingRetryRef = useRef<{ key: string; tries: number }>({
    key: "",
    tries: 0,
  });
  useEffect(() => {
    if (!observing) return;
    if (checkingRetryRef.current.key !== stabilityKey) {
      checkingRetryRef.current = { key: stabilityKey, tries: 0 };
    }
    if (rawKind !== "checking") return;
    if (checkingRetryRef.current.tries >= 3) return;
    const delay = 5_000 * 2 ** checkingRetryRef.current.tries;
    const timer = window.setTimeout(() => {
      checkingRetryRef.current.tries += 1;
      lastRequestAtRef.current = Date.now();
      setForceRefreshAt(Date.now());
    }, delay);
    return () => window.clearTimeout(timer);
  }, [observing, stabilityKey, rawKind, dataAt]);

  // Publish the rendered (stabilized) kind for the top bar's workspace tabs. It
  // is retained after unmount; a null derivation clears it, so a stale kind can't
  // outrank the row's fresher persisted state.
  const islandKind = island?.kind ?? null;
  const githubAt = data?.githubAt ?? 0;
  const isDerived = derived !== null;
  useEffect(() => {
    if (prNumber != null) {
      // Only a Local pull request has a second reader.
      publishPrIslandKind(workspace.id, prNumber, islandKind, local ? { at: githubAt, derived: isDerived } : undefined);
    }
  }, [workspace.id, prNumber, islandKind, local, githubAt, isDerived]);
  const holdsRow = local && active && isDerived;
  useEffect(() => holdsRow && prNumber != null ? holdPrIslandKind(workspace.id, prNumber) : undefined, [workspace.id, prNumber, holdsRow]);

  // ⇧⌘K, ⌥⌘L and ⇧⌘M run the button this row shows, under its own gates.
  // Commit and push falls back to Push when there is nothing to commit.
  useGitShortcutRequests(
    ISLAND_SHORTCUTS,
    active && derived !== null && island !== null,
    (kind) => {
      const actions = island?.actions ?? [];
      const action =
        actions.find((candidate) => candidate.kind === kind) ??
        (kind === "commit-and-push" ? actions.find((candidate) => candidate.kind === "push") : undefined);
      const title = `${GIT_SHORTCUTS[kind]} isn't available`;
      if (!action) {
        toast.error(title, island ? { description: island.label } : undefined);
        return;
      }
      const gated = agentWorking && isActionGatedWhileAgentWorking(action);
      const claimBlocked = isActionDisabledByIslandClaim(
        acting?.behavior === "create" ? "push" : acting?.behavior ?? null,
        action,
      );
      const reason = gated
        ? AGENT_WORKING_REASON
        : action.disabledReason ?? (claimBlocked ? "Another Git action is running." : null);
      if (reason) {
        toast.error(title, { description: reason });
        return;
      }
      runAction(action);
    },
  );

  if (prNumber == null) return null;

  const actionState = (action: PrIslandAction) => {
    const gated = agentWorking && isActionGatedWhileAgentWorking(action);
    const claimBlocked = isActionDisabledByIslandClaim(
      acting?.behavior === "create" ? "push" : acting?.behavior ?? null,
      action,
    );
    return { running: acting?.kind === action.kind, disabled: claimBlocked || gated, reason: gated ? AGENT_WORKING_REASON : null };
  };

  if (presentation === "git-status") {
    // Terminal PRs don't resolve mergeability; their settled GitHub state suffices.
    const terminalPr = pr?.state === "merged" || pr?.state === "closed";
    const githubPrKnown = (data?.githubLoaded === true || pr !== null) &&
      (terminalPr || pr?.mergeableState.toLowerCase() !== "unknown");
    const derivedGitStatus = inputs && status && counts ? deriveGitStatus(inputs) : null;
    const gitStatus = derivedGitStatus?.kind === "up-to-date" && !githubPrKnown
      ? null
      : derivedGitStatus;
    const stableGitStatus = stabilizeGitStatusState(stabilityKey, gitStatus);
    const unavailable = stableGitStatus === null &&
      data !== null &&
      !data.refreshing &&
      !data.githubLoaded;
    return (
      <GitStatusCard
        state={stableGitStatus}
        unavailable={unavailable}
        checklist={{
          uncommitted: counts ? counts.uncommitted : null,
          ahead: status?.ahead ?? null,
          behind: status?.behind ?? null,
          conflicts: status ? status.conflicted.length > 0 || status.conflictState != null : null,
          behindBase: pr ? pr.mergeableState === "behind" ? (pr.behindBy ?? null) : 0 : null,
          baseBranch: pr?.baseBranch ?? workspace.baseBranch ?? "base",
        }}
        actionState={actionState}
        onAction={runAction}
      />
    );
  }

  const tone: PrIslandTone = island?.tone ?? "neutral";
  const prWebUrl = data?.pr?.url || workspace.prUrl || null;
  const wakingForMerge = acting?.kind === "merge" && (cloudDocument?.status === "stopped" || cloudDocument?.status === "waking");

  return (
    <div
      data-pr-island=""
      className={cn(
        // The tab row's separator frames the tinted flush row above; its own
        // one-pixel hairline frames it against the Changes surface below.
        "flex h-10 shrink-0 items-center gap-2.5 border-b pr-1.5 pl-3",
        "@container/pr-row",
        CARD_TONE[tone],
      )}
      aria-busy={!island || undefined}
    >
      {/* View PR ↗ — focuses the Review tab (the in-app review surface); the
          tab's own header keeps the "Open on GitHub" external link. */}
      <ViewPrChip prNumber={prNumber} url={prWebUrl} className={CHIP_TONE[tone]} onShow={elsewhere ? undefined : () => showPr()} />
      {island ? (
        <span
          className={cn(
            // ml-1 sets the status label off from the View-PR chip (the row's
            // gap-2.5 alone read too tight); the label's right side is absorbed
            // by the flex-1 spacer, so only the chip↔label gap grows.
            "ml-1 inline-flex min-w-0 items-center gap-1.5 text-sm font-medium",
            LABEL_TONE[tone],
          )}
        >
          {island.kind === "closed" && (
            <GitPullRequestClosed className="text-red-on-bg size-3.5 shrink-0" />
          )}
          <span className="min-w-0 truncate">{wakingForMerge ? "Waking cloud workspace…" : island.label}</span>
          {!wakingForMerge && island.note && <span className="min-w-0 truncate font-normal">· {island.note}</span>}
        </span>
      ) : (
        // Workspace metadata confirms this PR before detailed checks arrive.
        <span className="text-fg2 ml-1 min-w-0 truncate text-sm font-medium">
          {workspace.prState === "draft" ? "Draft pull request" : workspace.prState === "merged" ? "Merged" :
            workspace.prState === "closed" ? "Closed" : "Pull request open"}
        </span>
      )}
      <div className="flex-1" />
      {(island?.actions ?? []).map((action) => {
        const Icon = ACTION_ICON[action.kind];
        const gated = agentWorking && isActionGatedWhileAgentWorking(action);
        const claimBlocked = isActionDisabledByIslandClaim(
          acting?.behavior === "create" ? "push" : acting?.behavior ?? null,
          action,
        );
        return (
          <Tooltip
            key={action.kind}
            label={gated ? AGENT_WORKING_REASON : action.disabledReason ??
              (action.kind === "merge" ? mergeButtonTooltip(data?.pr?.allowedMergeMethods)
                : action.kind === "merge-when-ready" ? mergeWhenReadyTooltip(data?.pr?.allowedMergeMethods) : action.label)}
          >
            {/* span keeps the tooltip live over a disabled button (disabled
                elements receive no pointer events, so the wrapper triggers). */}
            <span className="inline-flex shrink-0">
              <button
                type="button"
                disabled={claimBlocked || gated || !!action.disabledReason}
                onClick={() => runAction(action)}
                className={cn(BTN_BASE, actionButtonClass(action, tone))}
              >
                {acting?.kind === action.kind ? (
                  <ZerosSpinner size={14} tone="inherit" />
                ) : (
                  Icon && <Icon className="size-3.5" />
                )}
                {/* Beside Continue, a narrow panel has room for its icon only. */}
                <span className={cn(action.kind === "archive" && island!.actions.length > 1 && "@max-[352px]/pr-row:sr-only")}>{action.label}</span>
              </button>
            </span>
          </Tooltip>
        );
      })}
    </div>
  );
}
