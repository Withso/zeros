import { toast } from "@/renderer/shared/ui/primitives/elements";
import { REMOTE_UNAVAILABLE_MESSAGE, namesRemote } from "../../platform/bridge/cloud-runtime-wire";
import { remoteRouter } from "../../platform/bridge/remote-router";
import { isRemoteChatRow, remoteFolderForChatId } from "../../state/remote-destination";
import { isNewRemoteChat } from "../../state/remote-new-chats";
import { useWorkspaceStore } from "../../state/workspace-store";

/** A session owned by another machine. No host adapter exists yet, so every
 * agent action (prompt, mode, model, compaction, Stop, configuration, steering,
 * close, initialization, resume, permission and question replies) ends at the
 * session boundary: none may reach the Local engine, Local credential
 * preparation or the Local queue journal through an envelope that carries only
 * execution ids.
 *
 * Ownership is read from every side: the values the caller passes (the
 * slot's cwd and execution ids via slotIdentities, any explicit cwd, a pending
 * request's ids) and the stored chat row (id, folder, source, parent, root). A
 * remote folder or execution behind an ordinary chat id is still remote. */
export function isRemoteSession(chatId: string | undefined, ...values: Array<string | null | undefined>): boolean {
  if (namesRemote(chatId) || values.some(namesRemote)) return true;
  if (!chatId) return false;
  const row = useWorkspaceStore.getState().chats.find((chat) => chat.id === chatId);
  return row ? isRemoteChatRow(row) : false;
}

/** Whether a chat's saved messages can be read from its host. Only an id that
 * names the host does: one behind an ordinary id stays refused, and so does
 * one the host doesn't have yet. */
export function readsFromHost(chatId: string): boolean {
  return remoteRouter() !== null && remoteFolderForChatId(chatId) !== null && !isNewRemoteChat(chatId);
}

/** The one refusal surface for remote sessions, keyed per chat so repeated
 * attempts collapse into a single toast. */
export function notifyRemoteUnavailable(chatId: string): void {
  toast.error(REMOTE_UNAVAILABLE_MESSAGE, { id: `remote-unavailable-${chatId}` });
}

/** The shared guard every agent action runs first, before any bridge
 * dispatch, credential lookup, provider initialization, queue journal write or
 * optimistic session change. Pass every cwd the action could run in (the
 * caller's explicit cwd, the session's, the resolved spawn cwd). Returns true
 * when the action must stop here; the refusal has already been surfaced. */
export function refuseRemoteSession(
  chatId: string | undefined,
  ...cwds: Array<string | null | undefined>
): boolean {
  if (!isRemoteSession(chatId, ...cwds)) return false;
  if (chatId) notifyRemoteUnavailable(chatId);
  return true;
}

/** The execution identities a slot or a pending ask carries. A Local-looking
 * slot can still hold a remote execution, so these are checked with its cwd. */
export function executionIdentities(...owners: unknown[]): Array<string | undefined> {
  const values: Array<string | undefined> = [];
  for (const owner of owners) {
    if (!owner || typeof owner !== "object") continue;
    const row = owner as Record<string, unknown>;
    for (const key of ["sessionId", "executionId", "chatId"])
      if (typeof row[key] === "string") values.push(row[key] as string);
  }
  return values;
}

/** A live slot's ownership values: its cwd and execution identities. */
export function slotIdentities(slot: { cwd?: string | null } | null | undefined): Array<string | null | undefined> {
  return slot ? [slot.cwd, ...executionIdentities(slot)] : [];
}
