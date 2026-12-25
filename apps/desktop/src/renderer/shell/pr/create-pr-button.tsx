// Shared PR controls for every workspace. Direct creation commits pending
// Code + Design and publishes the branch; the primary action asks the agent.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ExternalLink,
  GitPullRequestCreate,
  GitPullRequestDraft,
} from "lucide-react";

import { cn } from "../../shared/ui/cn";
import {
  SplitButton,
  Tooltip,
  splitButtonClasses,
} from "@/renderer/shared/ui/primitives";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { toast } from "../../shared/ui/primitives/elements";
import { GIT_SHORTCUTS, useGitShortcutRequests, type SurfaceGitShortcut } from "./git-shortcuts";
import {
  ghPrCreate,
  ghRepoAccess,
  gitChangeCounts,
  gitCommit,
  gitDiff,
  gitLog,
  gitRepoBranchCatalog,
  gitStatus,
  isGitErrorShape,
  isWorkspaceOpStillRunning,
  type GithubRepoAccess,
  type StatusResult,
  type Workspace,
} from "../../platform/git";
import { shellOpenUrl } from "../../platform/app";
import { buildPrInstructions, prBubbleDisplayText } from "./pr-instructions";
import { githubCompareUrl, isGithubDotComRemote, parseRemote } from "./github-url";
import { useGitRemote } from "../../features/settings/use-git-remote";
import { useRepositoryRemote } from "../../features/repositories/use-repository-remote";
import { useSendToActiveChat } from "./use-send-to-active-chat";
import { useRepositoryPrompts, withRepositoryInstructions } from "./repository-prompts";
import {
  AGENT_WORKING_REASON,
  useWorkspaceAgentWorking,
} from "./use-agent-working";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import {
  createPullRequestForWorkspace,
  firstPushReason,
  AutoCommitBlockedError,
  AutoCommitError,
  GithubAccessError,
  isPrAccessBlocked,
} from "./create-pr-action";
import { describeAutoCommitBlock, describeAutoCommitFailure } from "./pr-auto-commit";
import { triggerGitRefresh } from "../use-git-refresh-key";
import {
  describePrAccessBlock,
  describePrCreateFailure,
  type PrAccessFacts,
  type PrBlockMessage,
} from "./pr-github-access";
import { notifyWorkspacesChanged } from "../../state/use-projects";
import { useOpenGithubSettings } from "../../features/settings/use-open-github-settings";
import { localGithubDiagnosis } from "./review-github-failure";
import {
  claimPrCreateAction,
  releasePrCreateAction,
} from "./pr-create-claim";
import { useWorkspaceGitActionClaim } from "./workspace-git-action-claims";
import {
  cloudTargetForValue,
  isCloudWorkspace,
} from "../../platform/bridge/cloud-workspace-key";
import { cloudGithubPrAuthorityFor } from "../../platform/cloud-github-pr";
import { cloudGithubPrScope } from "../../platform/cloud-github-pr-scope";
import { retryWorkspacePrDiscovery } from "./use-workspace-pr-sync";

const CLOUD_PR_REFRESH_MESSAGE: PrBlockMessage = {
  title: "Refresh this workspace's GitHub status",
  description:
    "The repository or branch could not be verified. Refresh GitHub status, then try again.",
  openSettings: false,
};

// The shared dropdown chrome in its SPLIT form (primitives/select.tsx): same
// 6px corners, 13px text, 14px glyphs, border3 shell and selected-bg hover
// as the Target-branch dropdown across the row — only the action segment and
// the ▾ menu segment hover independently. `enabled:` hovers keep a disabled
// control inert under the cursor while its tooltip explains why.
interface CreatePrButtonProps {
  workspace: Workspace;
  /** An explicit chat for a background workspace preview. */
  chatId?: string | null;
  onMenuOpenChange?: (open: boolean) => void;
  /** The owning project's origin remote (for the "Create PR manually" URL). */
  originUrl: string | null;
  /** Externally disabled (e.g. the Changes tab's PR row keeps the button
   *  ALWAYS visible but inert while the branch has nothing to PR). */
  disabled?: boolean;
  /** Tooltip shown on the main segment while `disabled` explains why. */
  disabledReason?: string;
  appearance?: "secondary" | "primary";
  size?: "default" | "compact";
  /** A retained Summary must close its portalled menu when hidden. */
  active?: boolean;
  /** This button runs ⇧⌘P, once its enabled state is known. */
  takesShortcut?: boolean;
  /** On another computer: the branch's name on GitHub. */
  computerHead?: string;
}

