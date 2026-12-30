import { localAgentAlertDelay } from "../../../shared/local-agent-alerts";
import { isAttentionUpdate } from "@zeros/protocol/agent-events";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { NOTIFY_USER_ATTENTION_EVENT, NOTIFY_USER_OPEN_EVENT, NOTIFY_USER_TOAST_EVENT, notifyUserViewKey,
  type AgentNotificationKind, type NotifyUserChat, type NotifyUserTarget } from "../../../shared/notify-user";
import { chatInView, chatsInView, finishedChats, noteChatsFinished, subscribeChatsInView } from "../features/agent/chat-unread";
import { chatAgentActivity } from "../features/agent/agent-activity";
import { cloudTurnEnding } from "../features/agent/cloud-turn-presentation";
import { useSessionsStore } from "../features/agent/sessions-store";
import type { AgentSessionState } from "../features/agent/use-agent-session";
import { toast } from "../shared/ui/primitives/elements";
import type { ToastAction } from "../shared/ui/primitives/elements/toast";
import { cloudWorkspaceDocumentTitle } from "../shared/lib/workspace-name";
import { workspaceLabel } from "../shell/workspace-tabs";
import { cloudWorkspaceDocumentById, getCloudWorkspaceRows, refreshCloudWorkspaceCatalog } from "../state/cloud-workspace-catalog";
import { withFolderWorkspaces } from "../state/local-main-workspace";
import { loadProjects } from "../state/projects-store";
import { peekLiveWorkspaceUnion } from "../state/use-projects";
import { findWorkspaceForFolder } from "../state/workspace-resolution";
import { useWorkspaceStore } from "../state/workspace-store";
import { cloudScopedId, cloudWorkspaceKey, isCloudWorkspace, parseCloudScopedId } from "./bridge/cloud-workspace-key";
import { openLocalLink, resolveLocalLinkScheme, type NavigationLink } from "./local-links";
import { isElectron, nativeInvoke, nativeListen } from "./runtime";
import { isMacPlatform } from "./mac";
import { myUserId } from "./team-sharing-state";

interface TurnAlert {
  pending?: { next?: AgentNotificationKind };
}

const alertedTurns = new Map<string, TurnAlert>();

function claimTurn(chatId: string): TurnAlert | undefined {
  if (alertedTurns.has(chatId)) return undefined;
  const claim: TurnAlert = {};
  alertedTurns.set(chatId, claim);
  return claim;
}

function isOwnTurn(actor: string | null | undefined): boolean {
  return !actor || actor === myUserId();
}

function isAwaitingCloudTurnOwner(slot: AgentSessionState | undefined, pendingTurn: string | undefined): boolean {
  // An attached cloud session can replay requests before its running update.
  // That update provides either the actor or null for an older worker.
  return !!slot && isCloudWorkspace(slot.cwd) && slot.actingUserId === undefined &&
    slot.activeTurnStartedAt != null && !pendingTurn;
}

function claimActiveTurn(chatId: string, turnId?: string): boolean {
  const { sessions, pendingLocalTurns, cancellingChats } = useSessionsStore.getState();
  const slot = sessions[chatId];
  if (!isOwnTurn(slot?.actingUserId) || isAwaitingCloudTurnOwner(slot, pendingLocalTurns[chatId]) ||
      (turnId && slot?.foregroundTurnId && slot.foregroundTurnId !== turnId) ||
      slot?.lastStopReason === "cancelled" ||
      cancellingChats.has(chatId)) return false;
  return !chatAgentActivity(slot, pendingLocalTurns[chatId]) || !!claimTurn(chatId);
}

function cloudNotificationWorkspaceLabel(workspaceId: string): string {
  const doc = cloudWorkspaceDocumentById(workspaceId);
  if (!doc) return "";
  const key = cloudWorkspaceKey({ organizationId: doc.organizationId, workspaceId });
  const row = getCloudWorkspaceRows().find(workspace => workspace.id === key);
  return (row ? workspaceLabel(row) : cloudWorkspaceDocumentTitle(doc)).slice(0, 120);
}

/** The chat's own title for the notification body; main drops an untitled one. */
function optionalChatTitle(chatId: string): { chatTitle?: string } {
  const title = useWorkspaceStore.getState().chats.find(chat => chat.id === chatId)?.title;
  return typeof title === "string" && title.trim() ? { chatTitle: title.slice(0, 4096) } : {};
}

