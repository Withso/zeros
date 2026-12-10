// Favorites: up to seven models the picker lists, in the user's order. One
// of them usually carries the Default stamp that starts new chats.
//
// The order lives here (a Mac setting, like the default it sits beside). The
// stamp is NOT stored twice: it is the one global default-model selection that
// every new-chat path already reads (model-favorites.ts), so Favorites only say
// which entry that selection points at. Entries name exact models, never "the
// provider's fallback", so a catalog update cannot move them.
//
// There is always a default. When the default's agent is not connected (never
// set up or signed out), the stamp moves to the next connected agent's starter
// model in DEFAULT_ORDER and stays there when the agent comes back. Each agent's
// starter model is added once, the first time it is seen connected.

import { useSyncExternalStore } from "react";

import { getSetting, setSetting } from "../../platform/settings";
import { agentFamily, effectiveFavoriteModel, getFavoriteSelection, resolveModelOption, type ModelOption } from "./model-catalog";
import { subscribeFavoriteSelection } from "./model-favorites";
import { getModelPreference, setModelPreference } from "./model-preferences";
import { starFavoriteModel } from "./new-chat-defaults";
import type { ChatEffort } from "../../state/store";

export const MODEL_DOCK_KEY = "model-dock";
export const FAVORITES_SIZE = 7;
/** @deprecated Use FAVORITES_SIZE. */
export const MODEL_DOCK_SIZE = FAVORITES_SIZE;

/** The order the Default stamp falls back through when the default's agent
 *  isn't connected, and the order starter favorites are added in. */
export const DEFAULT_ORDER = ["claude", "codex", "cursor", "antigravity", "opencode"] as const;

/** Each agent's starter favorite. A model the agent doesn't list falls back to
 *  the catalog default; Antigravity matches by name because its ids come from
 *  the signed-in account. */
const STARTERS: Record<string, { model?: string; match?: RegExp; effort?: ChatEffort }> = {
  claude: { model: "claude-opus-5-5[1m]", effort: "medium" },
  codex: { model: "gpt-6.2-sol", effort: "high" },
  cursor: { model: "grok-4.7", effort: "high" },
  antigravity: { match: /neon/i },
  opencode: {},
};

export interface DockEntry {
  /** Agent id: a built-in family (claude, codex, cursor, antigravity, opencode) or an extension agent. */
  agentId: string;
  /** Exact model id as the picker lists it. */
  model: string;
}

export interface DockState {
  entries: readonly DockEntry[];
  /** Index of the entry holding the Default stamp, or -1 when the default
   *  model is not a favorite. */
  defaultIndex: number;
}

/** An agent as the store needs it: its id and the models it lists now. */
export interface ConnectedAgent {
  id: string;
  models: readonly Pick<ModelOption, "value" | "label">[];
}

const sameEntry = (a: DockEntry, b: DockEntry) => a.agentId === b.agentId && a.model === b.model;

interface Stored {
  entries: DockEntry[];
  /** Families whose starter was already offered. */
  seeded: string[];
}

function sanitize(value: unknown): Stored | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as { entries?: unknown; seeded?: unknown };
  if (!Array.isArray(raw.entries)) return null;
  const entries: DockEntry[] = [];
  for (const item of raw.entries) {
    if (!item || typeof item !== "object") continue;
    const { agentId, model } = item as Record<string, unknown>;
    if (typeof agentId !== "string" || typeof model !== "string") continue;
    const entry = { agentId: agentId.trim(), model: model.trim() };
    if (!entry.agentId || !entry.model || entries.some((e) => sameEntry(e, entry))) continue;
    entries.push(entry);
    if (entries.length === FAVORITES_SIZE) break;
  }
  const seeded = Array.isArray(raw.seeded) ? raw.seeded.filter((s): s is string => typeof s === "string") : [];
  return { entries, seeded };
}

/** The saved default may be an alias ("opus"). Favorites hold the catalog
 *  value it resolves to so they match picker rows; the saved default is left
 *  as written. */
function favoriteDockModel(agentId: string): string | null {
  const model = effectiveFavoriteModel(agentId);
  return model ? (resolveModelOption(agentId, model, null)?.value ?? model) : null;
}

