import type { ReactNode } from "react";
// ──────────────────────────────────────────────────────────
// PrStatusRow — the shared worktree PR status row
// ──────────────────────────────────────────────────────────
//
//   ┌─────────────────────────────────────────────────────┐
//   │ my-branch → [origin/main ⇅]          [⑃ Create PR ▾] │   (no PR)
//   ├─────────────────────────────────────────────────────┤
//   │ PR #N · status · checks · one-tap actions…           │   (with PR)
//   └─────────────────────────────────────────────────────┘
//
// One row owned by Workbench above the retained Changes and Review tab bodies,
// so creation/status stays mounted — and keeps one live snapshot — across a
// hop between them. With a PR it IS the PR status island (live status +
// one-tap actions); without one it's a bottom-bordered 40px row holding the
// target-branch picker (left) and the Create PR split-button (right). The two
// are mutually exclusive on `prNumber`, exactly like the old topbar
// button/island pair — so an adopted-PR workspace can never see both at once.
//
// Not rendered for Local main (the merge target — it never has a PR).
// ──────────────────────────────────────────────────────────

import { useRemoteCheckout, type RemoteCheckout } from "./remote-checkout";
import { triggerGitRefresh } from "../use-git-refresh-key";
import { isRemoteWorkspaceRow } from "../../state/remote-destination";
import React, { useState } from "react";
import { Upload } from "lucide-react";

import { useNativeRuntime } from "@/renderer/platform/runtime";
import { type Workspace } from "@/renderer/platform/git";
import { PrStatusIsland } from "./pr-status-island";
import { CreatePrButton, UnavailableCreatePrButton } from "./create-pr-button";
import { TargetBranchButton } from "./target-branch-select";
import { useWorkspaceHasChanges } from "./use-workspace-has-changes";
import { isGithubDotComRemote } from "./github-url";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { PanelHeader } from "@/renderer/shared/ui/primitives/panel-header";
import { Button } from "@/renderer/shared/ui/primitives/button";
import { Tooltip } from "@/renderer/shared/ui/primitives";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/renderer/shared/ui/primitives/dialog";
import { useRepositoryRemote } from "../../features/repositories/use-repository-remote";
import { useCloudGithubPrDocument } from "../../platform/use-cloud-github-pr";
import type { CloudGithubUnavailableReason } from "@zeros/protocol/cloud-github-connection";
import { useFirstPush } from "./use-first-push";
import { GIT_SHORTCUTS, useGitShortcutRequests, type SurfaceGitShortcut } from "./git-shortcuts";
import { toast } from "@/renderer/shared/ui/primitives/elements";

const NOTHING_TO_PR = "Nothing to PR yet — this branch has no changes";
const CREATE_PR_SHORTCUT: readonly SurfaceGitShortcut[] = ["create-pr"];

const cloudUnavailableCopy: Record<CloudGithubUnavailableReason, string> = {
  "connection-required": "Connect GitHub in Settings → Integrations to use pull requests.",
  "connection-expired": "Reconnect GitHub in Settings → Integrations to use pull requests.",
  "connection-changed": "Your cloud GitHub connection changed. Refresh this workspace.",
  "installation-required": "Grant the Zeros GitHub App access to this repository in GitHub.",
  "installation-suspended": "Ask your GitHub organization owner to restore the Zeros GitHub App.",
  "access-denied": "Your selected GitHub connection cannot access this repository. Check Settings → Integrations.",
  "sso-required": "Authorize your selected GitHub connection for this organization's SSO.",
  "source-review-required": "This workspace needs its original source access verified. Its files have been retained.",
  "rate-limited": "GitHub rate limit reached. Try again shortly.",
  "unavailable": "Couldn't verify GitHub access. Try again shortly.",
};

type PrStatusRowProps = Omit<Parameters<typeof StandardPrStatusRow>[0], "computer">;

export function PrStatusRow(props: PrStatusRowProps) {
  return props.workspace && isRemoteWorkspaceRow(props.workspace) ? <ComputerPrStatusRow {...props} /> : <StandardPrStatusRow {...props} />;
}

/** The same row, with what another computer and GitHub say about the workspace there. */
function ComputerPrStatusRow(props: PrStatusRowProps) {
  const computer = useRemoteCheckout(props.workspace, props.active);
  if (!computer) return <PanelHeader size="window" />;
  return <StandardPrStatusRow {...props} workspace={computer.workspace} originUrl={computer.originUrl} computer={computer} />;
}

