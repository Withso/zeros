// ──────────────────────────────────────────────────────────
// ReviewSurface — THE pinned workbench Review tab
// ──────────────────────────────────────────────────────────
//
// The PR review surface, second in workbench and never closable. Workbench owns one
// shared PR STATUS row above the retained Changes/Review bodies (Target branch
// + Create PR without a PR, the live status island with one); this body owns
// ReviewView
// (PR header / state / merge + Changes / Commits / Checks / Reviews sub-tabs)
// for the active workspace's PR. Available for GitHub repositories even before
// a PR exists, so instead of appearing/disappearing with the PR
// it renders an explanatory empty state until one exists. The status island's
// #N chip / Show-checks land here (use-open-review-tab).
//
// Data flows through the shared git refresh bus (useGitRefreshKey): agent
// commits/pushes and gh writes re-pull the PR, checks, commits and reviews.
// ──────────────────────────────────────────────────────────

import React from "react";

import { useActiveWorkspace } from "@/renderer/state/use-active-workspace";
import { useWorkspaceDispatch } from "@/renderer/state/store";
import { useGitRefreshKey } from "../../use-git-refresh-key";
import { useWorkspaceAgentWorking } from "../../pr/use-agent-working";
import { useRepositoryPrompts } from "../../pr/repository-prompts";
import { type WorkbenchTab } from "../tab-model";
import { parseRemote, remoteWebUrl } from "../../pr/github-url";
import { resolveReviewProvider } from "../../pr/review-provider";
import { EmptyState, useSourceTarget } from "./changes-tab";
import { ReviewView } from "./review-tab";
import { ReviewHostUnavailable, reviewSurfaceState } from "./review-surface-state";
import { isWorkspacePrSyncEligible, retryWorkspacePrDiscovery } from "../../pr/use-workspace-pr-sync";
import { useWorkspacePrDiscoveryState, workspacePrDiscoveryKey } from "../../pr/workspace-pr-discovery-state";
import { useReviewGithubFailure } from "../../pr/review-github-failure";
import { isCloudWorkspace, parseCloudScopedId } from "../../../platform/bridge/cloud-workspace-key";
import { WorkbenchEmptyState, useWorkbenchStatusSource } from "../tab-status";
import { PrStatusIsland } from "../../pr/pr-status-island";
import { useNativeRuntime } from "@/renderer/platform/runtime";
import { useRepositoryRemote } from "../../../features/repositories/use-repository-remote";

interface TabBodyProps {
  tab: WorkbenchTab;
  active: boolean;
  scope?: string;
}

// Memoised like the other workbench bodies; the hooks below still see live
// workspace/refresh updates through context and subscriptions.
export const ReviewSurface = React.memo(function ReviewSurface({
  tab,
  active,
  scope,
}: TabBodyProps) {
  const dispatch = useWorkspaceDispatch();
  const nativeReady = useNativeRuntime().ready;
  const { workspace, isLocalMain, changesTarget } = useSourceTarget();
  // The owning project supplies the provider host for the review connection.
  const { project } = useActiveWorkspace();
  const { remoteUrl } = useRepositoryRemote(project?.repoRoot, project?.originUrl ?? null, active);
  // `project.originUrl` is a boot cache that is blank for folders registered
  // without one, so a missing host is "unknown", not "not GitHub". A workspace
  // only carries a prNumber because a GitHub engine path stamped it, so falling
  // back to github.com keeps that PR reviewable instead of claiming the repo
  // lives on another forge. A known host Zeros can't review says so.
  const remoteHost = parseRemote(remoteUrl)?.host ?? null;
  const provider = resolveReviewProvider(remoteHost ?? "github.com");
  // Agent turn-end / git & gh writes / editor saves → re-pull the PR surface.
  const refreshKey = useGitRefreshKey(workspace?.path, changesTarget, active);
  // Parks the header's Merge / Mark-as-ready writes while a turn is in flight.
  const agentWorking = useWorkspaceAgentWorking(workspace);
  const fixInstructions = useRepositoryPrompts(workspace, active).fix_errors;
  const discovery = useWorkspacePrDiscoveryState(workspacePrDiscoveryKey(workspace));
  // Cloud v2 observes PR metadata through its workspace row; it has no gh.*
  // bridge operations. This source describes Local discovery only.
  const discovering = isWorkspacePrSyncEligible(workspace) &&
    !isCloudWorkspace(workspace?.path) && !isCloudWorkspace(workspace?.id) &&
    !parseCloudScopedId(workspace?.id);
  const discoveryError = useReviewGithubFailure(
    discovering ? discovery.error : null,
    { workspaceId: workspace?.id, active: active && discovering },
  );
  useWorkbenchStatusSource({
    error: discoveryError,
    pending: discovering && discovery.pending,
    primary: true,
    hasContent: !discovering || discovery.checked,
    active: active && discovering,
    retry: discovering && workspace ? () => retryWorkspacePrDiscovery(workspace.id) : undefined,
  }, `pr-discovery:${workspace?.id ?? "none"}`);

  // The trunk ("Local main") never has a PR — main is the base a PR merges
  // INTO — and a workspace without one has nothing to review yet.
  const state = reviewSurfaceState({
    discovering: discovering && !discovery.checked,
    remoteHost,
    hasProvider: provider !== null,
    hasPullRequest: !!workspace && !isLocalMain && workspace.prNumber != null,
  });
  const body =
    state === "discovering" ? (
      <WorkbenchEmptyState type="review" />
    ) : state === "other-host" && remoteHost ? (
      <ReviewHostUnavailable host={remoteHost} url={remoteWebUrl(remoteUrl)?.url ?? null} />
    ) : state !== "review" || !workspace || workspace.prNumber == null || !provider ? (
      <EmptyState
        title="No pull request"
      />
    ) : (
      <ReviewView
        // Per-workspace remount — don't carry a prior workspace's PR / auth
        // state across a chat or workspace switch.
        key={workspace.id}
        provider={provider}
        workspaceId={workspace.id}
        cwd={workspace.path}
        baseBranch={workspace.baseBranch ?? "main"}
        branch={workspace.branch}
        prNumber={workspace.prNumber}
        prUrl={workspace.prUrl ?? null}
        repoSlug={workspace.repoSlug ?? null}
        refreshKey={refreshKey}
        // Live polling runs only while this is the visible workbench tab.
        active={active}
        agentWorking={agentWorking}
        fixInstructions={fixInstructions}
        gitStatus={
          <PrStatusIsland
            key={workspace.id}
            workspace={workspace}
            active={active}
            localDesktop={nativeReady}
            presentation="git-status"
          />
        }
        sub={tab.reviewSubtab ?? "overview"}
        onSubChange={(reviewSubtab) =>
          dispatch({
            type: "UPDATE_WORKBENCH_TAB",
            id: tab.id,
            scope,
            updates: { reviewSubtab },
          })
        }
      />
    );
  return <div className="bg-bg1 flex h-full min-h-0 flex-col">{body}</div>;
});
