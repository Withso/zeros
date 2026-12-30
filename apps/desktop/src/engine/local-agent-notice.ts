import { basename } from "node:path";
import { LOCAL_AGENT_NOTICE, localAgentNoticeDelay, type AgentNotificationKind, type LocalAgentNotice } from "../../shared/notify-user";
import { UNTITLED_WORKSPACE_TITLE } from "../../shared/workspace-title";
import { getChat, getChatLocation } from "./db/chats";
import { getLocalLink, LOCAL_FOLLOW_HELD, localFollowersOf, localWorkspaceOrigins } from "./db/local-orchestration";
import { isKnownRepoRoot } from "./db/projects";
import { branchDisplayName } from "./git/branch-naming";
import { getWorkspaceById, getWorkspaceByPath } from "./git/state";

interface Turn {
  chatId: string | null;
  turnId: string;
  noticeSubject?: string | null;
  cancelledByUser?: boolean;
}

export function localAgentNotice(
  turn: Turn | undefined,
  kind: AgentNotificationKind,
  publish: (notice: LocalAgentNotice) => void,
  stillOpen?: () => boolean,
): void {
  if (!turn?.chatId || turn.noticeSubject === undefined || turn.cancelledByUser) return;
  const { chatId, turnId, noticeSubject: subject } = turn;
  try {
    const reporting = !!getLocalLink(chatId)?.createdRequestId && localFollowersOf(chatId).some(follow =>
      follow.events.includes("done") && (!follow.turnId || follow.turnId === turnId || follow.turnId === LOCAL_FOLLOW_HELD));
    const delay = localAgentNoticeDelay(kind, reporting);
    if (delay === null) return;
    const send = () => {
      try {
        if (turn.cancelledByUser || (stillOpen && !stillOpen())) return;
        const chat = getChat(chatId);
        if (!chat?.folder || chat.archived || chat.folder.startsWith("cloud://")) return;
        const id = getChatLocation(chatId)?.workspaceId;
        const workspace = id ? getWorkspaceById(id) : getWorkspaceByPath(chat.folder);
        if (workspace && workspace.placement !== "local") return;
        const name = workspace
          ? workspace.title?.trim() || (localWorkspaceOrigins().get(workspace.id)?.parentWorkspaceId
            ? branchDisplayName(workspace.branch) : UNTITLED_WORKSPACE_TITLE)
          : isKnownRepoRoot(chat.folder) ? basename(chat.folder) : "";
        publish({ type: LOCAL_AGENT_NOTICE, subject, chatId, turnId, kind,
          chatTitle: chat.title.slice(0, 4096), workspaceName: name.slice(0, 120) });
      } catch { /* A retired chat or database must not interrupt the provider. */ }
    };
    if (delay) setTimeout(send, delay).unref();
    else send();
  } catch { /* The database can already be closed during shutdown. */ }
}