function StandardPrStatusRow({
  workspace,
  originUrl,
  active,
  leading,
  computer,
}: {
  workspace: Workspace | null;
  originUrl: string | null;
  /** Inactive/collapsed workspace surfaces stay inert (no Git/GitHub reads). */
  active: boolean;
  /** Shown first in the row: a workspace of several repositories' switcher. */
  leading?: ReactNode;
  /** The workspace is on another computer. */
  computer?: RemoteCheckout;
}) {
  const engineReady = useNativeRuntime().ready, nativeReady = computer ? computer.connected : engineReady;
  const prWorkspace = workspace;
  // "Anything to PR?" gates the button's ENABLED state (not its visibility —
  // this row is the stable home for PR creation, so the button stays put).
  // Tri-state hook; this row wants the plain boolean (unknown → treated as
  // "nothing to PR yet", preserving the prior disabled-button behavior).
  const cloud = isCloudWorkspace(prWorkspace?.path) || isCloudWorkspace(prWorkspace?.id);
  const document = useCloudGithubPrDocument(prWorkspace?.id);
  const cloudReady = document?.status === "ready" || document?.status === "busy";
  const supported = document?.capabilities.githubPullRequests === 1;
  const changesKnown = useWorkspaceHasChanges(prWorkspace, active && (computer ? computer.connected : !cloud || cloudReady));
  const hasChanges = changesKnown ?? false;
  const refusal = computer ? computer.refusals.create : cloud && !cloudReady ? "Start this workspace to publish its branch" : undefined;
  const { remoteUrl } = useRepositoryRemote(prWorkspace?.repoRoot, originUrl, active && !cloud && !computer);
  const canPush = cloud ? cloudReady && supported : nativeReady;
  const firstPush = useFirstPush(prWorkspace?.prNumber == null && !computer ? prWorkspace : null, active && canPush);
  const [confirmation, setConfirmation] = useState<{ id: string; branch: string; count: number } | null>(null);
  const pending = active && canPush && confirmation?.id === prWorkspace?.id &&
    confirmation?.branch === firstPush.data?.branch ? confirmation : null;
  // ⇧⌘P where this row shows no Create PR button says why.
  const unsupported = !!prWorkspace && cloud && !supported;
  useGitShortcutRequests(CREATE_PR_SHORTCUT, active && (unsupported || !!firstPush.data), () => {
    const description = unsupported
      ? (document?.githubUnavailableReason ? cloudUnavailableCopy[document.githubUnavailableReason] : undefined)
      : firstPush.data
        ? `Push the first commit to ${firstPush.data.branch} first.`
        : undefined;
    toast.error(`${GIT_SHORTCUTS["create-pr"]} isn't available`, description ? { description } : undefined);
  });

  if (prWorkspace && cloud && !supported) {
    // Only a reason the person can act on earns a line; otherwise the row
    // just omits Create PR.
    const message = document?.githubUnavailableReason ? cloudUnavailableCopy[document.githubUnavailableReason] : null;
    return (
      <PanelHeader size="window" className="gap-2">
        {leading}
        <TargetBranchButton workspace={prWorkspace} disabled={!cloudReady} />
        <div className="flex-1" />
        {message && (
          <span className="text-fg3 min-w-0 truncate text-xs" title={message}>
            {message}
          </span>
        )}
      </PanelHeader>
    );
  }

  if (prWorkspace && prWorkspace.prNumber != null) {
    // key: reset island state on workspace switch (same as the old render site).
    const island = (
      <PrStatusIsland
        key={prWorkspace.id}
        workspace={prWorkspace}
        active={active}
        localDesktop={nativeReady && !computer}
        computer={computer}
      />
    );
    return leading ? <>{<PanelHeader size="window" className="gap-2">{leading}</PanelHeader>}{island}</> : island;
  }
  return (
    <PanelHeader size="window" className="gap-2">
      {prWorkspace ? (
        <>
          {leading}
          {/* Left: pick the base branch (remote-only). Right: Create PR. */}
          <TargetBranchButton workspace={prWorkspace} disabled={cloud ? !cloudReady : computer ? !computer.renames : !nativeReady} emptyBranch={firstPush.data?.branch}
            noRemote={!cloud && !computer && !remoteUrl}
            onChanged={computer && (() => triggerGitRefresh(prWorkspace.id))} />
          <div className="flex-1" />
          {/* Project capability refresh discovers added/removed remotes. A
              missing remote must not advertise a GitHub-only action. */}
          {firstPush.data ? (
            <>
              <Tooltip label={firstPush.disabledReason}>
                <span className="inline-flex">
                  <Button
                    loading={firstPush.publishing}
                    disabled={!active || !canPush || Boolean(firstPush.disabledReason)}
                    onClick={() => {
                      const branch = firstPush.data?.branch, count = firstPush.fileCount;
                      if (!branch || count === null) return;
                      if (count > 0) setConfirmation({ id: prWorkspace.id, branch, count });
                      else void firstPush.push();
                    }}
                  >
                    <Upload />
                    {firstPush.fileCount
                      ? `Commit ${firstPush.fileCount} ${firstPush.fileCount === 1 ? "file" : "files"} and push to ${firstPush.data.branch}`
                      : `Push first commit to ${firstPush.data.branch}`}
                  </Button>
                </span>
              </Tooltip>
              <Dialog open={Boolean(pending)} onOpenChange={(open) => { if (!open) setConfirmation(null); }}>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>Commit and push to {pending?.branch}?</DialogTitle>
                    <DialogDescription>
                      This commits {pending?.count} {pending?.count === 1 ? "pending file" : "pending files"} and publishes the commit to the repository’s default branch.
                    </DialogDescription>
                  </DialogHeader>
                  <DialogFooter>
                    <Button onClick={() => setConfirmation(null)}>Cancel</Button>
                    <Button disabled={Boolean(firstPush.disabledReason) || pending?.count !== firstPush.fileCount} onClick={() => {
                      if (!pending) return;
                      setConfirmation(null);
                      void firstPush.push(pending.count);
                    }}>Commit and push</Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            </>
          ) : computer && !computer.settled ? (
            !computer.connected && <UnavailableCreatePrButton reason={computer.refusals.create!} />
          ) : (computer || (cloud ? supported : nativeReady)) && isGithubDotComRemote(cloud || computer ? originUrl : remoteUrl) && (
            <CreatePrButton
              workspace={prWorkspace}
              originUrl={cloud || computer ? originUrl : remoteUrl}
              computerHead={computer?.head}
              active={active}
              disabled={!hasChanges || !!refusal}
              takesShortcut={changesKnown !== undefined || !!refusal}
              disabledReason={refusal ?? NOTHING_TO_PR}
            />
          )}
        </>
      ) : (
        <span className="text-fg2 min-w-0 flex-1 truncate text-xs">
          No workspace selected.
        </span>
      )}
    </PanelHeader>
  );
}
