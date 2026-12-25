import { editCloudV2Chat } from "../platform/cloud-v2";
import { cloudRetryAfterMs, retryableCloudRequest } from "../platform/cloud-request-retry";
import { parseCloudScopedId } from "../platform/bridge/cloud-workspace-key";
import { toast } from "../shared/ui/primitives/elements";
import { getOrganizationStoreGeneration } from "../features/team/team-store";
import { renameRefusal } from "../features/remote-hosts/remote-chat-words";
import { activeRemoteHostBridge } from "../platform/bridge/remote-host-bridge";
import { RemoteRefusedError } from "../platform/bridge/remote-unavailable";
import { cloudWorkspaceDocument } from "./cloud-workspace-catalog";
import { isRemoteDestinationValue } from "./remote-destination";
import { isNewRemoteChat } from "./remote-new-chats";
import { useWorkspaceStore, type Action } from "./workspace-store";

export type ChatEdit = { title: string } | { archived: boolean };

const REOPEN_RETRY_MS = 120_000;

interface PendingEdit {
  generation: number;
  reopen: boolean;
  timer?: ReturnType<typeof setTimeout>;
  deadlineTimer?: ReturnType<typeof setTimeout>;
}

const titles = new Map<string, PendingEdit>();
const archives = new Map<string, PendingEdit>();

export function hasPendingCloudChatReopen(chatId: string): boolean {
  const edit = archives.get(chatId);
  return edit?.reopen === true && edit.generation === getOrganizationStoreGeneration();
}

/** The chat mirror must not hand a held edit to the worker before the control
 * plane accepts it (it may refuse, for example a busy archive). */
export function hasPendingCloudChatEdit(chatId: string): boolean {
  const generation = getOrganizationStoreGeneration();
  return titles.get(chatId)?.generation === generation || archives.get(chatId)?.generation === generation;
}

/** A close the control plane refused as busy keeps today's behavior: the chat
 * stays closed and the chat mirror carries it to the worker, as before. */
const fallbacks = new Set<(chatId: string) => void>();
export function onCloudChatEditFallback(listener: (chatId: string) => void): () => void {
  fallbacks.add(listener);
  return () => { fallbacks.delete(listener); };
}

const actionFor = (chatId: string, change: ChatEdit): Action => "title" in change
  ? { type: "UPDATE_CHAT_TITLE", id: chatId, title: change.title }
  : { type: change.archived ? "ARCHIVE_CHAT" : "UNARCHIVE_CHAT", id: chatId };

/** Another computer keeps the name. A chat it doesn't have yet takes its name along with the first message. */
function renameRemoteChat(dispatch: (action: Action) => void, chatId: string, title: string): void {
  const titleNow = () => useWorkspaceStore.getState().chats.find(chat => chat.id === chatId)?.title;
  const before = titleNow();
  dispatch({ type: "UPDATE_CHAT_TITLE", id: chatId, title });
  if (isNewRemoteChat(chatId)) return;
  void (activeRemoteHostBridge()?.renameChat(chatId, title) ?? Promise.reject(new RemoteRefusedError("feature-off"))).catch((error: unknown) => {
    if (before !== undefined && titleNow() === title) dispatch({ type: "UPDATE_CHAT_TITLE", id: chatId, title: before });
    toast.error("Couldn't rename the chat", { description: error instanceof RemoteRefusedError ? renameRefusal(error.reason) : "Try again." });
  });
}

/** A user's rename, close (archive) or reopen of a chat. It shows at once.
 * For a cloud workspace whose document advertises chatEdits, the control plane
 * carries it, also while the VM sleeps, and a refusal reverts it. Local
 * workspaces and older control planes keep the existing chat mirror path. */
