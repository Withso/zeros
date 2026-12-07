// The Dock: up to five models the picker shows first, in the user's order,
// one of which carries the Default stamp that starts new chats.
//
// The order lives here (a Mac setting, like the default it sits beside). The
// stamp is NOT stored twice: it is the one global default-model selection that
// every new-chat path already reads (model-favorites.ts), so the Dock only says
// which of its entries that selection points at. Entries name exact models,
// never "the provider's fallback", so a catalog update cannot move them.

import { useSyncExternalStore } from "react";

import { getSetting, setSetting } from "../../platform/settings";
import { agentFamily, effectiveFavoriteModel, getFavoriteSelection, resolveModelOption } from "./model-catalog";
import { subscribeFavoriteSelection } from "./model-favorites";
import { starFavoriteModel } from "./new-chat-defaults";

export const MODEL_DOCK_KEY = "model-dock";
export const MODEL_DOCK_SIZE = 5;

export interface DockEntry {
  /** Agent id: a built-in family (claude, codex, cursor) or an extension agent. */
  agentId: string;
  /** Exact model id as the picker lists it. */
  model: string;
}

export interface DockState {
  entries: readonly DockEntry[];
  /** Index of the entry holding the Default stamp, or -1 when the default
   *  model is not in the Dock (or only an extension agent is docked). */
  defaultIndex: number;
}

const sameEntry = (a: DockEntry, b: DockEntry) => a.agentId === b.agentId && a.model === b.model;

function sanitize(value: unknown): DockEntry[] | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = (value as { entries?: unknown }).entries;
  if (!Array.isArray(raw)) return null;
  const entries: DockEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const { agentId, model } = item as Record<string, unknown>;
    if (typeof agentId !== "string" || typeof model !== "string") continue;
    const entry = { agentId: agentId.trim(), model: model.trim() };
    if (!entry.agentId || !entry.model || entries.some((e) => sameEntry(e, entry))) continue;
    entries.push(entry);
    if (entries.length === MODEL_DOCK_SIZE) break;
  }
  return entries;
}

/** The entry today's default model makes: the first tile, with the stamp. */
/** The saved default may be an alias ("opus"). The Dock holds the catalog
 *  value it resolves to so it matches picker rows; the saved default is left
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

/** What new chats start with when nothing was ever chosen: the first
 *  connected provider's model. Only the registry knows it, so Settings and the
 *  picker report it here. It is shown, never saved, until the user acts. */
let implicitDefault: DockEntry | null = null;

export function setImplicitDefault(entry: DockEntry | null): void {
  const next = entry && canBeDefault(entry) ? entry : null;
  if (next === implicitDefault || (next && implicitDefault && sameEntry(next, implicitDefault))) return;
  implicitDefault = next;
  refresh();
}

function readEntries(): DockEntry[] {
  const saved = sanitize(getSetting<unknown>(MODEL_DOCK_KEY, null));
  if (saved) return saved;
  const seed = defaultEntry() ?? implicitDefault;
  return seed ? [seed] : [];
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

function refresh(): void {
  const entries = readEntries();
  state = { entries, defaultIndex: defaultIndexOf(entries) };
  for (const listener of listeners) listener();
}

export function getModelDock(): DockState {
  if (!state) {
    const entries = readEntries();
    state = { entries, defaultIndex: defaultIndexOf(entries) };
  }
  return state;
}

function write(entries: DockEntry[]): void {
  setSetting(MODEL_DOCK_KEY, { v: 1, entries });
  // The first edit saves the stamp the user saw, so a later connection change
  // can't quietly move new chats to another provider.
  const implicit = implicitDefault;
  if (!getFavoriteSelection() && implicit && entries.some((e) => sameEntry(e, implicit))) {
    starFavoriteModel(implicit.agentId, implicit.model);
  }
  refresh();
}

/** Only built-in families can hold the global default. */
export function canBeDefault(entry: DockEntry): boolean {
  return agentFamily(entry.agentId) !== "";
}

/** Add a model at `index` (an empty spot), or the first empty spot. A full
 *  Dock or a model already in it changes nothing. When no default was ever
 *  chosen, the first model added takes the stamp. Returns whether it was added. */
export function addToDock(entry: DockEntry, index?: number): boolean {
  const { entries } = getModelDock();
  if (entries.length >= MODEL_DOCK_SIZE || entries.some((e) => sameEntry(e, entry))) return false;
  const next = [...entries];
  next.splice(index === undefined ? next.length : Math.max(0, Math.min(index, next.length)), 0, entry);
  write(next);
  if (!getFavoriteSelection() && canBeDefault(entry)) makeDefault(next.indexOf(entry));
  return true;
}

/** Remove a tile. The stamp moves to the tile that takes its place (or the
 *  one before it); the last tile stays, since a default must exist. */
export function removeFromDock(index: number): boolean {
  const { entries, defaultIndex } = getModelDock();
  if (entries.length <= 1 || index < 0 || index >= entries.length) return false;
  const next = entries.filter((_, i) => i !== index);
  write(next);
  if (index === defaultIndex) {
    const heir = next.slice(Math.min(index, next.length - 1)).concat(next.slice(0, index).reverse()).find(canBeDefault);
    if (heir) makeDefault(next.indexOf(heir));
  }
  return true;
}

/** Reorder: the picker's order. The stamp stays on its model. */
export function moveInDock(from: number, to: number): void {
  const { entries } = getModelDock();
  if (from === to || from < 0 || from >= entries.length) return;
  const next = [...entries];
  const [moved] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(to, next.length)), 0, moved);
  write(next);
}

/** Put the Default stamp on a tile: that model starts new chats. */
export function makeDefault(index: number): void {
  const entry = getModelDock().entries[index];
  if (!entry || !canBeDefault(entry)) return;
  starFavoriteModel(entry.agentId, entry.model);
}

export function subscribeModelDock(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useModelDock(): DockState {
  return useSyncExternalStore(subscribeModelDock, getModelDock, getModelDock);
}

// The stamp follows the default selection wherever it is set.
subscribeFavoriteSelection(refresh);

// Another window edited its Dock.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    if (event.key === `zeros-${MODEL_DOCK_KEY}` || event.key === "zeros-default-model-selection") refresh();
  });
}
