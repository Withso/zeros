import { chatUnread } from "../features/agent/chat-unread";
import { awaitingKindOfSlot, useSessionsStore } from "../features/agent/sessions-store";
import { getActiveOrganizationIdSnapshot } from "../features/team/team-store";
import type { Workspace } from "../platform/git";
import { parseCloudScopedId } from "../platform/bridge/cloud-workspace-key";
import { accountStreamLive } from "../state/cloud-account-stream";
import { cloudFolderIsReader } from "../state/cloud-workspace-creators";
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
 * workspace's own path, in a code workspace this account can act in. */
export function chatsNeedingYou(input: {
  workspaces: readonly Workspace[];
  chats: readonly ChatRow[];
  awaiting: (chatId: string) => boolean;
  unread: (chatId: string) => boolean;
}): ChatNeedingYou[] {
  const byPath = new Map<string, Workspace>();
  for (const workspace of input.workspaces) {
    if (workspace.kind === "design" || workspaceIsReadOnly(workspace) || cloudFolderIsReader(workspace.path)) continue;
    byPath.set(workspace.path, workspace);
  }
  const out: ChatNeedingYou[] = [];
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
  const slot = useSessionsStore.getState().sessions[chatId];
  if (slot && awaitingKindOfSlot(slot) !== null) return true;
  let cloud: ReturnType<typeof parseCloudScopedId> = null;
  try { cloud = parseCloudScopedId(chatId); } catch { return false; }
  return cloud ? accountStreamLive()[cloud.workspaceId]?.[cloud.id]?.state === "waiting" : false;
}

type Source = {
  organizationId: string | null;
  workspaces: readonly Workspace[];
  open: (workspace: Workspace, chatId: string) => void;
};
let source: Source | null = null;
let previous: ChatNeedingYou | null = null;

/** The sidebar supplies the selected owner's workspaces and its open call. */
export function connectNextChatNeedingYou(next: Source | null): void {
  source = next;
}

/** Opens the next chat that needs the user; returns whether one opened. */
export function openNextChatNeedingYou(): boolean {
  // The owner can change before the sidebar publishes the new list.
  if (!source || source.organizationId !== getActiveOrganizationIdSnapshot()) return false;
  const state = useWorkspaceStore.getState();
  const target = nextChatNeedingYou(
    chatsNeedingYou({ workspaces: source.workspaces, chats: state.chats, awaiting: chatAwaitingYou, unread: chatUnread }),
    state.activePage === "workspace" ? state.activeChatId : null,
    previous,
  );
  if (!target) return false;
  previous = target;
  source.open(target.workspace, target.chatId);
  return true;
}
