import { parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { listedStatusNoteOf, readStatusNotes } from "../features/agent/chat-status-note";
import { chatUnread, remoteUnreadChats } from "../features/agent/chat-unread";
import { awaitingKindOfChat, useSessionsStore } from "../features/agent/sessions-store";
import { computersActive } from "../features/remote-hosts/computers-gate";
import { hasCloudWorkspaceAccountAccess } from "../features/team/cloud-workspace-account-access";
import { getActiveOrganizationIdSnapshot } from "../features/team/team-store";
import type { Workspace } from "../platform/git";
import { cloudWorkspaceKey, parseCloudScopedId, parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import { activeRemoteHostBridge } from "../platform/bridge/remote-host-bridge";
import { accountStreamLive } from "../state/cloud-account-stream";
import { cloudFolderIsReader } from "../state/cloud-workspace-creators";
import { isRemoteDestinationValue } from "../state/remote-destination";
import { remoteProjectForFolder } from "../state/remote-workspace-catalog";
import { useWorkspaceStore, type ChatThread } from "../state/store";
import { workspaceIsReadOnly } from "../state/workspace-history";

export interface ChatNeedingYou {
  chatId: string;
  workspace: Workspace;
  /** 0: a question, approval or plan waits on the user; 1: an unread reply. */
  tier: 0 | 1;
  updatedAt: number;
}

type ChatRow = Pick<ChatThread, "id" | "folder" | "archived" | "kind" | "updatedAt">;

/** Waiting chats first, then unread ones, each oldest first. Only chats
 * the open-workspace call can land on: a live, non-terminal chat at the
 * workspace's own path, in a code workspace this account can act in.
 *
 * This window lists the chats of another computer only while their workspace is
 * open here, so that computer's waiting ones and the unread list name them.
 * Their time is their workspace's, as in the sidebar. */
export function chatsNeedingYou(input: {
  workspaces: readonly Workspace[];
  chats: readonly ChatRow[];
  awaiting: (chatId: string) => boolean;
  unread: (chatId: string) => boolean;
  elsewhere?: (key: string) => { waiting: readonly string[]; unread: readonly string[] } | undefined;
}): ChatNeedingYou[] {
  const byPath = new Map<string, Workspace>();
  const out: ChatNeedingYou[] = [];
  for (const workspace of input.workspaces) {
    if (isRemoteDestinationValue(workspace.path)) {
      const available = input.elsewhere?.(workspace.path);
      if (!available) continue;
      const waiting = new Set(available.waiting), updatedAt = workspace.lastActiveAt ?? 0;
      for (const chatId of waiting) out.push({ chatId, workspace, tier: 0, updatedAt });
      for (const chatId of available.unread) if (!waiting.has(chatId)) out.push({ chatId, workspace, tier: 1, updatedAt });
      continue;
    }
    if (workspace.kind === "design" || workspaceIsReadOnly(workspace) || cloudFolderIsReader(workspace.path)) continue;
    const cloud = parseCloudWorkspaceKey(workspace.path);
    if (cloud && !hasCloudWorkspaceAccountAccess(cloud.organizationId)) continue;
    byPath.set(workspace.path, workspace);
  }
  for (const chat of input.chats) {
    if (chat.archived || chat.kind === "terminal") continue;
    const workspace = byPath.get(chat.folder);
    if (!workspace) continue;
    const tier = input.awaiting(chat.id) ? 0 : input.unread(chat.id) ? 1 : null;
    if (tier !== null) out.push({ chatId: chat.id, workspace, tier, updatedAt: chat.updatedAt ?? 0 });
  }
  return out.sort(compareChatsNeedingYou);
}

function compareChatsNeedingYou(a: ChatNeedingYou, b: ChatNeedingYou): number {
  return a.tier - b.tier || a.updatedAt - b.updatedAt || (a.chatId < b.chatId ? -1 : a.chatId > b.chatId ? 1 : 0);
}

/** The one after the open chat, wrapping. Opening an unread chat reads it,
 * so when the open chat is the previous jump's target and has left the list,
 * continue from where it stood. Null when nothing else waits. */
export function nextChatNeedingYou(
  candidates: readonly ChatNeedingYou[],
  currentChatId: string | null,
  previous: ChatNeedingYou | null = null,
): ChatNeedingYou | null {
  let index = currentChatId === null ? -1 : candidates.findIndex(row => row.chatId === currentChatId);
  if (index < 0 && previous && previous.chatId === currentChatId) {
    index = candidates.findIndex(row => compareChatsNeedingYou(row, previous) > 0) - 1;
    if (index < -1) index = -1;
  }
  const next = candidates[(index + 1) % Math.max(candidates.length, 1)];
  return next && next.chatId !== currentChatId ? next : null;
}

/** A local session parked on the user, or a cloud chat waiting on any Mac. */
export function chatAwaitingYou(chatId: string): boolean {
  if (awaitingKindOfChat(useSessionsStore.getState(), chatId) !== null || readStatusNotes().get(chatId)?.waiting) return true;
  let cloud: ReturnType<typeof parseCloudScopedId> = null;
  try { cloud = parseCloudScopedId(chatId); } catch { return false; }
  return cloud ? accountStreamLive()[cloud.workspaceId]?.[cloud.id]?.state === "waiting" || listedStatusNoteOf(cloudWorkspaceKey(cloud))?.chatId === cloud.id : false;
}

type Source = {
  organizationId: string | null;
  workspaces: readonly Workspace[];
  open: (workspace: Workspace, chatId: string) => void;
};
let source: Source | null = null;
let lastJump: { organizationId: string | null; from: string | null; version: number | undefined; target: ChatNeedingYou } | undefined;

// Match openRemoteWorkspace without connecting or loading history on a shortcut.
// For an open workspace the window's chat list takes precedence over saved rows.
function elsewhere(key: string) {
  const bridge = activeRemoteHostBridge(), target = parseRemoteWorkspaceKey(key);
  if (!bridge || !target || !computersActive()) return;
  const waiting = bridge.waitingChats(key), unread = remoteUnreadChats(key);
  if (bridge.connected(key)) return { waiting, unread };
  if ((!waiting.length && !unread.length) || bridge.host(target.hostId)?.expired) return;
  const saved = remoteProjectForFolder(key)
    ? useWorkspaceStore.getState().chats.filter(chat => chat.folder === key).map(chat => chat.id)
    : bridge.rows.view().find(row => row.key === key)?.saved.map(chat => chat.key);
  const kept = new Set(saved);
  return { waiting: waiting.filter(id => kept.has(id)), unread: unread.filter(id => kept.has(id)) };
}

/** The sidebar supplies the selected owner's workspaces and its open call. */
export function connectNextChatNeedingYou(next: Source | null): void {
  source = next;
}

/** Returns whether a jump was requested. The destination may still refuse it. */
export function openNextChatNeedingYou(): boolean {
  // The owner can change before the sidebar publishes the new list.
  if (!source || source.organizationId !== getActiveOrganizationIdSnapshot()) return false;
  const state = useWorkspaceStore.getState(), current = state.activePage === "workspace" ? state.activeChatId : null;
  const candidates = chatsNeedingYou({ workspaces: source.workspaces, chats: state.chats, awaiting: chatAwaitingYou, unread: chatUnread, elsewhere });
  // Only the active chat confirms a jump. If the window stayed put, continue
  // past the attempt for this round without changing the current tab.
  const jump = lastJump?.organizationId === source.organizationId ? lastJump : undefined;
  const missed = jump && jump.from === current && jump.version === state.navigationVersion ? jump.target : null;
  const target = missed && nextChatNeedingYou(candidates.filter(row => row.chatId !== current), missed.chatId, missed)
    || nextChatNeedingYou(candidates, current, jump?.target);
  if (!target) return false;
  lastJump = { organizationId: source.organizationId, from: current, version: state.navigationVersion, target };
  source.open(target.workspace, target.chatId);
  return true;
}
