// What the shortcuts list says about keys that another row has.
import { sameShortcutKeys, type ShortcutState, type ShortcutStates } from "../../../shared/shortcut-changes";
import type { ShortcutKeys } from "../../../shared/shortcut-keys";
import { shortcutFixedReason, type ShortcutDef } from "../../../shared/shortcut-table";

/** A row's name inside a sentence, without "…" and what the list adds in brackets or after ", ⌘". */
export const shortcutName = ({ label }: ShortcutDef): string => label.replace(/…$| \([^)]*\)$|, ⌘\d.*$/, "");

/** The shortcut that has these keys in the same place. A smaller place, such as a terminal, keeps its own. */
export function shortcutOwner(id: string, keys: ShortcutKeys, states: ShortcutStates): ShortcutState | null {
  const { row } = states.get(id)!;
  return [...states.values()].find((other) => other.id !== id && other.row.place === row.place && other.now && sameShortcutKeys(keys, other, other.now)) ?? null;
}

export function takenText(owner: ShortcutState): string {
  const fixed = shortcutFixedReason(owner.row);
  const then = !fixed ? "Replace turns that one off." : fixed.endsWith("yet") ? "It can't be changed yet." : "It can't be changed.";
  return `Already used by ${shortcutName(owner.row)}. ${then}`;
}
