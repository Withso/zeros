import { useSyncExternalStore } from "react";
import { cloudScopedId, cloudWorkspaceKey, parseCloudScopedId } from "../../platform/bridge/cloud-workspace-key";
import type { CloudWorkspaceDocument } from "../../platform/cloud-workspace-contract";
import { accountStreamLive, subscribeAccountStreamLive } from "../../state/cloud-account-stream";
import { canReadCloudWorkspace, getCloudWorkspaceDocuments, subscribeCloudWorkspaces } from "../../state/cloud-workspace-catalog";
import { firstStatusNote, sameStatusNote, type ListedStatusNote, type StatusNote } from "../../state/status-note";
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

type NotedDocument = CloudWorkspaceDocument & { statusNote: ListedStatusNote };
const UNLISTED: readonly NotedDocument[] = [];
let scannedDocuments: readonly CloudWorkspaceDocument[] | null = null, notedInList = UNLISTED;

function notedDocuments(documents: readonly CloudWorkspaceDocument[]): readonly NotedDocument[] {
  if (documents === scannedDocuments) return notedInList;
  scannedDocuments = documents;
  const next = documents.filter((doc): doc is NotedDocument => !!doc.statusNote && doc.status !== "archived" && canReadCloudWorkspace(doc));
  return notedInList = next.length ? next : UNLISTED;
}

type Notes = ReadonlyMap<string, StatusNote>;
/** What holds now, by a chat's id and by a workspace's key, for the same chats, documents, sessions and live turns. */
interface Held { by: readonly unknown[]; chats: Notes; workspaces: ReadonlyMap<string, ListedStatusNote> }
const EMPTY: Held = { by: [], chats: NO_NOTES, workspaces: new Map() };
let held = EMPTY;

/** The same map while it says the same, so only a row whose status changes is drawn again. */
function kept<T extends StatusNote>(previous: ReadonlyMap<string, T>, next: readonly (readonly [string, T])[]): ReadonlyMap<string, T> {
  const entries = next.map(([id, note]) => [id, sameStatusNote(previous.get(id), note) ? previous.get(id)! : note] as const);
  return entries.length === previous.size && entries.every(([id, note]) => previous.get(id) === note) ? previous : new Map(entries);
}

const anyNotes = () => notedChats(useWorkspaceStore.getState().chats).length > 0 || notedDocuments(getCloudWorkspaceDocuments()).length > 0;

/** Each row, tab and last line asks after every change, so the answer is worked out once for all of them. */
function notesNow(): Held {
  if (!anyNotes()) return held = EMPTY;
  const chats = useWorkspaceStore.getState().chats, documents = getCloudWorkspaceDocuments();
  const sessions = useSessionsStore.getState(), live = accountStreamLive(), by = [chats, documents, sessions, live];
  if (by.every((input, index) => input === held.by[index])) return held;
  const holds = (note: StatusNote, chatId: string) => statusNoteHolds(note, chatNow(chatId, sessions, live));
  const own = notedChats(chats).filter(chat => holds(chat.statusNote, chat.id)).map(chat => [chat.id, chat.statusNote] as const);
  const listed = notedDocuments(documents).flatMap(doc => {
    const target = { organizationId: doc.organizationId, workspaceId: doc.id }, note = doc.statusNote, id = cloudScopedId(target, note.chatId);
    // A chat this Mac loaded after the status speaks for itself, also when it has none any more.
    const row = chats.find(chat => chat.id === id);
    if (row && (row.archived || row.updatedAt > note.at || (row.statusNote?.at ?? -1) >= note.at)) return [];
    return holds(note, id) ? [[cloudWorkspaceKey(target), note] as const] : [];
  });
  return held = { by, chats: kept(held.chats, own), workspaces: kept(held.workspaces, listed) };
}

const followNotes = (listener: () => void) => {
  const stops = [useWorkspaceStore.subscribe(listener), subscribeCloudWorkspaces(listener)];
  return () => { for (const stop of stops) stop(); };
};
const followAll = (listener: () => void) => {
  const stops = [followNotes(listener), useSessionsStore.subscribe(listener), subscribeAccountStreamLive(listener)];
  return () => { for (const stop of stops) stop(); };
};
const nothing = () => () => {};
const no = () => false;

/** Follows the sessions only while some chat or workspace carries a status. */
function useNotes<T>(pick: (notes: Held) => T, enabled = true): T {
  const has = enabled ? anyNotes : no, any = useSyncExternalStore(enabled ? followNotes : nothing, has, has);
  const read = () => pick(any ? notesNow() : EMPTY);
  return useSyncExternalStore(any ? followAll : nothing, read, read);
}

const ofChats = (notes: Held) => notes.chats, ofWorkspaces = (notes: Held) => notes.workspaces;

/** Every chat whose status holds now, by its id. */
export const useStatusNotes = (enabled = true): Notes => useNotes(ofChats, enabled);
export const readStatusNotes = (): Notes => notesNow().chats;

/** Every workspace whose waiting status only the list of cloud workspaces knows, by its path. */
export const useListedStatusNotes = (): Held["workspaces"] => useNotes(ofWorkspaces);
export const listedStatusNoteOf = (path: string): ListedStatusNote | null => notesNow().workspaces.get(path) ?? null;

/** The status a set of chats shows as one, such as a workspace's row. */
export function statusNoteOf(notes: Notes, chatIds: readonly string[], listed?: StatusNote | null): StatusNote | null {
  return notes.size || listed ? firstStatusNote([...chatIds.flatMap(id => notes.get(id) ?? []), ...(listed ? [listed] : [])]) : null;
}

export function useStatusNoteOf(chatIds: readonly string[], workspacePath?: string): StatusNote | null {
  return useNotes(notes => statusNoteOf(notes.chats, chatIds, workspacePath ? notes.workspaces.get(workspacePath) : null));
}
