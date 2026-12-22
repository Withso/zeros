import { showPendingChange } from "./pending-remote-change";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { ChevronDown, GitCommitVertical, Upload } from "lucide-react";
import { parseRemoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { useInternalFeatureActive } from "../../features/settings/internal-features";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { REMOTE_UNSUPPORTED_MESSAGE } from "../../platform/bridge/remote-unavailable";
import { gitFetch, gitPull, gitPush, type Workspace } from "../../platform/git";
import { Button, Tooltip } from "../../shared/ui/primitives";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../shared/ui/primitives/dropdown-menu";
import { toast } from "../../shared/ui/primitives/elements";
import { useWorkspaceStore } from "../../state/store";
import { selectActiveChatForFolder, selectMostRecentChatForFolder } from "../../state/workspace-store";
import { triggerGitRefresh, useGitRefreshKey } from "../use-git-refresh-key";
import { WorkspaceBranchLabel, renameCheckedOutBranch, useCheckedOutBranch } from "../conversation/workspace-branch-label";
import { AGENT_WORKING_REASON } from "./use-agent-working";
import { buildActionPrompt } from "./pr-action-prompts";
import { claimWorkspaceGitAction, releaseWorkspaceGitAction, useWorkspaceGitActionClaim } from "./workspace-git-action-claims";

type Action = "commit" | "push" | "pull" | "fetch";

export function RemoteGitActions({ workspace, active, hover, onMenuOpenChange }: {
  workspace: Workspace; active: boolean; hover?: boolean; onMenuOpenChange?: (open: boolean) => void;
}) {
  const enabled = useInternalFeatureActive("remoteWorkspaces");
  const bridge = useSyncExternalStore(onRemoteRouterChange, activeRemoteHostBridge, () => null);
  const { id, path } = workspace;
  const scope = useSyncExternalStore(onRemoteRouterChange, () => bridge?.accessKey(id), () => undefined);
  const live = enabled && active && id === path && workspace.placement === "remote" && bridge?.connected(id);
  const chat = useWorkspaceStore(s => selectActiveChatForFolder(s, id) ?? selectMostRecentChatForFolder(s, id));
  const queues = bridge?.queues;
  const working = useSyncExternalStore(
    useCallback(listener => live && chat && queues ? queues.subscribe(chat, listener) : () => {}, [live, chat, queues]),
    () => !!chat && !!queues?.view(chat)?.turnId, () => false,
  );
  const claimed = useWorkspaceGitActionClaim(id);
  const refresh = useGitRefreshKey(path, id, !!live);
  const checked = useCheckedOutBranch(path, id, !!live && !hover);
  const [ready, setReady] = useState<{ scope: typeof scope; commit: boolean; changes: boolean; publish: boolean; pull: boolean; rename: boolean }>();
  useEffect(() => {
    if (!live || !bridge) return;
    let current = true;
    const host = bridge.panelHost(id);
    void Promise.all([host.access(), host.supports("git.push", 2), host.supports("git.fetch", 2),
      host.supports("git.merge", 2), host.supports("git.renameBranch", 1), host.read<{ changed: boolean }>("git.hasChanges")])
      .then(([{ github, may }, push, fetch, merge, rename, changes]) => {
        const commit = may.capabilities.includes("commit-local");
        if (current) setReady({ scope, commit: commit && may.agents, changes: changes.changed,
          publish: push && fetch && !!github && may.capabilities.includes("push-publish"), pull: merge && commit, rename: rename && commit });
      }).catch(() => { if (current) setReady(undefined); });
    return () => { current = false; };
  }, [live, bridge, id, scope, refresh, working]);
  if (!enabled) return null;
  const access = live && ready?.scope === scope ? ready : null;
  const branch = checked?.data;
  const busy = claimed ? "Another Git action is running." : undefined;
  const commitReason = busy ?? (!access ? REMOTE_UNSUPPORTED_MESSAGE :
    !access.commit ? "This device needs permission to commit and run an agent." :
    !access.changes ? "No changes to commit." : !chat ? REMOTE_UNSUPPORTED_MESSAGE : working ? AGENT_WORKING_REASON : undefined);
  const publishReason = busy ?? (!access ? REMOTE_UNSUPPORTED_MESSAGE :
    !access.publish ? "This computer needs a GitHub repository and permission to publish." : undefined);
  const send = async (kind: Action) => {
    if (!access || !bridge || bridge.accessKey(id) !== scope || !bridge.connected(id)) return;
    if (kind === "commit" ? commitReason : publishReason || (kind === "pull" && !access.pull)) return;
    const claim = claimWorkspaceGitAction(id, { kind, behavior: kind === "commit" ? "prompt" : kind === "pull" ? "pull" : "push" });
    if (!claim) return;
    try {
      if (kind === "commit") {
        const parsed = chat && parseRemoteScopedId(chat);
        if (!chat || !parsed || remoteWorkspaceKey(parsed) !== id || working || !access.commit || !access.changes) return;
        await bridge.queues.act(chat, { do: "save", operationId: crypto.randomUUID(),
          text: buildActionPrompt("commit-and-push", { baseBranch: workspace.baseBranch, commitOnly: true })!,
          ...bridge.queues.view(chat)?.choice });
      } else if (kind === "push") await gitPush({ workspaceId: id });
      else if (kind === "pull") await gitPull({ workspaceId: id });
      else await gitFetch({ workspaceId: id });
      triggerGitRefresh(id);
    } catch (error) {
      if (kind === "push" && showPendingChange(error, id, "Push")) return;
      toast.error(error instanceof Error ? error.message : REMOTE_UNSUPPORTED_MESSAGE);
    } finally { releaseWorkspaceGitAction(claim); }
  };
  return <>
    {!hover && <WorkspaceBranchLabel branch={workspace.branch} checkedOutBranch={branch}
      onRename={branch && access?.rename ? name => renameCheckedOutBranch(path, id, branch, name) : undefined} />}
    {!hover && <div className="flex-1" />}
    <Tooltip label={commitReason}>
      <Button aria-disabled={!!commitReason} onClick={() => void send("commit")}><GitCommitVertical />Commit</Button>
    </Tooltip>
    <Tooltip label={publishReason}>
      <Button aria-disabled={!!publishReason} onClick={() => void send("push")}><Upload />Push</Button>
    </Tooltip>
    <DropdownMenu onOpenChange={onMenuOpenChange}>
      <DropdownMenuTrigger asChild><Button aria-label="More Git actions"><ChevronDown /></Button></DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem disabledReason={publishReason ?? (!access?.pull ? REMOTE_UNSUPPORTED_MESSAGE : undefined)} onSelect={() => void send("pull")}>Pull</DropdownMenuItem>
        <DropdownMenuItem disabledReason={publishReason} onSelect={() => void send("fetch")}>Fetch</DropdownMenuItem>
        {["Change target branch", "Continue on new branch", "Create pull request"].map(label =>
          <DropdownMenuItem key={label} disabledReason={REMOTE_UNSUPPORTED_MESSAGE}>{label}</DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>
  </>;
}
