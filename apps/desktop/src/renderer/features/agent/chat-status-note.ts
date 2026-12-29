import { useSyncExternalStore } from "react";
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
  // The numbers decide where both are known: the turn's start can be this app's clock, and `at` is the machine's.
  const known = startedAt !== null && note.turnId !== null && !!slot?.foregroundTurnId;
  if (known ? slot.foregroundTurnId !== note.turnId : (startedAt ?? live?.startedAt ?? 0) > note.at) return false;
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

type Sessions = ReturnType<typeof useSessionsStore.getState>;
type Live = ReturnType<typeof accountStreamLive>;

function chatNow(chatId: string, { sessions, pendingLocalTurns, cancellingChats, askingChats }: Sessions, live: Live): ChatTurnNow {
  const cloud = parseCloudScopedId(chatId);
  return { slot: sessions[chatId], pendingTurnId: pendingLocalTurns[chatId], cancelling: cancellingChats.has(chatId), asking: askingChats.has(chatId),
    live: cloud ? live[cloud.workspaceId.toLowerCase()]?.[cloud.id] : undefined };
}

interface Held { chats: readonly NotedChat[]; sessions?: Sessions; live?: Live; notes: ReadonlyMap<string, StatusNote> }
const EMPTY: Held = { chats: NONE, notes: NO_NOTES };
let last = EMPTY;

/** Every chat whose status holds now, by its id. Each row, tab and last line asks after every change, so the answer is
 * worked out once for the same chats, sessions and live turns, and stays the same object while it says the same. */
export function readStatusNotes(): ReadonlyMap<string, StatusNote> {
  const chats = notedChats(useWorkspaceStore.getState().chats);
  if (!chats.length) return (last = EMPTY).notes;
  const sessions = useSessionsStore.getState(), live = accountStreamLive();
  if (last.chats === chats && last.sessions === sessions && last.live === live) return last.notes;
  const holding = chats.filter(chat => statusNoteHolds(chat.statusNote, chatNow(chat.id, sessions, live)));
  const same = holding.length === last.notes.size && holding.every(chat => last.notes.get(chat.id) === chat.statusNote);
  last = { chats, sessions, live, notes: same ? last.notes : new Map(holding.map(chat => [chat.id, chat.statusNote])) };
  return last.notes;
}

const follow = (listener: () => void) => {
  const stops = [useWorkspaceStore.subscribe(listener), useSessionsStore.subscribe(listener), subscribeAccountStreamLive(listener)];
  return () => { for (const stop of stops) stop(); };
};
const nothing = () => () => {};

/** A row follows the sessions only while some chat carries a status. */
function useNotes<T>(pick: (notes: ReadonlyMap<string, StatusNote>) => T, enabled = true): T {
  const any = useWorkspaceStore(state => enabled && notedChats(state.chats).length > 0);
  const read = () => pick(any ? readStatusNotes() : NO_NOTES);
  return useSyncExternalStore(any ? follow : nothing, read, read);
}

const all = (notes: ReadonlyMap<string, StatusNote>) => notes;

export function useStatusNotes(enabled = true): ReadonlyMap<string, StatusNote> {
  return useNotes(all, enabled);
}

/** The status a set of chats shows as one, such as a workspace's row. */
export function statusNoteOf(notes: ReadonlyMap<string, StatusNote>, chatIds: readonly string[]): StatusNote | null {
  return notes.size ? firstStatusNote(chatIds.flatMap(id => notes.get(id) ?? [])) : null;
}

export function useStatusNoteOf(chatIds: readonly string[]): StatusNote | null {
  return useNotes(notes => statusNoteOf(notes, chatIds));
}
