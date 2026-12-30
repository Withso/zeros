import { useRemoteCheckout } from "./pr/remote-checkout";
import { isRemoteWorkspaceRow } from "../state/remote-destination";
import { useEffect, useMemo } from "react";
import { Cloud, FolderOpen, GitCommitVertical, GitPullRequest, Laptop, Server } from "lucide-react";
import { ArchiveIcon } from "../shared/ui/archive-icon";
import { localWorkShowsEverywhere } from "../features/team/organization-capabilities";
import { PrPill } from "./pr/pr-pill";
import { usePrIslandKind } from "./pr/pr-island-state-store";
import { workspacePrTone } from "./workspace-glyph";
import { REPOSITORY_ICON_CHIP_CLS, RepositoryIcon } from "../features/repositories/repository-icon";
import { useRepositoryRemote } from "../features/repositories/use-repository-remote";
import { formatCompactAge } from "../features/agent/format-age";
import { readParkedCloudPlan } from "../features/agent/cloud-plan-review";
import { useOptionalAgentSessions } from "../features/agent/sessions-hooks";
import {
  awaitingKindOfChat,
  firstAwaitingChat,
  useSessionsStore,
  useAnyChatWorking,
  useAnyChatWorkingActivity,
} from "../features/agent/sessions-store";
import { useRemoteActivity } from "../features/remote-hosts/remote-activity";
import { useRemotePreview } from "../features/remote-hosts/remote-preview";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { gitStatus, type ChangeLineCounts, type Workspace } from "../platform/git";
import type { Project } from "../state/projects-store";
import { useWorkspaceStore } from "../state/store";
import { isLocalMainWorkspace } from "../state/local-main-workspace";
import { useWorkbenchAvailability } from "../state/workbench-availability";
import { resolveCardActionKind } from "../shared/lib/workspace-card-action";
import { cn } from "../shared/ui/cn";
import { Button } from "../shared/ui/primitives/button";
import { Tooltip } from "../shared/ui/primitives/tooltip";
import { CreatePrButton } from "./pr/create-pr-button";
import { useWorkspaceHasChanges } from "./pr/use-workspace-has-changes";
import { useSendToChat } from "./pr/use-send-to-active-chat";
import { AGENT_WORKING_REASON } from "./pr/use-agent-working";
import { buildActionPrompt, promptActionBubble } from "./pr/pr-action-prompts";
import { sidebarPreviewChat, sidebarPreviewText, sidebarSessionPreview, sidebarWorkspaceDisplayId } from "./sidebar-workspace-preview";
import { useCloudWorkspaceStatus } from "./sidebar-cloud-mark";
import { machineAway } from "./sidebar-workspace-row-meta";
import { useCloudLiveTurn, useCloudWaitingChat } from "./sidebar-cloud-live";
import { workspaceUpdatedAt } from "./sidebar-view-model";
import { useCheckedOutBranch } from "./conversation/workspace-branch-label";
import { workspaceLabel } from "./workspace-tabs";
import { isGithubDotComRemote } from "./pr/github-url";
import { parsePrUrl } from "./pr/pr-url-match";
import { pullRequestTarget, workspaceRepositories } from "../state/workspace-repositories";

/** Mounted only while the hover surface is visible. The row supplies its
 * confirmed All Changes totals; history joins the existing exact-chat hydrate. */