function defaultEntry(): DockEntry | null {
  const selection = getFavoriteSelection();
  if (!selection) return null;
  const model = favoriteDockModel(selection.agentId);
  return model ? { agentId: selection.agentId, model } : null;
}

/** What new chats start with before the app-level sync has saved a default:
 *  the picker reports it so the stamp shows from the first frame. */
let implicitDefault: DockEntry | null = null;

function readStored(): Stored {
  const saved = sanitize(getSetting<unknown>(MODEL_DOCK_KEY, null));
  if (saved) return saved;
  const seed = defaultEntry() ?? implicitDefault;
  return { entries: seed ? [seed] : [], seeded: [] };
}

function defaultIndexOf(entries: readonly DockEntry[]): number {
  const selection = getFavoriteSelection();
  const implicit = implicitDefault;
  if (!selection) return implicit ? entries.findIndex((e) => sameEntry(e, implicit)) : -1;
  const model = favoriteDockModel(selection.agentId);
  return entries.findIndex((e) => agentFamily(e.agentId) === selection.agentId && e.model === model);
}

let state: DockState | null = null;
const listeners = new Set<() => void>();

function compute(): DockState {
  const { entries } = readStored();
  return { entries, defaultIndex: defaultIndexOf(entries) };
}

function refresh(): void {
  state = compute();
  for (const listener of listeners) listener();
}

export function getFavorites(): DockState {
  if (!state) state = compute();
  return state;
}

function write(entries: DockEntry[], seeded = readStored().seeded): void {
  setSetting(MODEL_DOCK_KEY, { v: 2, entries, seeded });
  refresh();
}

/** Every built-in agent can hold the global default. */
export function canBeDefault(entry: DockEntry): boolean {
  return agentFamily(entry.agentId) !== "";
}

const orderOf = (agentId: string) => {
  const index = (DEFAULT_ORDER as readonly string[]).indexOf(agentFamily(agentId));
  return index === -1 ? DEFAULT_ORDER.length : index;
};

/** The entry that inherits the stamp from a removed default: the first
 *  remaining favorite in DEFAULT_ORDER. */
function heirOf(entries: readonly DockEntry[]): DockEntry | null {
  return [...entries].filter(canBeDefault).sort((a, b) => orderOf(a.agentId) - orderOf(b.agentId))[0] ?? null;
}

/** Add a model at `index` (an empty spot), or the first empty spot. Full
 *  Favorites or a model already in them change nothing. Returns whether it
 *  was added. */
export function addFavorite(entry: DockEntry, index?: number): boolean {
  const { entries } = getFavorites();
  if (entries.length >= FAVORITES_SIZE || entries.some((e) => sameEntry(e, entry))) return false;
  const next = [...entries];
  next.splice(index === undefined ? next.length : Math.max(0, Math.min(index, next.length)), 0, entry);
  write(next);
  if (!getFavoriteSelection() && canBeDefault(entry)) makeDefault(next.indexOf(entry));
  return true;
}

/** Put `entry` in place of the favorite at `index`, keeping its spot and, if
 *  it held it, the stamp. Used by the tile menu and by a drop onto a tile.
 *  A model that is already another favorite changes nothing. */
export function replaceFavorite(index: number, entry: DockEntry): boolean {
  const { entries, defaultIndex } = getFavorites();
  if (index < 0 || index >= entries.length || sameEntry(entries[index], entry)) return false;
  if (entries.some((e, i) => i !== index && sameEntry(e, entry))) return false;
  const next = [...entries];
  next[index] = entry;
  write(next);
  if (index === defaultIndex) {
    if (canBeDefault(entry)) makeDefault(index);
    else {
      const heir = heirOf(next);
      if (heir) makeDefault(next.indexOf(heir));
    }
  }
  return true;
}

/** Remove a favorite. The stamp moves to the next favorite in DEFAULT_ORDER;
 *  the last favorite stays, so the stamp always has a tile. */
export function removeFavorite(index: number): boolean {
  const { entries, defaultIndex } = getFavorites();
  if (entries.length <= 1 || index < 0 || index >= entries.length) return false;
  const next = entries.filter((_, i) => i !== index);
  write(next);
  if (index === defaultIndex) {
    const heir = heirOf(next);
    if (heir) makeDefault(next.indexOf(heir));
  }
  return true;
}

