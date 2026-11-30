import { isAttentionUpdate } from "@zeros/protocol/agent-events";
import { NOTIFY_USER_ATTENTION_EVENT, NOTIFY_USER_OPEN_EVENT, notifyUserViewKey,
  type AgentNotificationKind, type NotifyUserChat } from "../../../shared/notify-user";
import { finishedChats, noteChatsFinished, subscribeChatsInView } from "../features/agent/chat-unread";
import { useSessionsStore } from "../features/agent/sessions-store";
import { toast } from "../shared/ui/primitives/elements";
import { cloudWorkspaceDocumentById, refreshCloudWorkspaceCatalog } from "../state/cloud-workspace-catalog";
import { useWorkspaceStore } from "../state/workspace-store";
import { cloudScopedId, parseCloudScopedId } from "./bridge/cloud-workspace-key";
import { openLocalLink, resolveLocalLinkScheme, type NavigationLink } from "./local-links";
import { isElectron, nativeInvoke, nativeListen } from "./runtime";

/** The renderer marks the chat unread; main decides whether the attached worker update merits an OS notification. */
export function noteAttention(scopedChatId: string, update: unknown): boolean {
  if (!isAttentionUpdate(update)) return false;
  const chat = parseCloudScopedId(scopedChatId);
  if (!chat) return true;
  noteChatsFinished([scopedChatId]);
  if (isElectron()) {
    const chatTitle = useWorkspaceStore.getState().chats.find(thread => thread.id === scopedChatId)?.title ?? "";
    void nativeInvoke("notify_user_attention", { notificationId: update.notificationId, organizationId: chat.organizationId, workspaceId: chat.workspaceId, chatId: chat.id,
      chatTitle, title: update.title }).catch(() => {});
  }
  return true;
}

async function documentFor(workspaceId: string) {
  const loaded = cloudWorkspaceDocumentById(workspaceId);
  if (loaded) return loaded;
  await refreshCloudWorkspaceCatalog().catch(() => {});
  return cloudWorkspaceDocumentById(workspaceId);
}

/** A clicked notification opens its chat through the app's own link route,
 * with that route's access checks and organization switch. */
export async function openNotifiedChat(target: NotifyUserChat, open: (link: NavigationLink) => void = openLocalLink): Promise<void> {
  const scheme = await resolveLocalLinkScheme();
  if (!target.workspaceId) {
    open({ scheme, kind: "chat", id: target.chatId, source: "notification" });
    return;
  }
  const organizationId = target.organizationId ?? (await documentFor(target.workspaceId))?.organizationId;
  if (!organizationId) { toast.error("You don't have access to that chat."); return; }
  open({ scheme, kind: "cloud-workspace", organizationId, workspaceId: target.workspaceId, chatId: target.chatId });
}

function notificationTarget(chatId: string): NotifyUserChat {
  const cloud = parseCloudScopedId(chatId);
  return cloud ? { organizationId: cloud.organizationId, workspaceId: cloud.workspaceId, chatId: cloud.id } : { chatId };
}

function notifyAgent(chatId: string, kind: AgentNotificationKind): void {
  const chatTitle = useWorkspaceStore.getState().chats.find(chat => chat.id === chatId)?.title ?? "";
  void nativeInvoke("notify_user_agent", { ...notificationTarget(chatId), chatTitle: chatTitle.slice(0, 175), kind }).catch(() => {});
}

function subscribeAgentNotifications(): () => void {
  return useSessionsStore.subscribe((next, previous) => {
    if (next.sessions !== previous.sessions) {
      for (const [id, slot] of Object.entries(next.sessions)) {
        const before = previous.sessions[id];
        if (!before || before === slot) continue;
        const permission = slot.pendingPermission;
        const priorPermission = before.pendingPermission;
        if (permission && permission.permissionId !== priorPermission?.permissionId &&
            (permission.request.nativeRequestId === undefined ||
              permission.request.nativeRequestId !== priorPermission?.request.nativeRequestId) &&
            !before.pendingPermissions.some(entry => entry.permissionId === permission.permissionId)) {
          notifyAgent(id, "approval");
        }
        if (slot.pendingQuestions !== before.pendingQuestions &&
            slot.pendingQuestions.some(question => question.request.blocking &&
              !before.pendingQuestions.some(prior => prior.request.blocking &&
                (prior.questionId === question.questionId ||
                  (question.request.nativeRequestId !== undefined &&
                    prior.request.nativeRequestId === question.request.nativeRequestId))))) {
          notifyAgent(id, "answer");
        }
      }
    }
    if (next.sessions !== previous.sessions || next.pendingLocalTurns !== previous.pendingLocalTurns) {
      for (const id of finishedChats(previous, next)) {
        const slot = next.sessions[id];
        if (!slot.pendingPermission && !slot.pendingQuestions.some(question => question.request.blocking)) {
          notifyAgent(id, slot.status === "failed" ? "failed" : "finished");
        }
      }
    }
  });
}

export function startNotifyUser(): () => void {
  if (!isElectron()) return () => {};
  let stopped = false, lastView = "", clickRevision = 0;
  const stops: Array<() => void> = [];
  const markUnread = async ({ workspaceId, chatId }: NotifyUserChat) => {
    if (!workspaceId) return;
    const doc = await documentFor(workspaceId);
    if (doc && !stopped) noteChatsFinished([cloudScopedId({ organizationId: doc.organizationId, workspaceId }, chatId)]);
  };
  const takeOpen = () => {
    void nativeInvoke<NotifyUserChat | null>("notify_user_take_open").then(target => {
      if (!target || stopped) return;
      const revision = ++clickRevision;
      void openNotifiedChat(target, link => { if (!stopped && revision === clickRevision) openLocalLink(link); });
    }, () => {});
  };
  stops.push(subscribeChatsInView(chats => {
    const keys = [...chats].slice(0, 64).map(id => notifyUserViewKey(notificationTarget(id)));
    const view = JSON.stringify(keys);
    if (view === lastView) return;
    lastView = view;
    void nativeInvoke("notify_user_view", { chats: keys }).catch(() => {});
  }));
  stops.push(subscribeAgentNotifications());
  void Promise.all([
    nativeListen<NotifyUserChat>(NOTIFY_USER_ATTENTION_EVENT, target => { void markUnread(target); }),
    nativeListen(NOTIFY_USER_OPEN_EVENT, takeOpen),
  ]).then(offs => {
    if (stopped) { for (const off of offs) off(); return; }
    stops.push(...offs);
    // Consume any notification click saved while no window existed, after subscribing to live clicks.
    takeOpen();
  }, () => {});
  return () => { stopped = true; for (const stop of stops.splice(0)) stop(); };
}