export function SidebarWorkspaceHoverCard({
  workspace: row,
  project,
  repositoryName,
  chatIds,
  changeLines,
  activeAt,
  machine,
  onSelect,
  onArchive,
  onMenuOpenChange,
}: {
  workspace: Workspace;
  project: Project | null;
  /** A cloud row's repository, as its sidebar header names it. */
  repositoryName?: string;
  chatIds: readonly string[];
  changeLines: ChangeLineCounts;
  activeAt?: number;
  /** The other computer this workspace is on. */
  machine?: { name: string; connected: boolean; paused?: true };
  onSelect: () => void;
  onArchive: () => void;
  onMenuOpenChange: (open: boolean) => void;
}) {
  const paired = isRemoteWorkspaceRow(row), computer = useRemoteCheckout(paired ? row : null, true);
  const workspace = computer?.workspace ?? row;
  const cloud = isCloudWorkspace(workspace.path);
  // The row's running turn, including another Mac's. Without one, a cloud
  // card shows what its row shows: settled work on the row's clock.
  const activity = useAnyChatWorkingActivity(chatIds);
  const liveTurn = useCloudLiveTurn(workspace.path);
  const settledCloud = cloud && activity === null && liveTurn !== "working";
  const cloudWaitingId = useCloudWaitingChat(liveTurn === "waiting" ? chatIds : null);
  const waitingId = useSessionsStore(state => {
    if (paired) return null;
    const waiting = firstAwaitingChat(state, chatIds)?.id ?? cloudWaitingId;
    if (waiting || !cloud) return waiting;
    return chatIds.find(id => {
      const slot = state.sessions[id];
      return slot && readParkedCloudPlan(workspace.path, slot.messages);
    }) ?? null;
  });
  const chat = useWorkspaceStore(state => sidebarPreviewChat(workspace, chatIds, state.chats, { skipUntitled: settledCloud, waitingId }));
  const chatId = chat?.id;
  const sessions = useOptionalAgentSessions();
  const said = useSessionsStore(state => {
    if (!chatId) return "";
    const slot = state.sessions[chatId];
    return slot ? sidebarSessionPreview(slot, workspace.path, {
      kind: awaitingKindOfChat(state, chatId),
      settled: settledCloud,
      cloudWaiting: chatId === cloudWaitingId,
    }) : "";
  });
  // A computer's chats usually aren't loaded here.
  const remote = useRemotePreview(paired ? workspace.path : null), remoteTurn = useRemoteActivity(workspace.path);
  const preview = paired ? sidebarPreviewText(remote.messages, { settled: !remoteTurn }) : said;
  useEffect(() => {
    if (chatId && sessions) void sessions.hydrateChat(chatId).catch(() => {});
  }, [chatId, sessions]);
  const cloudStatus = useCloudWorkspaceStatus(cloud ? workspace.path : null);
  const cloudRunning = cloudStatus === "ready" || cloudStatus === "busy";
  const { availability } = useWorkbenchAvailability(workspace.path, cloud && cloudRunning);
  const branchTarget = cloud ? workspaceRepositories(workspace)[0]?.target ?? workspace.id : workspace.id;
  const liveBranchActive = paired ? !!machine?.connected : !cloud || (cloudRunning && availability.connection === "connected");
  const checkedOutBranch = useCheckedOutBranch(workspace.path, branchTarget, liveBranchActive);
  const branch = !liveBranchActive || checkedOutBranch?.data === undefined
    ? workspace.branch
    : checkedOutBranch.data ?? "Detached HEAD";
  const unified = localWorkShowsEverywhere();
  const folder = isLocalMainWorkspace(workspace);
  const { remoteUrl } = useRepositoryRemote(workspace.repoRoot, project?.originUrl ?? null, !paired && !cloud && !folder);
  const github = isGithubDotComRemote(computer ? computer.originUrl : remoteUrl);
  const finished = workspace.prState === "merged" || workspace.prState === "closed";
  const hasChanges = useWorkspaceHasChanges(
    cloud || folder || finished || workspace.present === false ? null : workspace,
    !computer || computer.connected,
    { probeWithPr: true },
  );
  const working = useAnyChatWorking(chatIds) || !!remoteTurn;
  const sendToChat = useSendToChat(workspace.path);
  const action = folder ? null : resolveCardActionKind(workspace, hasChanges, github);
  const away = machineAway(machine);
  const latest = paired ? remote.chat : chat;
  const chatTitle = latest?.title?.trim();
  const title = chatTitle && chatTitle !== "Untitled" ? chatTitle : workspaceLabel(workspace);
  const repoName = repositoryName ?? project?.name ?? workspace.repoSlug;
  const at = chat && chat.id === waitingId ? chat.updatedAt : settledCloud
    ? workspaceUpdatedAt(workspace, activeAt)
    : Math.max(workspace.createdAt, workspace.lastActiveAt ?? 0, activeAt ?? 0, latest?.updatedAt ?? 0);
  const age = formatCompactAge(at);
  const prUrl = workspace.prUrl && parsePrUrl(workspace.prUrl)?.number === workspace.prNumber
    ? workspace.prUrl : null;
  const prTone = workspacePrTone(workspace, usePrIslandKind(pullRequestTarget(workspace), workspace.prNumber));
  const prTitle = workspace.prNumber != null ? workspace.prTitle?.trim() || null : null;
  // A continued branch needs its publish destination in the prompt; read it
  // while the card is open so the click doesn't start the read.
  const statusRead = useMemo(
    () => (action === "commit-push" && !paired ? gitStatus(workspace.id).catch(() => null) : null),
    [action, paired, workspace.id],
  );
  // Previewing a question in an older chat must not redirect a workspace action.
  const actionChat = useWorkspaceStore(state => waitingId
    ? sidebarPreviewChat(workspace, chatIds, state.chats, { skipUntitled: settledCloud }) : chat);
  const target = (paired ? remote.chat?.key : actionChat?.id) ?? null;
  const commitRefusal = working ? AGENT_WORKING_REASON : computer?.refusals.commit;
  const commitAndPush = async () => {
    const bubble = promptActionBubble("commit-and-push")!;
    const status = await (statusRead ?? Promise.resolve(null));
    const sent = sendToChat(target, {
      text: buildActionPrompt("commit-and-push", {
        baseBranch: workspace.baseBranch,
        commitOnly: computer?.agentsPush === false,
        publish: status?.pushBranch && status.pushRemote ? { remote: status.pushRemote, branch: status.pushBranch } : null,
        fork: status?.forkSource ?? null,
      })!,
      displayText: bubble.label,
      autoAction: bubble.autoAction,
    });
    if (sent) onSelect();
  };

  return (
    <div className="flex min-w-0 flex-col gap-2" data-workspace-preview={workspace.id}>
      <div className="text-fg3 flex min-w-0 items-center gap-2 text-xs">
        {machine ? <span className="flex min-w-0 items-center gap-1" title={machine.name}>
          <Server className="size-3.5 shrink-0" aria-label="Another computer" />
          <span className="truncate">{machine.name}</span>
          {away && <><span aria-hidden>·</span><span className="shrink-0">{away}</span></>}
        </span> : <span className="flex shrink-0 items-center gap-1 font-mono" title={workspace.id}>
          {/* Local and cloud numbers count separately, so the number carries its placement. */}
          {unified && (cloud
            ? <Cloud className="size-3.5 shrink-0" aria-label="Cloud" />
            : <Laptop className="size-3.5 shrink-0" aria-label="This Mac" />)}
          {sidebarWorkspaceDisplayId(workspace)}
        </span>}
        {(changeLines.additions > 0 || changeLines.deletions > 0) && (
          <span className="flex shrink-0 gap-1 font-mono tabular-nums" aria-label={`${changeLines.additions} lines added, ${changeLines.deletions} lines removed`}>
            <span className="text-green-text">+{changeLines.additions}</span>
            <span className="text-red-text">−{changeLines.deletions}</span>
          </span>
        )}
        <span className={cn("ml-auto flex min-w-0 items-center gap-1.5", machine && "max-w-1/2 shrink-0")} title={repoName}>
          {cloud && !unified && <Cloud className="size-3.5 shrink-0" aria-label="Cloud workspace" />}
          {project && <RepositoryIcon project={project} name={repoName} className={REPOSITORY_ICON_CHIP_CLS} />}
          <span className="truncate">{repoName}</span>
        </span>
      </div>
      <div className="text-fg1 line-clamp-2 break-words text-sm font-medium" title={title}>{title}</div>
      {(preview || branch) && <div className="text-fg3 truncate text-xs" title={preview || branch}>
        {preview || branch}
      </div>}
      {prTitle && (
        <div className="text-fg2 flex min-w-0 items-center gap-1.5 text-xs" data-workspace-preview-pr-title="">
          <GitPullRequest className="text-fg3 size-3.5 shrink-0" aria-hidden />
          <span className="truncate" title={prTitle}>{prTitle}</span>
        </div>
      )}
      <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
        {computer?.connected && !computer.settled ? null : action === "archive" && (!paired || computer?.archives) ? (
          <Button onClick={onArchive} className="bg-violet-bg text-violet-on-bg hover:bg-violet-bg border-transparent">
            <ArchiveIcon />Archive
          </Button>
        ) : cloud || folder || !github || action === "archive" || action === "recover" ? (
          <Button onClick={onSelect}><FolderOpen />{action === "recover" ? "Recover workspace" : "Open workspace"}</Button>
        ) : workspace.prNumber == null ? (
          <CreatePrButton
            workspace={workspace}
            originUrl={computer ? computer.originUrl : remoteUrl}
            computerHead={computer?.head}
            chatId={target}
            onMenuOpenChange={onMenuOpenChange}
            disabled={working || hasChanges !== true || !!computer?.refusals.create}
            disabledReason={working ? AGENT_WORKING_REASON : computer?.refusals.create ?? "Nothing to PR yet — this branch has no confirmed changes"}
          />
        ) : action === "commit-push" ? (
          <Tooltip label={commitRefusal}>
            <span className="inline-flex">
              <Button variant="primary" disabled={!!commitRefusal} onClick={() => void commitAndPush()}>
                <GitCommitVertical />{computer?.agentsPush === false ? "Commit" : "Commit and push"}
              </Button>
            </span>
          </Tooltip>
        ) : (
          <Button onClick={onSelect}><FolderOpen />Open workspace</Button>
        )}
        {workspace.prNumber != null && prUrl && (
          <PrPill number={workspace.prNumber} url={prUrl} tone={prTone ?? "open"} onMenuOpenChange={onMenuOpenChange} />
        )}
        {age && <time className="text-fg3 ml-auto shrink-0 text-xs tabular-nums" dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString()}>
          {age === "now" ? age : `${age} ago`}
        </time>}
      </div>
    </div>
  );
}