/** Reorder: the picker's order. The stamp stays on its model. */
export function moveFavorite(from: number, to: number): void {
  const { entries } = getFavorites();
  if (from === to || from < 0 || from >= entries.length) return;
  const next = [...entries];
  const [moved] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(to, next.length)), 0, moved);
  write(next);
}

/** Put the Default stamp on a favorite: that model starts new chats. */
export function makeDefault(index: number): void {
  const entry = getFavorites().entries[index];
  if (!entry || !canBeDefault(entry)) return;
  starFavoriteModel(entry.agentId, entry.model);
}

/** The model an agent starts favorites with, or null while its list is unknown. */
export function starterModelFor(agent: ConnectedAgent): string | null {
  const family = agentFamily(agent.id);
  const starter = STARTERS[family];
  const listed = agent.models;
  if (starter?.model && listed.some((m) => m.value === starter.model)) return starter.model;
  if (starter?.match) {
    const hit = listed.find((m) => starter.match!.test(m.label) || starter.match!.test(m.value));
    if (hit) return hit.value;
  }
  const fallback = favoriteDockModel(agent.id);
  if (fallback && listed.some((m) => m.value === fallback)) return fallback;
  return listed[0]?.value ?? null;
}

/** Tell the store which agents are connected now, with the models each lists.
 *  Adds each new agent's starter once and keeps the Default stamp on a
 *  connected agent. Call only with a loaded registry: an empty list while it
 *  loads would look like everything signed out. */
export function syncConnectedAgents(agents: readonly ConnectedAgent[]): void {
  const stored = readStored();
  const byFamily = new Map<string, ConnectedAgent>();
  for (const agent of agents) {
    const family = agentFamily(agent.id);
    if (family && !byFamily.has(family)) byFamily.set(family, agent);
  }
  const ordered = [...DEFAULT_ORDER].flatMap((family) => {
    const agent = byFamily.get(family);
    return agent ? [{ family, agent }] : [];
  });

  let entries = stored.entries;
  const seeded = [...stored.seeded];
  for (const { family, agent } of ordered) {
    if (seeded.includes(family)) continue;
    const model = starterModelFor(agent);
    if (!model) continue; // its model list isn't known yet; try again later
    seeded.push(family);
    const entry = { agentId: agent.id, model };
    if (entries.length < FAVORITES_SIZE && !entries.some((e) => sameEntry(e, entry))) {
      entries = [...entries, entry];
      const effort = STARTERS[family]?.effort;
      if (effort && !getModelPreference(agent.id, model)?.effort) setModelPreference(agent.id, model, { effort });
    }
  }
  if (entries !== stored.entries || seeded.length !== stored.seeded.length) write(entries, seeded);

  const selection = getFavoriteSelection();
  if (ordered.length === 0 || (selection && byFamily.has(selection.agentId))) return;
  for (const { agent } of ordered) {
    const model = starterModelFor(agent);
    if (model) {
      starFavoriteModel(agent.id, model);
      return;
    }
  }
}

export function subscribeFavorites(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useFavorites(): DockState {
  return useSyncExternalStore(subscribeFavorites, getFavorites, getFavorites);
}

/** @deprecated Names from the Dock; kept until the picker moves to the new ones. */
export const getModelDock = getFavorites;
export const useModelDock = useFavorites;
export const subscribeModelDock = subscribeFavorites;
export const addToDock = addFavorite;
export const removeFromDock = removeFavorite;
export const moveInDock = moveFavorite;
/** @deprecated The app-level syncConnectedAgents saves the default; this only
 *  shows a stand-in stamp until it has run. */
export function setImplicitDefault(entry: DockEntry | null): void {
  const next = entry && canBeDefault(entry) ? entry : null;
  if (next === implicitDefault || (next && implicitDefault && sameEntry(next, implicitDefault))) return;
  implicitDefault = next;
  refresh();
}

// The stamp follows the default selection wherever it is set.
subscribeFavoriteSelection(refresh);

// Another window edited its Favorites.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    if (event.key === `zeros-${MODEL_DOCK_KEY}` || event.key === "zeros-default-model-selection") refresh();
  });
}
