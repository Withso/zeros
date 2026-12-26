import { useCallback } from "react";
import { ScanSearch } from "lucide-react";
import type { Workspace } from "../../platform/git";
import { REMOTE_UNSUPPORTED_MESSAGE } from "../../platform/bridge/remote-unavailable";
import { isRemoteDestinationValue } from "../../state/remote-destination";
import { useActiveChatId, useWorkspaceStore } from "../../state/store";
import { chatFolderFor, repositoryFolderOf } from "../../state/workspace-repositories";
import { folderIsWithinRoot } from "../../state/workspace-resolution";
import { Button } from "../../shared/ui";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { toast } from "../../shared/ui/primitives/elements";
import { buildReviewRequest, useRepositoryPrompts } from "./repository-prompts";
import { AGENT_WORKING_REASON, useWorkspaceAgentWorking } from "./use-agent-working";
import { useSendToActiveChat } from "./use-send-to-active-chat";
import {
  claimWorkspaceGitAction,
  releaseWorkspaceGitAction,
  useWorkspaceGitActionClaim,
} from "./workspace-git-action-claims";

const NO_CHAT_REASON = "Open an agent chat in this workspace first";

/** Review changes from the Changes toolbar or the palette: one request in the
 *  active chat, with the same single-flight claim as the PR actions. */
export function useRequestReview(workspace: Workspace | null, enabled = true): {
  request: () => boolean;
  disabledReason: string | null;
} {
  const send = useSendToActiveChat(workspace?.path ?? "");
  const instructions = useRepositoryPrompts(workspace, enabled).code_review;
  const working = useWorkspaceAgentWorking(workspace);
  const claimed = useWorkspaceGitActionClaim(workspace?.id ?? "");
  const chatId = useActiveChatId();
  const chat = useWorkspaceStore((state) => state.chats.find((candidate) => candidate.id === chatId));
  const ready = !!workspace && !!chat && !chat.archived && chat.kind !== "terminal" && !!chat.agentId &&
    folderIsWithinRoot(chat.folder, chatFolderFor(workspace.path));
  const elsewhere = isRemoteDestinationValue(workspace?.path);
  const disabledReason = elsewhere ? REMOTE_UNSUPPORTED_MESSAGE : working ? AGENT_WORKING_REASON : !ready ? NO_CHAT_REASON : claimed ? "Another action is running" : null;

  const request = useCallback(() => {
    if (elsewhere) return false;
    if (!workspace || !chat?.agentId) {
      toast.error("Couldn't start a review", { description: NO_CHAT_REASON });
      return false;
    }
    if (working) {
      toast.error("Agent is working", { description: AGENT_WORKING_REASON });
      return false;
    }
    const owner = claimWorkspaceGitAction(workspace.id, { kind: "review", behavior: "prompt" });
    if (!owner) return false;
    const sent = send({
      // An agent's own review command looks at the folder it runs in, which is no checkout where there are several.
      ...buildReviewRequest({ agentId: repositoryFolderOf(workspace.path) ? null : chat.agentId, baseBranch: workspace.baseBranch, instructions }),
      onSettled: () => releaseWorkspaceGitAction(owner),
    });
    if (!sent) releaseWorkspaceGitAction(owner);
    return sent;
  }, [elsewhere, workspace, chat?.agentId, working, send, instructions]);

  return { request, disabledReason };
}

export function RequestReviewButton({ workspace, active }: { workspace: Workspace; active: boolean }) {
  const { request, disabledReason } = useRequestReview(workspace, active);
  return (
    <Tooltip label={disabledReason ?? "Ask the agent to review these changes"}>
      {/* The span keeps the tooltip live over a disabled button. */}
      <span className="inline-flex shrink-0">
        <Button variant="ghost" className="text-fg2" disabled={!!disabledReason} onClick={() => void request()}>
          <ScanSearch />
          Review
        </Button>
      </span>
    </Tooltip>
  );
}
