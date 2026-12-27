// What a person changed about the shortcuts, and the keys every command has
// because of it. The main process saves the changes and nothing else, by the
// name of the row, so an update can move every standard key nobody touched.

import { shortcutAnswers, shortcutPress, type ShortcutKeys } from "./shortcut-keys";
import { shortcutProblem } from "./shortcut-rules";
import { SHORTCUT_CATEGORIES, type ShortcutDef } from "./shortcut-table";

/** The person's own keys, or off. Off keeps the keys that Turn on gives back. */
export interface ShortcutChange extends Partial<ShortcutKeys> {
  off?: true;
}
export type ShortcutChanges = Readonly<Record<string, ShortcutChange>>;
/** What the main process has. `damaged`: the file can't be read, so the standard keys are on until it is or something is saved. */
export interface SavedShortcuts {
  changes: ShortcutChanges;
  damaged: boolean;
}
/** null takes a change back. */
export type ShortcutPatch = Readonly<Record<string, ShortcutChange | null>>;

/** One set of keys of a row. A row's further sets are saved under its id and their number. */
export interface ShortcutSlot {
  id: string;
  row: ShortcutDef;
  standard: string;
}

/** Whether `chosen` would answer the same press as a row's `keys`, its standard ones when none are given. */
export function sameShortcutKeys(chosen: ShortcutKeys, { row, standard }: ShortcutSlot, keys: ShortcutKeys = { keys: standard }): boolean {
  if (chosen.keys === keys.keys) return true;
  // The menu bar goes by what a key types, where the window goes by the place of a sign.
  return !(row.menu && !keys.code) && shortcutAnswers(keys, shortcutPress(chosen)) === "yes";
}

/** Whether two rows hear the same presses. A smaller place, such as a terminal, keeps its own keys, but the menu bar is everywhere. */
export const sharePlace = (one: ShortcutDef, other: ShortcutDef): boolean =>
  one.place === other.place || !!one.menu || !!other.menu;

const SLOTS: readonly ShortcutSlot[] = SHORTCUT_CATEGORIES.flatMap(({ shortcuts }) => shortcuts).flatMap((row) =>
  row.keys.map((standard, index) => ({ id: index === 0 ? row.id : `${row.id}.${index + 1}`, row, standard })));

export interface ShortcutState extends ShortcutSlot {
  /** The keys that work now; null while it is off. */
  now: ShortcutKeys | null;
  change: ShortcutChange | null;
}
export type ShortcutStates = ReadonlyMap<string, ShortcutState>;

/** The keys of every row. The person's own always win: where a standard shortcut has the same ones, that one is off. */
export function resolveShortcuts(changes: ShortcutChanges): ShortcutStates {
  const states = new Map<string, ShortcutState>();
  const chosen: ShortcutState[] = [];
  const taken = (slot: ShortcutSlot, keys?: ShortcutKeys) =>
    chosen.some((other) => sharePlace(other.row, slot.row) && sameShortcutKeys(other.now!, slot, keys));
  const changeOf = ({ id, row }: ShortcutSlot) => (!row.fixed && Object.hasOwn(changes, id) ? changes[id] : null);
  for (const slot of SLOTS) {
    const change = changeOf(slot);
    if (!change?.keys || change.off) continue;
    const now = { keys: change.keys, code: change.code };
    const state = { ...slot, change, now: taken(slot, now) ? null : now };
    states.set(slot.id, state);
    if (state.now) chosen.push(state);
  }
  return new Map(SLOTS.map((slot) => {
    const change = changeOf(slot);
    const off = change?.off || (!slot.row.fixed && taken(slot));
    return [slot.id, states.get(slot.id) ?? { ...slot, change, now: off ? null : { keys: slot.standard } }];
  }));
}

/** The changes after `patch`. */
export function patchShortcutChanges(changes: ShortcutChanges, patch: ShortcutPatch): ShortcutChanges {
  const next: Record<string, ShortcutChange> = { ...changes };
  for (const [id, change] of Object.entries(patch)) {
    if (change) next[id] = change;
    else delete next[id];
  }
  return next;
}

const MAX_TEXT = 32;
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= MAX_TEXT;

/** A change as it was saved or sent, or null when it is none, or has keys that nothing can have. */
export function readShortcutChange(value: unknown): ShortcutChange | null {
  if (typeof value !== "object" || value === null) return null;
  const { keys, code, off } = value as Record<string, unknown>;
  const own = text(keys) && text(code) && !shortcutProblem({ keys }, shortcutPress({ keys, code })) ? { keys, code } : null;
  if (off === true) return { ...own, off };
  return own;
}
