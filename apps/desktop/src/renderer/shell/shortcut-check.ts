// What the shortcuts list says about keys that another row has.
import { sameShortcutKeys, type ShortcutState, type ShortcutStates } from "../../../shared/shortcut-changes";
import { shortcutWords, type ShortcutKeys } from "../../../shared/shortcut-keys";
import type { ShortcutDef } from "../../../shared/shortcut-table";

/** A row's name inside a sentence, without "…" and what the list adds in brackets or after ", ⌘". */
export const shortcutName = ({ label }: ShortcutDef): string => label.replace(/…$| \([^)]*\)$|, ⌘\d.*$/, "");

/** The shortcut that has these keys in the same place. A smaller place, such as a terminal, keeps its own,
 *  but the menu bar is everywhere. */
export function shortcutOwner(id: string, keys: ShortcutKeys, states: ShortcutStates): ShortcutState | null {
  const { row } = states.get(id)!;
  const meets = (other: ShortcutDef) => other.place === row.place || other.menu || row.menu;
  return [...states.values()].find((other) => other.id !== id && meets(other.row) && other.now && sameShortcutKeys(keys, other, other.now)) ?? null;
}

export function takenText(owner: ShortcutState): string {
  const { fixed, keys } = owner.row;
  const then = !fixed ? `Replace turns ${keys.length > 1 ? "those keys" : "that one"} off.` : fixed.endsWith("yet") ? "It can't be changed yet." : "It can't be changed.";
  return `Already used by ${shortcutName(owner.row)}. ${then}`;
}

/** What Replace will do, for a screen reader. A row with two sets of keys still has the other one. */
export const replaceText = ({ row, now }: ShortcutState): string =>
  `Replace. ${shortcutName(row)} will ${row.keys.length > 1 ? `no longer have ${shortcutWords(now!.keys)}` : "be off"}.`;

/** Said once it is done. */
export const lostText = ({ row, now }: ShortcutState): string =>
  `${shortcutName(row)} ${row.keys.length > 1 ? `no longer has ${now!.keys}` : "has no keys now"}.`;
