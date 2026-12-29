// Where the owner is within Bots, per owner and organization: the Bot open in
// the main area or All Bots, the directory tab and search, unsent drafts with
// the model picked for them, and the creator. The selected Bot is durable so reopening Zeros returns to it;
// it is validated against the current list before use.

import { useSyncExternalStore } from "react";

import type { BotAvatarConfig } from "./avatar";
import type { BotsTab, ModelChoice } from "./bots-model";

export interface BotsNavState {
  /** The Bot open in the main area; null shows All Bots or the empty state. */
  selected: string | null;
  view: "bot" | "all";
  tab: BotsTab;
  query: string;
  /** The Bot to return to when All Bots closes. */
  previous: string | null;
  creator: boolean;
  general: string | null;
}

/** What the open New Bot holds. It outlives the dialog while the owner is in
 * Settings, and ends when New Bot closes or creates its Bot. */
export interface NewBotDraft {
  avatar?: BotAvatarConfig;
  name?: string;
  choice?: ModelChoice | null;
  seed?: number;
  /** One key per exact request: a retry of the same input reuses it. `known` are
   * the Bots there before it; `open` while no answer said whether it was saved. */
  attempt?: { key: string; body: string; known: string[]; open: boolean };
}

const STORAGE_KEY = "zeros.bots.selection";
const MAX_REMEMBERED = 32;

const EMPTY: BotsNavState = Object.freeze({
  selected: null, view: "bot", tab: "personal", query: "", previous: null, creator: false, general: null,
}) as BotsNavState;

const states = new Map<string, BotsNavState>();
const drafts = new Map<string, string>();
const picks = new Map<string, ModelChoice>();
const newBots = new Map<string, NewBotDraft>();
const listeners = new Set<() => void>();

function readRemembered(): Record<string, string> {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) if (typeof value === "string") out[key] = value;
    return out;
  } catch {
    return {};
  }
}

function remember(scope: string, botId: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    const next = readRemembered();
    delete next[scope];
    if (botId) next[scope] = botId;
    const entries = Object.entries(next).slice(-MAX_REMEMBERED);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    /* storage unavailable: selection stays in memory */
  }
}

export function getBotsNav(scope: string): BotsNavState {
  let state = states.get(scope);
  if (!state) {
    state = { ...EMPTY, selected: readRemembered()[scope] ?? null };
    states.set(scope, state);
  }
  return state;
}

export function updateBotsNav(scope: string, patch: Partial<BotsNavState>): void {
  const previous = getBotsNav(scope);
  const next = { ...previous, ...patch };
  if (Object.keys(patch).every((key) => Object.is(previous[key as keyof BotsNavState], next[key as keyof BotsNavState]))) return;
  states.set(scope, next);
  if (!next.creator) newBots.delete(scope);
  if (next.selected !== previous.selected) remember(scope, next.selected);
  for (const listener of listeners) listener();
}

export function subscribeBotsNav(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useBotsNav(scope: string | null): BotsNavState {
  return useSyncExternalStore(
    subscribeBotsNav,
    () => (scope ? getBotsNav(scope) : EMPTY),
    () => EMPTY,
  );
}

export function openBot(scope: string, botId: string): void {
  updateBotsNav(scope, { selected: botId, view: "bot", creator: false });
}

export function openAllBots(scope: string, tab?: BotsTab): void {
  const state = getBotsNav(scope);
  updateBotsNav(scope, {
    view: "all",
    previous: state.view === "bot" ? state.selected : state.previous,
    ...(tab ? { tab } : {}),
  });
}

/** Back and Escape return to the Bot open before All Bots, if it is still listed. */
export function closeAllBots(scope: string, stillListed: (id: string) => boolean): void {
  const state = getBotsNav(scope);
  const back = state.previous && stillListed(state.previous) ? state.previous : state.selected;
  updateBotsNav(scope, { view: "bot", selected: back });
}

/** Unsent text per Bot survives navigation between Bots and surfaces. */
export function botDraft(key: string): string {
  return drafts.get(key) ?? "";
}

export function setBotDraft(key: string, text: string): void {
  if (text) drafts.set(key, text);
  else drafts.delete(key);
}

/** The model picked for the next message, beside its draft. Null: none is. */
export function botPick(key: string): ModelChoice | null {
  return picks.get(key) ?? null;
}

export function setBotPick(key: string, choice: ModelChoice | null): void {
  if (choice) picks.set(key, choice);
  else if (!picks.delete(key)) return;
  for (const listener of listeners) listener();
}

export const useBotPick = (key: string): ModelChoice | null =>
  useSyncExternalStore(subscribeBotsNav, () => botPick(key), () => null);

/** The open New Bot's own record: the dialog writes into it as the owner edits. */
export function newBotDraft(scope: string): NewBotDraft {
  const draft = newBots.get(scope) ?? {};
  if (getBotsNav(scope).creator) newBots.set(scope, draft);
  return draft;
}

/** Owner or organization change: forget that scope's in-memory state. */
export function forgetBotsScope(scope: string): void {
  states.delete(scope);
  newBots.delete(scope);
  const prefix = scope.slice(0, -1);
  for (const kept of [drafts, picks]) for (const key of [...kept.keys()]) if (key.startsWith(prefix)) kept.delete(key);
  remember(scope, null);
  for (const listener of listeners) listener();
}
