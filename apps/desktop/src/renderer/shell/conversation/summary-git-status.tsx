import React, { useLayoutEffect, useRef } from "react";
import { useNativeRuntime } from "../../platform/runtime";
import {
  gitPush,
  gitStatus,
  gitPull,
  ghPrGet,
  ghPrMarkReady,
  gitErrorDescription,
  isGitErrorShape,
  type Workspace,
} from "../../platform/git";
import { Button, Tooltip } from "../../shared/ui/primitives";
import { toast } from "../../shared/ui/primitives/elements";
import { ZerosSpinner } from "../../shared/ui/loading";
import { useGitRemote } from "../../features/settings/use-git-remote";
import { useRepositoryRemote } from "../../features/repositories/use-repository-remote";
import { notifyWorkspacesChanged } from "../../state/use-projects";
import { CreatePrButton } from "../pr/create-pr-button";
import { firstPushReason } from "../pr/create-pr-action";
import { isGithubDotComRemote } from "../pr/github-url";
import { useShowReviewTab } from "../pr/use-open-review-tab";
import { useSendToActiveChat } from "../pr/use-send-to-active-chat";
import {
  AGENT_WORKING_REASON,
  useWorkspaceAgentWorking,
} from "../pr/use-agent-working";
import {
  claimWorkspaceGitAction,
  releaseWorkspaceGitAction,
  useWorkspaceGitActionClaim,
} from "../pr/workspace-git-action-claims";
import { triggerGitRefresh } from "../use-git-refresh-key";
import {
  invalidateSummaryGit,
  useSummaryGitStatus,
} from "./summary-git-status-data";
import {
  summaryGitBlocker,
  summaryGitPrompt,
  summaryGitRows,
  type SummaryGitFacts,
  type SummaryGitRow,
} from "./summary-git-status-model";

const ACTION_CLASS =
  "text-fg3 hover:text-fg1 enabled:hover:bg-selected-bg focus-visible:bg-selected-bg shrink-0 font-normal";
const ROW_CLASS =
  "flex min-w-0 items-center gap-2 rounded-md px-1.5 py-0.5 hover:bg-bg2-hover focus-within:bg-bg2-hover";
const LABEL_CLASS = "text-fg1 min-w-0 flex-1 truncate text-xs";

/** Mounted only for managed Local Git workspaces, for both owner types. */
const publishedUpstream = (facts: SummaryGitFacts | null | undefined) =>
  facts?.sourceUpstream ?? (facts?.publish ? `${facts.publish.remote}/${facts.publish.branch}` : null);

