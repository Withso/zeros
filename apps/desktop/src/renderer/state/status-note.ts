import { canScopeCloudId } from "../platform/bridge/cloud-workspace-key";

/** The agent's own few words about its chat. The cloud worker and the Local engine write them on the chat's row;
 * the app only reads them. `turnId` is null for a status that Zeros gives a stuck agent. */
export interface StatusNote {
  text: string;
  /** It waits for the person; otherwise it says what the agent is doing. */
  waiting: boolean;
  turnId: string | null;
  at: number;
}

const MAX_CHARS = 40;
const MAX_CHAT_ID = 200;
const LINK = /[a-z][a-z0-9+.-]*:\/\/|mailto:|\bwww\.|[a-z0-9-]\.[a-z]{2,}\//i;

/** An agent wrote the text, so a client checks it again: one short line without control or direction characters, and
 * nothing at all when it holds a link. */
function noteText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const line = value.replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim();
  if (!line || LINK.test(line)) return null;
  return [...line].slice(0, MAX_CHARS).join("").trimEnd();
}

/** A row's `statusNote`, or null when it has none, an older sender doesn't know it, or it isn't valid. */
export function readStatusNote(value: unknown): StatusNote | null {
  if (!value || typeof value !== "object") return null;
  const { text, waiting, turnId, at } = value as Record<string, unknown>;
  const line = noteText(text);
  if (line === null || typeof waiting !== "boolean" || typeof at !== "number" || !Number.isFinite(at)) return null;
  if (turnId !== null && (typeof turnId !== "string" || !turnId)) return null;
  return { text: line, waiting, turnId, at };
}

/** The status that the list of cloud workspaces names for a workspace: only one that waits, with its chat. */
export type ListedStatusNote = StatusNote & { chatId: string };

/** The machine names the chat, so an id that can't be one drops the status. */
export function readListedStatusNote(value: unknown): ListedStatusNote | null {
  const note = readStatusNote(value), chatId = note && (value as Record<string, unknown>).chatId;
  return note?.waiting && typeof chatId === "string" && chatId.length <= MAX_CHAT_ID && canScopeCloudId(chatId) ? { ...note, chatId } : null;
}

export function sameStatusNote(left: StatusNote | undefined, right: StatusNote | undefined): boolean {
  return left === right || !!left && !!right &&
    left.text === right.text && left.waiting === right.waiting && left.turnId === right.turnId && left.at === right.at;
}

/** The one a workspace shows for its chats: what waits for the person first, then the newest. */
export function firstStatusNote(notes: Iterable<StatusNote>): StatusNote | null {
  let first: StatusNote | null = null;
  for (const note of notes)
    if (!first || (note.waiting === first.waiting ? note.at > first.at : note.waiting)) first = note;
  return first;
}