export function editChat(dispatch: (action: Action) => void, chatId: string, change: ChatEdit,
  /** The chat's turn was running when it was closed. Closing a working chat
   * stops it in the background and archives at once through the chat mirror,
   * exactly as before; the route would refuse it as session_busy. */
  options: { busy?: boolean } = {}): void {
  if ("title" in change && isRemoteDestinationValue(chatId)) { renameRemoteChat(dispatch, chatId, change.title); return; }
  const generation = getOrganizationStoreGeneration();
  const closing = "archived" in change && change.archived;
  const reopen = "archived" in change && !change.archived;
  const pending = "title" in change ? titles : archives;
  const previous = pending.get(chatId);
  if (reopen && previous?.reopen && previous.generation === generation) return;
  clearTimeout(previous?.timer);
  clearTimeout(previous?.deadlineTimer);
  const before = useWorkspaceStore.getState().chats.find(chat => chat.id === chatId);
  const scoped = parseCloudScopedId(chatId);
  const priorTitle = closing ? titles.get(chatId) : undefined;
  if (!before || !scoped || cloudWorkspaceDocument(scoped)?.capabilities.chatEdits !== 1 ||
      options.busy && closing) {
    pending.delete(chatId);
    if (options.busy && closing) titles.delete(chatId);
    dispatch(actionFor(chatId, change));
    return;
  }
  const request: PendingEdit = { generation, reopen };
  pending.set(chatId, request);
  dispatch(actionFor(chatId, change));
  const owns = () => pending.get(chatId) === request;
  const isCurrent = () => owns() && generation === getOrganizationStoreGeneration();
  const release = () => {
    clearTimeout(request.timer);
    clearTimeout(request.deadlineTimer);
    if (owns()) pending.delete(chatId);
  };
  const idempotencyKey = crypto.randomUUID();
  const controller = reopen ? new AbortController() : undefined;
  const deadline = Date.now() + REOPEN_RETRY_MS;
  const stillOpen = () => useWorkspaceStore.getState().chats.some(chat => chat.id === chatId && !chat.archived);
  const expire = () => {
    if (isCurrent() && stillOpen()) {
      dispatch(actionFor(chatId, { archived: true }));
      toast.info("Couldn't reopen the chat. Try again.");
    }
    release();
    controller?.abort();
  };
  let failures = 0;
  const attempt = () => {
    if (!isCurrent() || (reopen && !stillOpen())) {
      release();
      return;
    }
    if (reopen && Date.now() >= deadline) { expire(); return; }
    void editCloudV2Chat(scoped, scoped.id, change, idempotencyKey, controller?.signal).then(release, (error: unknown) => {
      if (!isCurrent()) { release(); return; }
      if (reopen && retryableCloudRequest(error)) {
        const backoff = Math.min(30_000, 1_000 * 2 ** failures++);
        const delay = Math.max(backoff, cloudRetryAfterMs(error));
        if (Date.now() + delay < deadline) request.timer = setTimeout(attempt, delay);
        return;
      }
      refuse(error);
      release();
    });
  };
  const refuse = (error: unknown) => {
    if ((error as { code?: unknown } | null)?.code === "session_busy" && closing) {
      pending.delete(chatId);
      // The fallback writes the whole row. Supersede the held rename that preceded this close.
      if (titles.get(chatId) === priorTitle) titles.delete(chatId);
      for (const listener of fallbacks) listener(chatId);
      return;
    }
    const current = useWorkspaceStore.getState().chats.find(chat => chat.id === chatId);
    // Revert only what this edit still shows; a value changed again since stays.
    if ("title" in change) {
      if (current?.title === change.title) dispatch({ type: "UPDATE_CHAT_TITLE", id: chatId, title: before.title });
    } else if (current?.archived === change.archived) dispatch(actionFor(chatId, { archived: !change.archived }));
    toast.error("title" in change ? "Couldn't rename the chat" : change.archived ? "Couldn't close the chat" : "Couldn't reopen the chat",
      { description: error instanceof Error && error.message ? error.message : "Try again." });
  };
  if (reopen) request.deadlineTimer = setTimeout(expire, REOPEN_RETRY_MS);
  attempt();
}
