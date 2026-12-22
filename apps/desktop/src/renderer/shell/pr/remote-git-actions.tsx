import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { ArrowDown, ArrowUp, GitCommitVertical, GitMergeConflict } from "lucide-react";
import { parseRemoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { useInternalFeatureActive } from "../../features/settings/internal-features";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import type { PanelActions } from "../../platform/bridge/remote-panel-actions";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { GithubDeclined, panelFailure, REMOTE_UNSUPPORTED_MESSAGE } from "../../platform/bridge/remote-unavailable";
import { gitPull, gitPush, type Workspace } from "../../platform/git";
import { Button, Tooltip } from "../../shared/ui/primitives";
import { toast } from "../../shared/ui/primitives/elements";
import { useWorkspaceStore } from "../../state/store";
import { useIsNewRemoteChat } from "../../state/remote-new-chats";
import { selectActiveChatForFolder, selectMostRecentChatForFolder } from "../../state/workspace-store";
import { triggerGitRefresh, useGitRefreshKey } from "../use-git-refresh-key";
import { WorkspaceBranchLabel, renameCheckedOutBranch, useCheckedOutBranch } from "../conversation/workspace-branch-label";
import { UnavailableCreatePrButton } from "./create-pr-button";
import { AGENT_WORKING_REASON } from "./use-agent-working";
import { showPendingChange } from "./pending-remote-change";
import { buildActionPrompt } from "./pr-action-prompts";
import { claimWorkspaceGitAction, releaseWorkspaceGitAction, useWorkspaceGitActionClaim } from "./workspace-git-action-claims";

const ACTIONS = {
  resolve: { label: "Resolve", Icon: GitMergeConflict },
  commit: { label: "Commit", Icon: GitCommitVertical },
  pull: { label: "Pull", Icon: ArrowDown },
  push: { label: "Push", Icon: ArrowUp },
} as const;
type Action = keyof typeof ACTIONS;

interface Checkout {
  action: Action | null;
  commit: boolean;
  publish: boolean;
  pull: boolean;
  merge: boolean;
  rename: boolean;
}

/** What the workspace needs next, and what this device may do about it. */
async function readCheckout(host: PanelActions): Promise<Checkout> {
  const [{ github, may }, push, fetch, merge, rename, { changed }, status, { commits }, counts] = await Promise.all([
    host.access(), host.supports("git.push", 2), host.supports("git.fetch", 2), host.supports("git.merge", 2),
    host.supports("git.renameBranch", 1), host.read<{ changed: boolean }>("git.hasChanges"),
    host.read<{ operation?: unknown; files: { index: string; worktree: string }[] }>("git.status", { includeOperation: true }),
    host.read<{ commits: { sha: string }[] }>("git.log", { limit: 1 }),
    host.read<{ all: number }>("git.changeCounts"),
  ]);
  const { publication } = host, known = !!github && publication.project === github;
  // Until this computer has asked GitHub, a branch with work of its own counts as unpublished.
  const unpublished = known && publication.sha ? commits[0]?.sha !== publication.sha : counts.all > 0;
  const stopped = !!status.operation || status.files.some(({ index, worktree }) => index === "U" || worktree === "U" || (index === worktree && "AD".includes(index)));
  const commit = may.capabilities.includes("commit-local");
  return {
    action: stopped ? "resolve" : changed ? "commit" : known && publication.newer ? "pull" : unpublished ? "push" : null,
    commit: commit && may.agents, publish: push && fetch && !!github && may.capabilities.includes("push-publish"),
    pull: commit, merge, rename: rename && commit,
  };
}

/** The workspace's one Git action, where a Local workspace has Create PR. */
export function RemoteGitActions({ workspace, active, hover }: { workspace: Workspace; active: boolean; hover?: boolean }) {
  const enabled = useInternalFeatureActive("remoteWorkspaces");
  const bridge = useSyncExternalStore(onRemoteRouterChange, activeRemoteHostBridge, () => null);
  const { id, path } = workspace;
  const scope = useSyncExternalStore(onRemoteRouterChange, () => bridge?.accessKey(id), () => undefined);
  const connected = useSyncExternalStore(onRemoteRouterChange, () => !!bridge?.connected(id), () => false);
  const live = enabled && active && id === path && workspace.placement === "remote" && connected;
  const chat = useWorkspaceStore(s => selectActiveChatForFolder(s, id) ?? selectMostRecentChatForFolder(s, id));
  const isNew = useIsNewRemoteChat(chat ?? "");
  const queues = isNew ? undefined : bridge?.queues;
  const working = useSyncExternalStore(
    useCallback(listener => live && chat && queues ? queues.subscribe(chat, listener) : () => {}, [live, chat, queues]),
    () => !!chat && !!queues?.view(chat)?.turnId, () => false,
  );
  const claimed = useWorkspaceGitActionClaim(id);
  const refresh = useGitRefreshKey(path, id, !!live);
  const checked = useCheckedOutBranch(path, id, !!live && !hover);
  const [checkout, setCheckout] = useState<Checkout & { scope: typeof scope }>();
  useEffect(() => {
    if (!live || !bridge) return;
    let current = true;
    // A read that fails changes nothing: the last known action stays, and other access makes it wait for the next answer.
    void Promise.resolve().then(() => readCheckout(bridge.panelHost(id))).then(next => { if (current) setCheckout({ ...next, scope }); }, () => {});
    return () => { current = false; };
  }, [live, bridge, id, scope, refresh, working]);
  if (!enabled) return null;
  const access = live && checkout?.scope === scope ? checkout : null;
  const branch = checked?.data;
  // The last known action stays in place while the computer is away.
  const action = checkout?.action ?? null;
  const offline = connected ? undefined : "Connect to the other computer first.";
  const refusal = () => {
    if (offline) return offline;
    if (claimed) return "Another Git action is running.";
    if (working) return AGENT_WORKING_REASON;
    if (!access) return undefined;
    if (action === "resolve" || action === "commit")
      return !access.commit ? "This device needs permission to commit and run an agent." : !chat ? REMOTE_UNSUPPORTED_MESSAGE : undefined;
    if (!access.publish) return "This computer needs a GitHub repository and permission to publish.";
    if (action === "pull") return !access.pull ? panelFailure("capability-not-granted").message : !access.merge ? REMOTE_UNSUPPORTED_MESSAGE : undefined;
  };
  const reason = refusal(), unavailable = !access || !!reason;
  const send = async () => {
    if (unavailable || !action || !bridge || bridge.accessKey(id) !== scope || !bridge.connected(id)) return;
    const prompt = action === "commit" ? "commit-and-push" : action === "resolve" ? "resolve" : null;
    const claim = claimWorkspaceGitAction(id, { kind: action, behavior: prompt ? "prompt" : action === "pull" ? "pull" : "push" });
    if (!claim) return;
    try {
      if (prompt) {
        const parsed = chat && parseRemoteScopedId(chat);
        if (!chat || !parsed || remoteWorkspaceKey(parsed) !== id) return;
        await bridge.queues.act(chat, { do: "save", operationId: crypto.randomUUID(),
          text: buildActionPrompt(prompt, { baseBranch: workspace.baseBranch, commitOnly: true })!,
          ...bridge.queues.view(chat)?.choice });
      } else if (action === "push") await gitPush({ workspaceId: id });
      else await gitPull({ workspaceId: id });
    } catch (error) {
      if (error instanceof GithubDeclined || showPendingChange(error, id, action === "pull" ? "Pull" : "Push")) return;
      toast.error(error instanceof Error ? error.message : REMOTE_UNSUPPORTED_MESSAGE);
    } finally {
      releaseWorkspaceGitAction(claim);
      triggerGitRefresh(id);
    }
  };
  const control = action && ACTIONS[action];
  return <>
    {!hover && <WorkspaceBranchLabel branch={workspace.branch} checkedOutBranch={branch}
      onRename={branch && access?.rename ? name => renameCheckedOutBranch(path, id, branch, name) : undefined} />}
    {!hover && <div className="flex-1" />}
    {control ? (
      <Tooltip label={reason}>
        <Button loading={claimed?.kind === action} aria-disabled={unavailable || undefined} onClick={() => void send()}><control.Icon />{control.label}</Button>
      </Tooltip>
    ) : <UnavailableCreatePrButton reason={offline ?? REMOTE_UNSUPPORTED_MESSAGE} />}
  </>;
}
