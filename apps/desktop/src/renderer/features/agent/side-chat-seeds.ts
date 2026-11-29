// Side chat seeds: where each side chat branched from, persisted per chat id.
// Kept free of store imports so the workspace store can forget a deleted
// chat's seed.

import { useSyncExternalStore } from "react";

export const SIDE_CHAT_QUOTE_MAX = 600;
export const SIDE_CHAT_TITLE = "Side chat";
export const SIDE_CHAT_SEED_LIMIT = 200;
const STORAGE_KEY = "zeros.side-chats.v1";

/** Where a side chat branched from. `pending` until a prompt carrying the
 *  hidden context is accepted; the quote stays for the banner. */
export interface SideChatSeed {
  sourceChatId: string;
  sourceTitle: string;
  /** The exact message the user branched from. */
  messageId: string;
  /** Opening prompt of that message's turn; the cut falls back to it when the
   *  exact id is outside the loaded history. */
  promptId: string | null;
  role: "user" | "agent";
  quote: string;
  pending: boolean;
  createdAt: number;
  /** The source chat's updatedAt when branched; keys the transcript cache so
   *  a hover warm and the first send share one read. */
  sourceUpdatedAt: number;
}

type SeedMap = Readonly<Record<string, SideChatSeed>>;

function isSeed(value: unknown): value is SideChatSeed {
  if (!value || typeof value !== "object") return false;
  const seed = value as Partial<SideChatSeed>;
  return typeof seed.sourceChatId === "string" && typeof seed.messageId === "string" &&
    (seed.role === "user" || seed.role === "agent") && typeof seed.quote === "string" &&
    typeof seed.pending === "boolean" && typeof seed.createdAt === "number";
}

function readSeeds(): SeedMap {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, SideChatSeed> = {};
    for (const [id, seed] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isSeed(seed)) continue;
      out[id] = {
        ...seed,
        sourceTitle: typeof seed.sourceTitle === "string" ? seed.sourceTitle : "",
        promptId: typeof seed.promptId === "string" ? seed.promptId : null,
        sourceUpdatedAt: typeof seed.sourceUpdatedAt === "number" ? seed.sourceUpdatedAt : seed.createdAt,
      };
    }
    return out;
  } catch {
    return {};
  }
}

let seeds: SeedMap | null = null;
const listeners = new Set<() => void>();

function current(): SeedMap {
  seeds ??= readSeeds();
  return seeds;
}

function commit(next: SeedMap): void {
  seeds = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* Storage full or unavailable: the seed still lives for this run. */
  }
  for (const listener of listeners) listener();
}

/** Newest wins; the oldest seeds beyond the bound are dropped. */
export function boundSeeds(map: SeedMap, limit = SIDE_CHAT_SEED_LIMIT): SeedMap {
  const entries = Object.entries(map);
  if (entries.length <= limit) return map;
  entries.sort((a, b) => b[1].createdAt - a[1].createdAt);
  return Object.fromEntries(entries.slice(0, limit));
}

export function getSideChatSeed(chatId: string | null | undefined): SideChatSeed | null {
  return chatId ? current()[chatId] ?? null : null;
}

export function setSideChatSeed(chatId: string, seed: SideChatSeed): void {
  commit(boundSeeds({ ...current(), [chatId]: seed }));
}

export function markSideChatSeedSent(chatId: string): void {
  const seed = current()[chatId];
  if (!seed?.pending) return;
  commit({ ...current(), [chatId]: { ...seed, pending: false } });
}

export function forgetSideChatSeed(chatId: string): void {
  forgetKnownSideChat(chatId);
  const map = current();
  if (!(chatId in map)) return;
  const { [chatId]: _forgotten, ...kept } = map;
  commit(kept);
}

// Side chats made before the `kind: "side"` marker carry no seed when they were
// opened blank (the old ⋯ New side chat). They are known instead by a Workbench
// tab holding them (only side chats ever had one) or by their unchanged
// "Side chat" title; once seen, the id is remembered here so a later rename or
// a closed tab doesn't turn one back into a session.
export const KNOWN_SIDE_CHAT_LIMIT = 1000;
const KNOWN_KEY = "zeros.side-chat-ids.v1";
let known: string[] | null = null;
let knownSet: Set<string> | null = null;

function knownIds(): Set<string> {
  if (knownSet) return knownSet;
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(KNOWN_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    known = Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    known = [];
  }
  knownSet = new Set(known);
  return knownSet;
}

function commitKnown(next: string[]): void {
  known = next.slice(-KNOWN_SIDE_CHAT_LIMIT);
  knownSet = new Set(known);
  try {
    localStorage.setItem(KNOWN_KEY, JSON.stringify(known));
  } catch {
    /* Storage full or unavailable: remembered for this run. */
  }
  for (const listener of listeners) listener();
}

/** Remember chats known to be side chats; the newest ids are kept. */
export function rememberSideChatIds(ids: Iterable<string>): void {
  const have = knownIds();
  const added = [...new Set(ids)].filter((id) => id && !have.has(id));
  if (added.length) commitKnown([...(known ?? []), ...added]);
}

function forgetKnownSideChat(chatId: string): void {
  if (knownIds().has(chatId)) commitKnown((known ?? []).filter((id) => id !== chatId));
}

/** An unmarked chat with the title every side chat was made with. Auto-titling
 *  only renames "Untitled" and "New chat", so the title stays until a person
 *  changes it. */
export function hasLegacySideChatTitle(chat: { kind?: string | null; title?: string | null }): boolean {
  return chat.kind !== "terminal" && chat.kind !== "side" && chat.title === SIDE_CHAT_TITLE;
}

export function resetSideChatSeedsForTesting(): void {
  seeds = null;
  known = null;
  knownSet = null;
  listeners.clear();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** A side chat is a Workbench tab, never a session. Marked `kind: "side"`;
 *  one made before that marker existed is known by its seed, by a remembered
 *  id, or by its unchanged "Side chat" title. */
export function isSideChat(chat: { id: string; kind?: string | null; title?: string | null }): boolean {
  if (chat.kind === "side") return true;
  if (chat.kind === "terminal") return false;
  return getSideChatSeed(chat.id) !== null || knownIds().has(chat.id) || hasLegacySideChatTitle(chat);
}

export function useSideChatSeed(chatId: string | null | undefined): SideChatSeed | null {
  return useSyncExternalStore(subscribe, () => getSideChatSeed(chatId), () => null);
}
