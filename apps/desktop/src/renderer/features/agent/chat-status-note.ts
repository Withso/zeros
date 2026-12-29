import { useCallback, useMemo, useSyncExternalStore } from "react";
import { parseCloudScopedId } from "../../platform/bridge/cloud-workspace-key";
import { accountStreamLive, subscribeAccountStreamLive } from "../../state/cloud-account-stream";
import { firstStatusNote, type StatusNote } from "../../state/status-note";
import { useWorkspaceStore, type ChatThread } from "../../state/store";
import { workingActivity } from "./agent-activity";
import { useSessionsStore } from "./sessions-store";
import type { AgentSessionState } from "./use-agent-session";

/** What this app knows of the chat's turn: its own session, and a cloud chat's turn on any Mac. */
export interface ChatTurnNow {
  slot?: AgentSessionState;
  /** A send of this app that has not settled. */
  pendingTurnId?: string | null;
  cancelling?: boolean;
  asking?: boolean;
  live?: { state: string; startedAt?: number };
}

/** Whether a chat's stored status still holds. Its writer ends it with the turn; the app hides it as soon as it sees
 * the next turn or a Stop itself, so the old words never stand beside new work. */
export function statusNoteHolds(note: StatusNote, { slot, pendingTurnId, cancelling, asking, live }: ChatTurnNow): boolean {
  if (cancelling || slot?.cloudPromptPending || slot?.cloudSendWait?.state === "waiting" || live?.state === "queued" || live?.state === "failed") return false;
  const startedAt = slot?.activeTurnStartedAt ?? null;
  if (startedAt === null && (pendingTurnId || slot?.lastStopReason === "cancelled" || slot?.turnFailed)) return false;
  if (startedAt !== null && note.turnId !== null && slot?.foregroundTurnId && slot.foregroundTurnId !== note.turnId) return false;
  if ((startedAt ?? live?.startedAt ?? 0) > note.at) return false;
  return note.waiting || workingActivity(slot, pendingTurnId, asking) !== null || live?.state === "working";
}

type NotedChat = ChatThread & { statusNote: StatusNote };
const NONE: readonly NotedChat[] = [];
const NO_NOTES: ReadonlyMap<string, StatusNote> = new Map();
let scanned: readonly ChatThread[] | null = null, noted: readonly NotedChat[] = NONE;

/** The open chats that carry a status, read once per chat list for every row that asks. */
function notedChats(chats: readonly ChatThread[]): readonly NotedChat[] {
  if (chats === scanned) return noted;
  scanned = chats;
  const next = chats.filter((chat): chat is NotedChat => !!chat.statusNote && !chat.archived);
  if (next.length !== noted.length || next.some((chat, index) => chat !== noted[index])) noted = next.length ? next : NONE;
  return noted;
}

function chatNow(chatId: string): ChatTurnNow {
  const { sessions, pendingLocalTurns, cancellingChats, askingChats } = useSessionsStore.getState();
  const cloud = parseCloudScopedId(chatId);
  return { slot: sessions[chatId], pendingTurnId: pendingLocalTurns[chatId], cancelling: cancellingChats.has(chatId), asking: askingChats.has(chatId),
    live: cloud ? accountStreamLive()[cloud.workspaceId.toLowerCase()]?.[cloud.id] : undefined };
}

const follow = (listener: () => void) => {
  const stops = [useSessionsStore.subscribe(listener), subscribeAccountStreamLive(listener)];
  return () => { for (const stop of stops) stop(); };
};
const nothing = () => () => {};

/** Every chat whose status holds now, by its id. */
export function useStatusNotes(enabled = true): ReadonlyMap<string, StatusNote> {
  const chats = useWorkspaceStore(state => enabled ? notedChats(state.chats) : NONE);
  const read = useCallback(() => chats.filter(chat => statusNoteHolds(chat.statusNote, chatNow(chat.id))).map(chat => chat.id).join("\u0001"), [chats]);
  const holding = useSyncExternalStore(chats.length ? follow : nothing, read, read);
  return useMemo(() => {
    if (!holding) return NO_NOTES;
    const ids = new Set(holding.split("\u0001"));
    return new Map(chats.filter(chat => ids.has(chat.id)).map(chat => [chat.id, chat.statusNote]));
  }, [chats, holding]);
}

/** The status a set of chats shows as one, such as a workspace's row. */
export function statusNoteOf(notes: ReadonlyMap<string, StatusNote>, chatIds: readonly string[]): StatusNote | null {
  return notes.size ? firstStatusNote(chatIds.flatMap(id => notes.get(id) ?? [])) : null;
}

export function useStatusNoteOf(chatIds: readonly string[]): StatusNote | null {
  return statusNoteOf(useStatusNotes(), chatIds);
}

/** Read once, outside React. */
export function readStatusNotes(): ReadonlyMap<string, StatusNote> {
  const chats = notedChats(useWorkspaceStore.getState().chats);
  return chats.length ? new Map(chats.filter(chat => statusNoteHolds(chat.statusNote, chatNow(chat.id))).map(chat => [chat.id, chat.statusNote])) : NO_NOTES;
}
