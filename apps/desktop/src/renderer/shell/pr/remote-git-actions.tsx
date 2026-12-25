import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { ArrowDown, ArrowUp, GitCommitVertical, GitMergeConflict, GitPullRequestCreate } from "lucide-react";
import { parseRemoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { useInternalFeatureActive } from "../../features/settings/internal-features";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import type { PanelActions } from "../../platform/bridge/remote-panel-actions";
import { branchTarget } from "../../platform/bridge/remote-panel-requests";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { GithubDeclined, panelFailure, REMOTE_UNSUPPORTED_MESSAGE, RemoteRefusedError } from "../../platform/bridge/remote-unavailable";
import { gitPull, gitPush, type Workspace } from "../../platform/git";
import { Button, Tooltip } from "../../shared/ui/primitives";
import { toast } from "../../shared/ui/primitives/elements";
import { useWorkspaceDispatch, useWorkspaceStore } from "../../state/store";
import { newRemoteChoice, useIsNewRemoteChat } from "../../state/remote-new-chats";
import { useOptionalAgentSessions } from "../../features/agent/sessions-hooks";
import { agentForNewChat, readyAgents, startChoice, startRemoteChat } from "../../features/remote-hosts/new-remote-chat";
import { noAgentReady, sentChoice, useRemoteAgents } from "../../features/remote-hosts/offered-agents";
import { refusalText } from "../../features/remote-hosts/remote-chat-words";
import { useManagesAgents } from "../../features/remote-hosts/use-machine-page";
import { selectActiveChatForFolder, selectMostRecentChatForFolder } from "../../state/workspace-store";
import { triggerGitRefresh, useGitRefreshKey } from "../use-git-refresh-key";
import { WorkspaceBranchLabel, renameCheckedOutBranch, useCheckedOutBranch } from "../conversation/workspace-branch-label";
import { UnavailableCreatePrButton } from "./create-pr-button";
import { PrPill } from "./pr-pill";
import { useRemotePullRequest } from "./remote-pull-request";
import { TargetBranchPicker } from "./target-branch-select";
import { AGENT_WORKING_REASON } from "./use-agent-working";
import { showPendingChange } from "./pending-remote-change";
import { buildActionPrompt } from "./pr-action-prompts";
import { claimWorkspaceGitAction, releaseWorkspaceGitAction, useWorkspaceGitActionClaim } from "./workspace-git-action-claims";

const ACTIONS = {
  resolve: { label: "Resolve", Icon: GitMergeConflict },
  commit: { label: "Commit", Icon: GitCommitVertical },
  pull: { label: "Pull", Icon: ArrowDown },
  push: { label: "Push", Icon: ArrowUp },
  create: { label: "Create PR", Icon: GitPullRequestCreate },
} as const;
const PROMPTS = { resolve: "resolve", commit: "commit-and-push" } as const;
type Action = keyof typeof ACTIONS;

interface Checkout {
  action: Exclude<Action, "create"> | null;
  /** The GitHub repository that computer names for it. */
  github: string | null;
  /** The branch's name there. */
  head: string;
  /** The branch has work that its target doesn't have. */
  work: boolean;
  /** What it merges into. Null on a computer that doesn't say. */
  base: string | null;
  commit: boolean;
  publish: boolean;
  pull: boolean;
  merge: boolean;
  rename: boolean;
}

/** What the workspace needs next, and what this device may do about it. */
async function readCheckout(host: PanelActions): Promise<Checkout> {
  const [{ github, may }, push, fetch, merge, rename, target, { changed }, status, { commits }, counts] = await Promise.all([
    host.access(), host.supports("git.push", 2), host.supports("git.fetch", 2), host.supports("git.merge", 2),
    host.supports("git.renameBranch", 1),
    branchTarget(host), host.read<{ changed: boolean }>("git.hasChanges"),
    host.read<{ operation?: unknown; files: { index: string; worktree: string }[] }>("git.status", { includeOperation: true }).catch(() => ({ operation: undefined, files: [] })),
    host.read<{ commits: { sha: string }[] }>("git.log", { limit: 1 }).catch(() => ({ commits: [] })),
    // Too many to count is more than none: Push asks GitHub first, and then has nothing to send.
    host.read<{ all: number }>("git.changeCounts").catch(() => ({ all: 1 })),
  ]);
  const { publication } = host, head = target?.published ?? `zeros/${host.target.workspaceId}`, known = !!github && publication.project === github && publication.branch === head;
  // Until this computer has asked GitHub, a branch with work of its own counts as unpublished.
  const unpublished = known && publication.sha ? commits[0]?.sha !== publication.sha : counts.all > 0;
  const stopped = !!status.operation || status.files.some(({ index, worktree }) => index === "U" || worktree === "U" || (index === worktree && "AD".includes(index)));
  const commit = may.capabilities.includes("commit-local");
  return {
    action: stopped ? "resolve" : changed ? "commit" : known && publication.newer ? "pull" : unpublished ? "push" : null,
    github: github ?? null, head, work: counts.all > 0, base: target?.base ?? null,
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
  const shown = enabled && active && id === path && workspace.placement === "remote", live = shown && connected;
  const chat = useWorkspaceStore(s => selectActiveChatForFolder(s, id) ?? selectMostRecentChatForFolder(s, id));
  const isNew = useIsNewRemoteChat(chat ?? "");
  const queues = isNew ? undefined : bridge?.queues;
  const working = useSyncExternalStore(
    useCallback(listener => live && chat && queues ? queues.subscribe(chat, listener) : () => {}, [live, chat, queues]),
    () => !!chat && !!queues?.view(chat)?.turnId, () => false,
  );
  // An unsent chat gets its agent as its message box would choose it.
  const thread = useWorkspaceStore(s => isNew ? s.chats.find(row => row.id === chat) : undefined);
  const hostId = (chat && parseRemoteScopedId(chat)?.hostId) ?? "", agents = useRemoteAgents(live && isNew ? hostId : null);
  const starter = isNew ? agentForNewChat(readyAgents(agents), thread?.agentId ?? null) : null, manages = useManagesAgents(live && isNew ? hostId : null, live);
  const dispatch = useWorkspaceDispatch(), sessions = useOptionalAgentSessions();
  const claimed = useWorkspaceGitActionClaim(id);
  const refresh = useGitRefreshKey(path, id, !!live);
  const checked = useCheckedOutBranch(path, id, !!live && !hover);
  const [checkout, setCheckout] = useState<Checkout & { scope: typeof scope }>();
  useEffect(() => {
    if (!live || !bridge) return;
    let current = true, tries = 0, timer: ReturnType<typeof setTimeout> | undefined;
    // A read that fails changes nothing: the last known action stays, and it is asked for again a few times.
    const read = () => void Promise.resolve().then(() => readCheckout(bridge.panelHost(id))).then(next => { if (current) setCheckout({ ...next, scope }); },
      () => { if (current && ++tries < 4) timer = setTimeout(read, 2_000); });
    read();
    return () => { current = false; clearTimeout(timer); };
  }, [live, bridge, id, scope, refresh, working]);
  const { pull, url, settled } = useRemotePullRequest(id, checkout?.github ?? null, checkout?.head ?? "", shown, working || !!claimed);
  if (!enabled) return null;
  const access = live && checkout?.scope === scope ? checkout : null;
  const branch = checked?.data;
  const open = pull?.state === "open" || pull?.state === "draft";
  // After a squash merge the branch still looks as if it had something new: another one is asked for in words. Before GitHub was asked, nobody knows.
  const done = !!pull || (!!checkout?.github && !settled && connected);
  // The last known action stays in place while the computer is away.
  const action: Action | null = checkout ? checkout.action ?? (done ? null : "create") : null;
  const offline = connected ? undefined : "Connect to the other computer first.";
  const refusal = () => {
    if (offline) return offline;
    if (claimed) return "Another Git action is running.";
    if (working) return AGENT_WORKING_REASON;
    if (!access) return undefined;
    if (action === "create" && !access.publish) return "This computer needs a GitHub repository and permission to publish.";
    if (action === "create" && !access.base) return "Update Zeros on that computer to create a pull request.";
    if (action === "create" && !access.work) return "Nothing to PR yet — this branch has no changes";
    if (action === "resolve" || action === "commit" || action === "create")
      return !access.commit ? "This device needs permission to commit and run an agent." : !chat ? REMOTE_UNSUPPORTED_MESSAGE
        : isNew && agents && !starter ? noAgentReady(agents.agents, bridge?.host(hostId)?.name ?? "that computer", manages) : undefined;
    if (!access.publish) return "This computer needs a GitHub repository and permission to publish.";
    if (action === "pull") return !access.pull ? panelFailure("capability-not-granted").message : !access.merge ? REMOTE_UNSUPPORTED_MESSAGE : undefined;
  };
  const reason = refusal(), unavailable = !access || !!reason || (isNew && !starter && (action === "commit" || action === "resolve" || action === "create"));
  const send = async () => {
    if (unavailable || !action || !bridge || bridge.accessKey(id) !== scope || !bridge.connected(id)) return;
    // The agent asks for the pull request with its own words, and this person presses for them in the chat.
    const text = action === "create" ? "Open a pull request." : action === "commit" || action === "resolve"
      ? buildActionPrompt(PROMPTS[action], { baseBranch: workspace.baseBranch, commitOnly: true })! : null;
    const claim = claimWorkspaceGitAction(id, { kind: action === "create" ? "create-pr" : action, behavior: text ? "prompt" : action === "pull" ? "pull" : "push" });
    if (!claim) return;
    try {
      if (text) {
        const parsed = chat && parseRemoteScopedId(chat);
        if (!chat || !parsed || remoteWorkspaceKey(parsed) !== id) return;
        const provider = useWorkspaceStore.getState().chats.find(row => row.id === chat)?.agentId;
        const its = starter ?? bridge.agentLists.view(parsed.hostId)?.agents.find(row => row.provider === provider) ?? null;
        const choice = isNew ? starter ? startChoice(starter, newRemoteChoice(chat)) : newRemoteChoice(chat) : bridge.queues.view(chat)?.choice;
        if (isNew && thread && starter) {
          await startRemoteChat(thread, starter, text, dispatch);
          void sessions?.hydrateChat(chat).catch(() => {});
        }
        await bridge.queues.act(chat, { do: "save", operationId: crypto.randomUUID(), text, ...(choice && sentChoice(its, choice)) });
      } else if (action === "push") await gitPush({ workspaceId: id });
      else await gitPull({ workspaceId: id });
    } catch (error) {
      if (error instanceof GithubDeclined || showPendingChange(error, id, action === "pull" ? "Pull" : "Push")) return;
      toast.error(error instanceof RemoteRefusedError ? refusalText(error.reason) : error instanceof Error ? error.message : REMOTE_UNSUPPORTED_MESSAGE);
    } finally {
      releaseWorkspaceGitAction(claim);
      triggerGitRefresh(id);
    }
  };
  const control = action && ACTIONS[action];
  const pill = pull && url && <PrPill number={pull.number} url={url} tone={pull.state === "draft" ? "open" : pull.state} />;
  return <>
    {!hover && <WorkspaceBranchLabel branch={workspace.branch} checkedOutBranch={branch}
      onRename={branch && access?.rename ? name => renameCheckedOutBranch(path, id, branch, name) : undefined} />}
    {!hover && !open && checkout?.base && <TargetBranchPicker workspace={{ ...workspace, baseBranch: checkout.base }}
      disabled={!access?.rename || working || !!claimed} onChanged={() => triggerGitRefresh(id)} />}
    {!hover && pill}
    {!hover && <div className="flex-1" />}
    {control ? (
      <Tooltip label={reason}>
        <Button loading={claimed?.kind === (action === "create" ? "create-pr" : action)} aria-disabled={unavailable || undefined} onClick={() => void send()}><control.Icon />{control.label}</Button>
      </Tooltip>
    ) : !checkout && offline && <UnavailableCreatePrButton reason={offline} />}
    {hover && pill}
  </>;
}