export function SummaryGitStatus({
  workspace,
  originUrl,
  active,
  onNavigate,
}: {
  workspace: Workspace;
  originUrl: string | null;
  active: boolean;
  onNavigate: () => void;
}) {
  const nativeReady = useNativeRuntime().ready;
  const { git, pr, refresh, error, readError, connected } = useSummaryGitStatus(
    workspace,
    active && nativeReady,
  );
  const agentWorking = useWorkspaceAgentWorking(workspace);
  const acting = useWorkspaceGitActionClaim(workspace.id);
  const sendToChat = useSendToActiveChat(workspace.path);
  const showPr = useShowReviewTab();
  const remote = useGitRemote(workspace.repoRoot);
  const { remoteUrl } = useRepositoryRemote(workspace.repoRoot, originUrl, active && nativeReady);
  const facts = git.data;
  const branch = facts?.branch ?? workspace.branch;
  const pushScope = JSON.stringify([workspace.organizationId, workspace.id, workspace.path, workspace.repoRoot, remote, branch]);
  const pushRetry = useRef<{ scope: string; run: () => Promise<void> } | null>(null);
  const rows = summaryGitRows({
    facts,
    prNumber: workspace.prNumber,
    prState: workspace.prState,
    pr: pr.data ?? null,
    baseBranch: workspace.baseBranch,
  });
  const unavailable = !nativeReady || !connected
    ? "The engine is reconnecting"
    : error
      ? "Refresh Git status before continuing"
      : readError || !facts
        ? "Reading Git status…"
        : undefined;
  const createReason =
    unavailable ??
    summaryGitBlocker(facts) ??
    (facts?.all === 0
      ? "Nothing to PR yet — this branch has no changes"
      : undefined);

  const disabledReason = (row: SummaryGitRow) => {
    if (row.action === "view-pr") return undefined;
    const ready = row.action === "ready-for-review";
    if (agentWorking && !ready) return AGENT_WORKING_REASON;
    return unavailable ?? row.disabledReason ??
      (acting && !(ready && acting.behavior === "prompt") ? "Another Git action is running" : undefined);
  };

  const run = async (row: SummaryGitRow) => {
    if (!active) return;
    if (row.action === "view-pr") {
      showPr();
      onNavigate();
      return;
    }
    if (disabledReason(row) || !facts) return;
    // Native Pull addresses the configured remote's same-named branch. A
    // differently configured upstream needs an explicit, inspected integration.
    // A continued branch's own source branch is its intended upstream.
    const foreignUpstream =
      facts.upstream &&
      facts.upstream !== `${remote}/${branch}` &&
      facts.upstream !== publishedUpstream(facts);
    const direct =
      row.action === "ready-for-review" ||
      ((row.action === "push" || row.action === "pull") && !foreignUpstream);
    const owner = claimWorkspaceGitAction(workspace.id, {
      kind: row.action,
      behavior: !direct
        ? "prompt"
        : row.action === "ready-for-review"
          ? "ready"
          : row.action === "push"
            ? "push"
            : "pull",
    });
    if (!owner) return;
    const finish = () => {
      invalidateSummaryGit(workspace);
      triggerGitRefresh(workspace.path);
      notifyWorkspacesChanged(workspace.repoSlug);
      releaseWorkspaceGitAction(owner);
    };
    if (!direct) {
      if (row.action === "push" || row.action === "commit-and-push" || row.action === "pull-base") {
        const status = await gitStatus(workspace.id, { includeTracking: false, includeFirstPush: true }).catch(() => null);
        const reason = status && firstPushReason(status, { requireVerifiedDestination: false });
        if (reason) {
          toast.error("Couldn't prepare the push", { description: reason });
          releaseWorkspaceGitAction(owner);
          return;
        }
      }
      const text =
        foreignUpstream && (row.action === "push" || row.action === "pull")
          ? `Inspect this branch's tracking configuration before ${row.action === "pull" ? "pulling" : "pushing"}: its upstream is ${facts.upstream}, while the configured push destination is ${remote}/${facts.branch ?? workspace.branch}. Reconcile the intended branch safely, preserving all commits and uncommitted work. Do not push into the base branch, discard work, or force-push.`
          : summaryGitPrompt(row, facts, workspace.baseBranch, remote);
      const sent = sendToChat({
        text,
        displayText: row.label,
        autoAction:
          row.action === "commit-and-push"
            ? "commit-and-push"
            : row.action === "pull-base"
              ? "update-branch"
              : "resolve",
        onSettled: finish,
      });
      if (!sent) releaseWorkspaceGitAction(owner);
      return;
    }
    try {
      if (row.action === "push") await gitPush({ workspaceId: workspace.id });
      else if (row.action === "pull") {
        const result = await gitPull({
          workspaceId: workspace.id,
          strategy: "rebase",
          autoStash: true,
        });
        if (result.conflicts.length)
          toast.error("Pull hit merge conflicts", {
            description:
              "Use Resolve to finish the operation and preserve your changes.",
          });
      } else if (workspace.prNumber != null) {
        // This row shows no revision: mark ready the one a read now reports.
        const shown = await ghPrGet({ workspaceId: workspace.id, prNumber: workspace.prNumber });
        await ghPrMarkReady({
          workspaceId: workspace.id,
          prNumber: workspace.prNumber,
          revision: { headSha: shown.headSha, baseSha: shown.baseSha },
        });
      }
    } catch (error) {
      if (row.action === "push" && isGitErrorShape(error) && error.code === "FIRST_PUSH_PROBE_UNAVAILABLE") {
        if (pushRetry.current?.scope === pushScope) {
          toast.error(error.message, {
            action: { label: "Retry", onClick: async () => {
              const current = pushRetry.current;
              if (current?.scope === pushScope) await current.run();
            } },
          });
        } else toast.error(error.message);
        return;
      }
      toast.error(
        row.action === "push"
          ? "Couldn't push"
          : row.action === "pull"
            ? "Couldn't pull"
            : "Couldn't mark ready for review",
        { description: gitErrorDescription(error) },
      );
    } finally {
      finish();
    }
  };

  useLayoutEffect(() => {
    const row = rows.find(item => item.action === "push");
    const sameUpstream = !facts?.upstream || facts.upstream === `${remote}/${branch}` ||
      facts.upstream === publishedUpstream(facts);
    pushRetry.current = active && row && sameUpstream ? { scope: pushScope, run: () => run(row) } : null;
    return () => { pushRetry.current = null; };
  });

  return (
    <section
      aria-label="Git status"
      className="border-border1 border-t pt-3"
      data-summary-git-status=""
    >
      <div className="text-fg3 text-3xxs mb-1 px-1.5 font-medium">
        Git status
      </div>
      {workspace.prNumber == null &&
        isGithubDotComRemote(remoteUrl) && (
          <div className="px-1.5 py-1">
            <CreatePrButton
              workspace={workspace}
              originUrl={remoteUrl}
              appearance="primary"
              size="compact"
              active={active && nativeReady}
              disabled={!!createReason}
              disabledReason={createReason}
            />
          </div>
        )}
      {rows.map((row) => {
        const reason = disabledReason(row);
        return (
          <div
            key={row.id}
            className={ROW_CLASS}
            data-git-status-row={row.id}
          >
            <Tooltip label={row.name} side="left">
              <span className={LABEL_CLASS}>{row.name}</span>
            </Tooltip>
            <Tooltip label={reason ?? ""} disabled={!reason}>
              <span className="inline-flex shrink-0">
                <Button
                  variant="ghost"
                  size="compact"
                  className={ACTION_CLASS}
                  disabled={!active || !!reason}
                  aria-label={row.label}
                  aria-busy={acting?.kind === row.action || undefined}
                  onClick={() => void run(row)}
                >
                  {acting?.kind === row.action && (
                    <span aria-hidden="true">
                      <ZerosSpinner size={12} tone="inherit" />
                    </span>
                  )}
                  {row.label}
                </Button>
              </span>
            </Tooltip>
          </div>
        );
      })}
      {error && (
        <div className={ROW_CLASS}>
          <span className={LABEL_CLASS}>Git status unavailable</span>
          <Button
            variant="ghost"
            size="compact"
            className={ACTION_CLASS}
            onClick={refresh}
            disabled={!active || !nativeReady || !connected}
          >
            Retry
          </Button>
        </div>
      )}
      {facts && !error && rows.length === 0 && (
        <p className="text-fg1 truncate px-1.5 py-1 text-xs">Working tree clean</p>
      )}
    </section>
  );
}