const CREATE_PR_SHORTCUT: readonly SurfaceGitShortcut[] = ["create-pr"];

export function CreatePrButton(props: CreatePrButtonProps) {
  const { remoteUrl } = useRepositoryRemote(props.workspace.repoRoot, props.originUrl, props.active && props.computerHead === undefined);
  return isGithubDotComRemote(remoteUrl) ? <GithubCreatePrButton {...props} originUrl={remoteUrl} /> : null;
}

/** Create PR in a workspace that can't open one: the same control, explaining why. */
export function UnavailableCreatePrButton({ reason }: { reason: string }) {
  return <SplitButton menuLabel="More PR options" menu={null} onClick={() => {}} disabledReason={reason}><GitPullRequestCreate /><span>Create PR</span></SplitButton>;
}

function GithubCreatePrButton({
  workspace,
  chatId,
  onMenuOpenChange,
  originUrl,
  disabled,
  disabledReason,
  appearance = "secondary",
  size = "default",
  active = true,
  takesShortcut = false,
  computerHead,
}: CreatePrButtonProps) {
  const sendToChat = useSendToActiveChat(workspace.path, chatId);
  const claimed = useWorkspaceGitActionClaim(workspace.id);
  const busy = claimed?.kind === "create-pr";
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => { if (!active) setMenuOpen(false); }, [active]);
  const classes = splitButtonClasses(appearance, size);
  // The repo's configured push/PR remote — the brief must name the same
  // remote the engine's own git ops use.
  const remote = useGitRemote(workspace.repoRoot);
  const createPrInstructions = useRepositoryPrompts(workspace, active && computerHead === undefined).create_pr;
  // Parked while the agent has a turn in flight: the prompt would queue
  // behind the very turn still reshaping the branch, and the PR brief's
  // uncommitted/upstream counts would describe a half-done tree.
  const workspaceAgentWorking = useWorkspaceAgentWorking(workspace, chatId === undefined);
  const agentWorking = workspaceAgentWorking;
  const inert = !!claimed || disabled === true || agentWorking || !active;
  // Guards read LIVE state through a ref, not through a captured render.
  // "Ask agent" is reachable from a toast that outlives the click that raised
  // it, so a closure-captured `agentWorking` would happily queue a PR brief
  // behind a turn that started in between — the exact thing the gate exists to
  // prevent. The exact-workspace claim is shared outside this component so it
  // also closes double-clicks and Changes/Review → File → back remount races.
  const gateRef = useRef({ disabled: false, agentWorking: false });
  gateRef.current = { disabled: disabled === true || !active, agentWorking };
  const claim = useCallback((behavior: "prompt" | "create" = "create") => {
    if (gateRef.current.disabled) return null;
    if (gateRef.current.agentWorking) {
      // Only the toast's "Ask agent" button can reach this — both real buttons
      // are already disabled by the same gate. It outlives the click that
      // raised it, so a turn can begin in between; say so rather than swallow
      // the click, because the user has no disabled state to read here.
      toast.error("Agent is working", { description: AGENT_WORKING_REASON });
      return null;
    }
    return claimPrCreateAction(workspace.id, behavior);
  }, [workspace.id]);

  const openGithubSettings = useOpenGithubSettings();
  // A Local sign-in refusal can't tell "never connected" from "needs
  // re-authorization"; Settings can, and its diagnosis replaces "Connect GitHub".
  const withDiagnosis = useCallback(
    async <T extends PrAccessFacts>(facts: T): Promise<T> =>
      facts.code === "NOT_AUTHENTICATED"
        ? { ...facts, diagnosis: await localGithubDiagnosis(workspace.id) }
        : facts,
    [workspace.id],
  );

  const showBlockToast = useCallback(
    (message: PrBlockMessage) => {
      toast.error(message.title, {
        description: message.description,
        ...(message.openSettings
          ? {
              action: {
                label: "Open GitHub settings",
                onClick: openGithubSettings,
              },
            }
          : {}),
      });
    },
    [openGithubSettings],
  );

  const askAgentToCreate = useCallback(
    async (draft: boolean) => {
      const owner = claim("prompt");
      if (!owner) return;
      let releaseOnExit = true;
      try {
        // Its agent opens it with that computer's own tool, which knows the branch, the target and what GitHub allows there.
        if (computerHead !== undefined) {
          releaseOnExit = !sendToChat({ text: draft ? "Open a draft pull request." : "Open a pull request.", onSettled: () => releasePrCreateAction(owner) });
          return;
        }
        // Cross-check access BEFORE spending a turn. The agent's `gh pr create`
        // runs through the same brokered credential this probe tests (see the
        // gh shim in the engine's credential broker), so a repository the
        // connection can't reach fails for the agent too — only later, after it
        // has reviewed the diff and written a commit the user didn't ask for.
        const access = await ghRepoAccess(workspace.id);
        if (isPrAccessBlocked(access)) {
          showBlockToast(describePrAccessBlock(await withDiagnosis(access)));
          return;
        }
        const cloud = cloudTargetForValue(workspace.id);
        // A repository of a workspace of several: that repository's own authority.
        const authority = cloud ? cloudGithubPrAuthorityFor(workspace.id) : undefined;
        const scope = cloud ? cloudGithubPrScope(workspace.id) : undefined;
        // Cloud's repository is selected by its immutable server identity.
        // A restored or deliberately customized remote cannot replace it.
        // Unlike direct creation, an agent brief has no later server step
        // that can supply a missing target before it starts committing.
        if (cloud && (
          access.state !== "ok" || !authority ||
          authority.branch !== workspace.branch ||
          authority.baseBranch !== workspace.baseBranch
        )) {
          showBlockToast(CLOUD_PR_REFRESH_MESSAGE);
          return;
        }
        // Best-effort live facts; failures stay explicitly unknown. Inventing
        // "clean" or "no upstream" here can make the agent skip work or push
        // with the wrong assumptions precisely when the bridge is unhealthy.
        let uncommittedCount: number | null = null;
        let statusKnown = false;
        let hasUpstream: boolean | null = null;
        let pushBranch: string | undefined;
        let briefRemote = remote;
        let repository = authority?.repository;
        // The blocker facts come from the SAME status read — this path is the
        // recovery the conflict refusal offers, so the brief has to name what
        // the direct create refused to commit.
        let conflictedCount = 0;
        let operationInProgress: StatusResult["conflictState"] = null;
        const [status, counts, catalog] = await Promise.allSettled([
          gitStatus(workspace.id, { includeFirstPush: true }),
          gitChangeCounts(workspace.id),
          cloud
            ? Promise.resolve(null)
            : gitRepoBranchCatalog({ repoRoot: workspace.repoRoot }),
        ]);
        if (status.status === "fulfilled") {
          const reason = firstPushReason(status.value);
          if (reason) {
            toast.error("Couldn't create the pull request", { description: reason });
            return;
          }
          statusKnown = true;
          hasUpstream = Boolean(status.value.upstream);
          pushBranch = status.value.pushBranch;
          // A continued branch publishes on its own source remote.
          if (status.value.pushBranch && status.value.pushRemote) briefRemote = status.value.pushRemote;
          conflictedCount = status.value.conflicted.length;
          operationInProgress = status.value.conflictState;
        }
        if (counts.status === "fulfilled") {
          // The prompt describes the net HEAD-vs-worktree diff. Summing
          // porcelain buckets would count one `AD` path twice even though the
          // staged add and disk deletion cancel out completely.
          uncommittedCount = counts.value.uncommitted;
        }
        if (catalog.status === "fulfilled" && catalog.value) {
          const configured =
            catalog.value.remotes.find(
              (candidate) => candidate.name === briefRemote,
            ) ??
            catalog.value.remotes.find(
              (candidate) => candidate.name === catalog.value?.effectiveRemote,
            );
          const parsed =
            configured?.isGitHub === true ? parseRemote(configured.url) : null;
          if (parsed) repository = `${parsed.owner}/${parsed.repo}`;
        }
        if (cloud && (
          scope !== cloudGithubPrScope(workspace.id) ||
          JSON.stringify(authority) !== JSON.stringify(cloudGithubPrAuthorityFor(workspace.id))
        )) {
          showBlockToast(CLOUD_PR_REFRESH_MESSAGE);
          return;
        }
        const text = withRepositoryInstructions(buildPrInstructions({
          branch: workspace.branch,
          ...(pushBranch ? { pushBranch } : {}),
          baseBranch: workspace.baseBranch,
          remote: briefRemote,
          repository,
          uncommittedCount,
          statusKnown,
          conflictedCount,
          operationInProgress,
          hasUpstream,
          draft,
          placement: isCloudWorkspace(workspace.id) ? "cloud" : "local",
        }), createPrInstructions);
        // Auto-sent treatment (2026-07-19): a tidy "Create a PR" bubble with
        // the button's own icon on the blue "sent by Zeros" surface — no
        // attachment pill; the agent still receives the full brief.
        const sent = sendToChat({
          text,
          displayText: prBubbleDisplayText(draft),
          autoAction: draft ? "create-draft-pr" : "create-pr",
          onSettled: () => {
            releasePrCreateAction(owner);
            // An explicit Create PR turn can finish within the cloud probe's
            // broadcast throttle. Its active discovery owner must recheck now.
            if (isCloudWorkspace(workspace.id)) void retryWorkspacePrDiscovery(workspace.id).catch(() => {});
          },
        });
        // Keep the synchronous claim (and spinner) through the accepted turn;
        // onSettled releases it on either success or failure. If no active
        // chat accepted the send, the ordinary finally releases immediately.
        if (sent) releaseOnExit = false;
      } finally {
        if (releaseOnExit) releasePrCreateAction(owner);
      }
    },
    [
      claim,
      showBlockToast,
      withDiagnosis,
      workspace.id,
      workspace.repoRoot,
      workspace.branch,
      workspace.baseBranch,
      remote,
      createPrInstructions,
      sendToChat,
      computerHead,
    ],
  );

  const createDirect = useCallback(
    async (draft: boolean) => {
      const owner = claim();
      if (!owner) return;
      // A definite refusal stops before committing. Unknown probes proceed
      // to the existing authoritative brokered operation.
      const accessProbe = ghRepoAccess(workspace.id);
      let committed = false;
      try {
        await createPullRequestForWorkspace(
          {
            status: (id) => gitStatus(id, { includeFirstPush: true }),
            diff: (args) => gitDiff(args),
            commit: async (args) => {
              const result = await gitCommit(args);
              committed = true;
              triggerGitRefresh(workspace.path);
              notifyWorkspacesChanged(workspace.repoSlug);
              return result;
            },
            log: (args) => gitLog(args),
            create: (args) => ghPrCreate(args),
            access: () => accessProbe,
          },
          {
            workspaceId: workspace.id,
            branch: workspace.branch,
            baseBranch: workspace.baseBranch,
            draft,
          },
        );
        // The workspace row is the durable source for the PR status island.
        // Refresh it instead of showing a redundant success toast.
        notifyWorkspacesChanged(workspace.repoSlug);
      } catch (err) {
        if (err instanceof AutoCommitBlockedError) {
          showBlockToast({ ...describeAutoCommitBlock(err.blocker), openSettings: false });
          return;
        }
        if (err instanceof AutoCommitError) {
          showBlockToast({ ...describeAutoCommitFailure({
            stillRunning: isWorkspaceOpStillRunning(err.failure),
            ...(isGitErrorShape(err.failure) ? { remediation: err.failure.remediation } : {}),
          }), openSettings: false });
          return;
        }
        if (err instanceof GithubAccessError) {
          showBlockToast(describePrAccessBlock(await withDiagnosis(err.access)));
          return;
        }
        // Let the preflight explain the failure when it reached a verdict: a
        // push refused for an unreachable repository surfaces here as a bare
        // NOT_AUTHENTICATED (git reports GitHub's 404 as "Repository not
        // found"), which on its own reads as "you are signed out".
        const access: GithubRepoAccess = await accessProbe;
        // A non-GitError (a bridge timeout, a thrown string) still has to keep
        // whatever sentence it carries — dropping it for generic copy would
        // hide the only detail there is.
        const facts = isGitErrorShape(err)
          ? err
          : { message: err instanceof Error ? err.message : String(err) };
        const copy = describePrCreateFailure(
          await withDiagnosis(facts),
          await withDiagnosis(access),
        );
        showBlockToast(committed ? {
          ...copy,
          description: `${copy.description} Your changes were committed; retry will reuse that commit.`,
        } : copy);
      } finally {
        releasePrCreateAction(owner);
      }
    },
    [
      claim,
      showBlockToast,
      withDiagnosis,
      workspace.id,
      workspace.path,
      workspace.branch,
      workspace.baseBranch,
      workspace.repoSlug,
    ],
  );

  const handleManual = useCallback(async () => {
    const cloud = cloudTargetForValue(workspace.id);
    if (cloud) {
      const access = await ghRepoAccess(workspace.id);
      if (isPrAccessBlocked(access)) {
        showBlockToast(describePrAccessBlock(access));
        return;
      }
      const authority = cloudGithubPrAuthorityFor(workspace.id);
      if (access.state !== "ok" || !authority ||
        authority.branch !== workspace.branch || authority.baseBranch !== workspace.baseBranch) {
        showBlockToast(CLOUD_PR_REFRESH_MESSAGE);
        return;
      }
      const url = githubCompareUrl(
        `https://github.com/${authority.repository}.git`,
        authority.baseBranch,
        authority.branch,
      );
      if (url) void shellOpenUrl(url);
      return;
    }
    if (computerHead !== undefined) {
      const url = githubCompareUrl(originUrl, workspace.baseBranch, computerHead);
      if (url) void shellOpenUrl(url);
      return;
    }
    // Open the compare page on the CONFIGURED remote's repository — in a fork
    // workflow (origin = your fork, git.remote = upstream) the stored origin
    // URL names a different GitHub repo than the one PRs target. Best-effort:
    // fall back to the stored origin URL when the catalog isn't reachable.
    let remoteUrl: string | null = originUrl;
    // A continued branch's PR head is its source branch on its source remote.
    // Both reads start together; neither depends on the other.
    const [statusRead, catalogRead] = await Promise.allSettled([
      gitStatus(workspace.id),
      gitRepoBranchCatalog({ repoRoot: workspace.repoRoot }),
    ]);
    const published = statusRead.status === "fulfilled" ? statusRead.value : null;
    const head = published?.pushBranch ?? workspace.branch;
    try {
      if (catalogRead.status === "rejected") throw catalogRead.reason;
      const catalog = catalogRead.value;
      const configured = catalog?.remotes.find(
        (r) => r.name === (published?.pushBranch && published.pushRemote ? published.pushRemote : catalog.effectiveRemote),
      );
      if (configured) {
        remoteUrl = "githubUrl" in configured && typeof configured.githubUrl === "string"
          ? configured.githubUrl
          : configured.url;
      }
    } catch {
      /* engine unavailable — the stored origin URL is the best we have */
    }
    const url = githubCompareUrl(
      remoteUrl,
      workspace.baseBranch,
      head,
    );
    if (!url) {
      toast.error("Can't open GitHub", {
        description:
          "This project has no recognizable GitHub remote to open a PR against.",
      });
      return;
    }
    void shellOpenUrl(url);
  }, [
    originUrl, workspace.id, workspace.repoRoot,
    workspace.baseBranch, workspace.branch, showBlockToast, computerHead,
  ]);

  // ⇧⌘P runs the main segment: the same agent brief and the same gates.
  useGitShortcutRequests(CREATE_PR_SHORTCUT, takesShortcut && active, () => {
    const reason = claimed
      ? "Another Git action is running."
      : agentWorking
        ? AGENT_WORKING_REASON
        : disabled
          ? (disabledReason ?? null)
          : null;
    if (claimed || agentWorking || disabled) {
      toast.error(`${GIT_SHORTCUTS["create-pr"].label} isn't available`, reason ? { description: reason } : undefined);
      return;
    }
    void askAgentToCreate(false);
  });

  return (
    <div className={classes.shell}>
      <Tooltip
        label={
          agentWorking
            ? AGENT_WORKING_REASON
            : disabled && disabledReason
              ? disabledReason
              : "Send PR creation to the agent"
        }
      >
        {/* span keeps the tooltip live over a disabled button (disabled
            elements receive no pointer events, so the wrapper triggers). */}
        <span className="inline-flex">
          <button
            type="button"
            className={classes.action}
            disabled={inert}
            aria-label="Create PR"
            aria-busy={busy || undefined}
            onClick={() =>
              void askAgentToCreate(false)
            }
          >
            {busy ? (
              <ZerosSpinner
                size={size === "compact" ? 16 : 18}
                tone={appearance === "primary" ? "inverted" : "default"}
                label="Creating PR"
              />
            ) : (
              <GitPullRequestCreate />
            )}
            <span>Create PR</span>
          </button>
        </span>
      </Tooltip>
      <DropdownMenu open={active && menuOpen} onOpenChange={(open) => {
        setMenuOpen(open);
        onMenuOpenChange?.(open);
      }}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={classes.chevron}
            disabled={inert}
            aria-label="More PR options"
          >
            <ChevronDown />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          sideOffset={4}
          className="min-w-[190px]"
        >
          <>
              <DropdownMenuItem onSelect={() => void askAgentToCreate(true)}>
                <GitPullRequestDraft className={cn("text-fg2 size-3.5")} />
                <span>Create draft PR</span>
              </DropdownMenuItem>
              {computerHead === undefined && <DropdownMenuItem onSelect={() => void createDirect(false)}>
                <GitPullRequestCreate className="text-fg2 size-3.5" />
                <span>Create PR directly</span>
              </DropdownMenuItem>}
          </>
          {computerHead === undefined && <DropdownMenuItem onSelect={() => void createDirect(true)}>
            <GitPullRequestDraft className="text-fg2 size-3.5" />
            <span>Create draft directly</span>
          </DropdownMenuItem>}
          <DropdownMenuItem onSelect={() => void handleManual()}>
            <ExternalLink className="text-fg2 size-3.5" />
            <span>Create PR manually</span>
          </DropdownMenuItem>
          {/* Local direct commits run Zeros' hardened Git; the agent route and
              cloud workspaces commit with a Git that runs hooks and signs. */}
          {!isCloudWorkspace(workspace.id) && computerHead === undefined && (
            <p className="text-fg3 max-w-[260px] px-2 pt-1 pb-1.5 text-xs">
              Direct commits skip repository hooks and commit signing.
            </p>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