/** The renderer marks the chat unread; main decides whether the attached worker update merits an OS notification. */
export function noteAttention(scopedChatId: string, update: unknown): boolean {
  if (!isAttentionUpdate(update)) return false;
  const chat = parseCloudScopedId(scopedChatId);
  if (!chat) return true;
  noteChatsFinished([scopedChatId]);
  if (isElectron() && claimActiveTurn(scopedChatId, update.turnId)) {
    void nativeInvoke("notify_user_attention", { notificationId: update.notificationId, organizationId: chat.organizationId, workspaceId: chat.workspaceId, chatId: chat.id,
      kind: update.kind, workspaceName: cloudNotificationWorkspaceLabel(chat.workspaceId),
      ...optionalChatTitle(scopedChatId),
      ...(update.turnId ? { turnId: update.turnId } : {}) }).catch(() => {});
  }
  return true;
}

async function documentFor(workspaceId: string) {
  const loaded = cloudWorkspaceDocumentById(workspaceId);
  if (loaded) return loaded;
  await refreshCloudWorkspaceCatalog().catch(() => {});
  return cloudWorkspaceDocumentById(workspaceId);
}

/** A clicked notification opens its chat or workspace through the app's own link route,
 * with that route's access checks and organization switch. */
export async function openNotifiedChat(target: NotifyUserTarget, open: (link: NavigationLink) => void = openLocalLink): Promise<void> {
  if ("localWorkspaceId" in target) {
    open({ scheme: await resolveLocalLinkScheme(), kind: "workspace", id: target.localWorkspaceId, source: "notification" });
    return;
  }
  if (isRemoteDestinationValue(target.chatId)) { open({ kind: "remote", destination: target.chatId }); return; }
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

function localNotificationWorkspaceLabel(cwd: string | null | undefined): string | undefined {
  if (!cwd) return;
  const workspaces = peekLiveWorkspaceUnion();
  const workspace = workspaces.find(row => row.path === cwd) ??
    findWorkspaceForFolder(cwd, workspaces) ??
    withFolderWorkspaces(loadProjects(), workspaces, new Set([cwd])).find(row => row.path === cwd);
  return workspace ? workspaceLabel(workspace) : undefined;
}

function chatWorkspaceLabel(chatId: string): string | undefined {
  const target = notificationTarget(chatId);
  if (target.workspaceId) return cloudNotificationWorkspaceLabel(target.workspaceId) || undefined;
  const cwd = useSessionsStore.getState().sessions[chatId]?.cwd ??
    useWorkspaceStore.getState().chats.find(chat => chat.id === chatId)?.folder;
  return localNotificationWorkspaceLabel(cwd);
}

interface BackgroundChatToast { description?: string; action?: ToastAction }

/** A toast about a chat that is not on screen names its workspace and offers
 * Open, the route a notification click takes. A caller's own action (Retry)
 * keeps the toast's one action slot. */
export function backgroundChatToast<T extends BackgroundChatToast>(chatId: string, options: T): T & BackgroundChatToast {
  if (chatInView(chatId)) return options;
  const workspace = chatWorkspaceLabel(chatId);
  return {
    ...options,
    ...(workspace ? { description: options.description ? `${workspace} · ${options.description}` : workspace } : {}),
    action: options.action ?? { label: "Open", onClick: () => { void openNotifiedChat(notificationTarget(chatId)); } },
  };
}

function notifyAgent(chatId: string, cwd: string | null | undefined, kind: AgentNotificationKind): void {
  // Main alerts for these itself, from what the other computer sends it.
  if (isRemoteDestinationValue(chatId) || isRemoteDestinationValue(cwd)) return;
  const previous = alertedTurns.get(chatId);
  if (previous?.pending) {
    // State can advance while main is checking focus or macOS permission.
    previous.pending.next = kind;
    return;
  }
  const claim = claimTurn(chatId);
  if (!claim) return;
  const pending: NonNullable<TurnAlert["pending"]> = {};
  claim.pending = pending;
  const target = notificationTarget(chatId);
  const workspaceName = target.workspaceId
    ? cloudNotificationWorkspaceLabel(target.workspaceId)
    : localNotificationWorkspaceLabel(cwd);
  const { sessions, pendingLocalTurns } = useSessionsStore.getState();
  const followedQuestion = !target.workspaceId && kind === "answer" &&
    sessions[chatId]?.pendingQuestions.find(q => q.request.blocking)?.request.localAlertAt !== undefined;
  const agentStarted = followedQuestion || (!target.workspaceId && sessions[chatId]?.agentStarted);
  const turnId = target.workspaceId || followedQuestion ? pendingLocalTurns[chatId] ?? sessions[chatId]?.foregroundTurnId : undefined;
  const settle = (shown: boolean) => {
    if (alertedTurns.get(chatId) !== claim) return;
    claim.pending = undefined;
    if (shown) return;
    alertedTurns.delete(chatId);
    const next = pending.next;
    if (!next) return;
    const { sessions, cancellingChats } = useSessionsStore.getState();
    const slot = sessions[chatId];
    if (!slot || !isOwnTurn(slot.actingUserId) || slot.lastStopReason === "cancelled" || cancellingChats.has(chatId)) return;
    if (next === "approval" && !slot.pendingPermission) return;
    if (next === "answer" && !slot.pendingQuestions.some(question => question.request.blocking)) return;
    notifyAgent(chatId, slot.cwd, next);
  };
  void nativeInvoke<boolean>("notify_user_agent", {
    ...(agentStarted ? { agentStarted: true } : {}),
    ...(followedQuestion ? { followedQuestion: true } : {}),
    ...target, workspaceName: workspaceName?.slice(0, 120) ?? "", ...optionalChatTitle(chatId), kind,
    ...(turnId ? { turnId } : {}),
  }).then(settle, () => settle(false));
}

/** One of the person's computers asks them about work of an agent in this chat. No part of its turn says so. */
export function notifyHandoutAsked(chatId: string, askId: string): void {
  const target = notificationTarget(chatId);
  if (!isElectron() || !target.workspaceId) return;
  void nativeInvoke("notify_user_agent", { ...target, workspaceName: cloudNotificationWorkspaceLabel(target.workspaceId), ...optionalChatTitle(chatId), kind: "approval", turnId: askId }).catch(() => {});
}

function subscribeAgentNotifications(): () => void {
  const questions = new Map<string, ReturnType<typeof setTimeout>>();
  const clearQuestion = (id: string) => {
    clearTimeout(questions.get(id));
    questions.delete(id);
  };
  const unsubscribe = useSessionsStore.subscribe((next, previous) => {
    for (const id of questions.keys()) {
      const slot = next.sessions[id];
      const before = previous.sessions[id];
      if (!slot || next.cancellingChats.has(id) || slot.lastStopReason === "cancelled" ||
          slot.pendingQuestions !== before?.pendingQuestions || slot.executionId !== before.executionId ||
          (before.foregroundTurnId && slot.foregroundTurnId !== before.foregroundTurnId) ||
          chatAgentActivity(slot, next.pendingLocalTurns[id]) === null) clearQuestion(id);
    }
    if (next.sessions !== previous.sessions || next.pendingLocalTurns !== previous.pendingLocalTurns) {
      for (const id of alertedTurns.keys()) if (!next.sessions[id]) alertedTurns.delete(id);
      for (const [id, slot] of Object.entries(next.sessions)) {
        const before = previous.sessions[id];
        const previousPending = previous.pendingLocalTurns[id];
        const pending = next.pendingLocalTurns[id];
        if (!before || (before === slot && previousPending === pending)) continue;
        const priorId = previousPending ?? before.foregroundTurnId;
        const turnId = pending ?? slot.foregroundTurnId;
        const newTurn = priorId && turnId
          ? priorId !== turnId
          : chatAgentActivity(before, previousPending) === null;
        if (newTurn && chatAgentActivity(slot, pending) !== null) {
          alertedTurns.delete(id);
        }
        if (!isOwnTurn(slot.actingUserId ?? before.actingUserId) || isAwaitingCloudTurnOwner(slot, pending) ||
            next.cancellingChats.has(id) || slot.lastStopReason === "cancelled") continue;
        const wasAwaitingOwner = isAwaitingCloudTurnOwner(before, previousPending);
        if (slot.pendingPermission && (!before.pendingPermission || wasAwaitingOwner)) notifyAgent(id, slot.cwd, "approval");
        else if (wasAwaitingOwner || slot.pendingQuestions !== before.pendingQuestions) {
          const question = slot.pendingQuestions.find(q => q.request.blocking);
          if (!question) continue;
          const delay = isCloudWorkspace(slot.cwd) ? 0 : localAgentAlertDelay("answer", question.request);
          if (delay) {
            questions.set(id, setTimeout(() => {
              questions.delete(id);
              const state = useSessionsStore.getState(), current = state.sessions[id];
              if (current?.pendingQuestions.includes(question) && current.lastStopReason !== "cancelled" &&
                  !state.cancellingChats.has(id) && isOwnTurn(current.actingUserId)) notifyAgent(id, current.cwd, "answer");
            }, delay));
          } else if (wasAwaitingOwner || question.request.localAlertAt !== undefined ||
              !before.pendingQuestions.some(q => q.request.blocking)) notifyAgent(id, slot.cwd, "answer");
        }
      }
      for (const id of finishedChats(previous, next)) {
        const slot = next.sessions[id];
        if (!isOwnTurn(slot.actingUserId ?? previous.sessions[id]?.actingUserId) ||
            isAwaitingCloudTurnOwner(previous.sessions[id], previous.pendingLocalTurns[id])) continue;
        if (!slot.pendingPermission && !slot.pendingQuestions.some(question => question.request.blocking)) {
          const failed = slot.status === "failed" || slot.turnFailed || cloudTurnEnding(slot)?.status === "failed";
          const kind = failed ? "failed" : "finished";
          if (isCloudWorkspace(slot.cwd) || localAgentAlertDelay(kind, slot) !== null) notifyAgent(id, slot.cwd, kind);
        }
      }
    }
  });
  return () => {
    unsubscribe();
    for (const id of questions.keys()) clearQuestion(id);
  };
}

let workspaceInView: string | null = null;
const workspaceViewListeners = new Set<() => void>();
/** The Local workspace on screen: news about all of it needs no notification there. */
export function setWorkspaceInView(workspaceId: string | null): void {
  if (workspaceId === workspaceInView) return;
  workspaceInView = workspaceId;
  for (const listener of workspaceViewListeners) listener();
}

// A selected chat suppresses banners immediately, even before its transcript mounts.
const readableChats = new Map<symbol, string>();
const readableListeners = new Set<() => void>();

export function registerReadableChat(chatId: string): () => void {
  if (!isMacPlatform()) return () => {};
  const view = Symbol();
  readableChats.set(view, chatId);
  for (const listener of readableListeners) listener();
  return () => {
    readableChats.delete(view);
    for (const listener of readableListeners) listener();
  };
}

export function startNotifyUser(accountId: string | null = null): () => void {
  if (!isElectron()) return () => {};
  let stopped = false, lastView = "", clickRevision = 0;
  const stops: Array<() => void> = [];
  const markUnread = async ({ workspaceId, chatId }: NotifyUserChat) => {
    if (!workspaceId) return;
    const doc = cloudWorkspaceDocumentById(workspaceId) ?? await documentFor(workspaceId);
    if (!doc || stopped) return;
    const id = cloudScopedId({ organizationId: doc.organizationId, workspaceId }, chatId);
    claimActiveTurn(id);
    noteChatsFinished([id]);
  };
  const takeOpen = () => {
    void nativeInvoke<NotifyUserTarget | null>("notify_user_take_open").then(target => {
      if (!target || stopped) return;
      const revision = ++clickRevision;
      void openNotifiedChat(target, link => { if (!stopped && revision === clickRevision) openLocalLink(link); });
    }, () => {});
  };
  // Main hands each one out once, whichever window or page asks.
  const takeToasts = () => {
    void nativeInvoke<string[]>("notify_user_take_toasts").then(texts => { for (const text of texts) toast(text); }).catch(() => {});
  };
  const mac = isMacPlatform() && typeof document !== "undefined";
  const publishView = (chats: ReadonlySet<string>) => {
    const nothing = stopped || (mac && document.visibilityState === "hidden");
    const workspace = nothing || !workspaceInView ? [] : [notifyUserViewKey({ localWorkspaceId: workspaceInView })];
    const ids = nothing ? [] : [...chats].slice(0, 64 - workspace.length);
    const keys = ids.map(id => notifyUserViewKey(notificationTarget(id)));
    const readable = mac ? new Set(readableChats.values()) : null;
    const args = { chats: [...workspace, ...keys], ...(readable ? { accountId, ready: keys.filter((_, i) => readable.has(ids[i]!)) } : {}) };
    const view = JSON.stringify(args);
    if (view === lastView) return;
    lastView = view;
    void nativeInvoke("notify_user_view", args).catch(() => {});
  };
  stops.push(subscribeChatsInView(publishView));
  const onWorkspace = () => publishView(chatsInView());
  workspaceViewListeners.add(onWorkspace);
  stops.push(() => { workspaceViewListeners.delete(onWorkspace); });
  if (mac) {
    const onVisibility = () => publishView(chatsInView());
    readableListeners.add(onVisibility);
    document.addEventListener("visibilitychange", onVisibility);
    stops.push(() => {
      readableListeners.delete(onVisibility);
      document.removeEventListener("visibilitychange", onVisibility);
      publishView(new Set());
    });
  }
  stops.push(subscribeAgentNotifications());
  void Promise.all([
    nativeListen<NotifyUserChat>(NOTIFY_USER_ATTENTION_EVENT, target => { void markUnread(target); }),
    nativeListen(NOTIFY_USER_OPEN_EVENT, takeOpen),
    nativeListen(NOTIFY_USER_TOAST_EVENT, takeToasts),
  ]).then(offs => {
    if (stopped) { for (const off of offs) off(); return; }
    stops.push(...offs);
    // Consume any notification click saved while no window existed, after subscribing to live clicks.
    takeOpen();
    takeToasts();
  }, () => {});
  return () => { stopped = true; for (const stop of stops.splice(0)) stop(); alertedTurns.clear(); };
}
