// What the shortcuts list says about keys that another row has.
import { sameShortcutKeys, type ShortcutState, type ShortcutStates } from "../../../shared/shortcut-changes";
import { shortcutAnswers, shortcutPress, shortcutWords, type ShortcutKeys } from "../../../shared/shortcut-keys";
import { DESIGN_SHORTCUTS, type ShortcutDef } from "../../../shared/shortcut-table";

/** A row's name inside a sentence, without "…" and what the list adds in brackets or after ", ⌘". */
export const shortcutName = ({ label }: ShortcutDef): string => label.replace(/…$| \([^)]*\)$|, ⌘\d.*$/, "");

/** Whether it is off or has other keys than its standard ones. */
export const isShortcutChanged = (state: ShortcutState): boolean => !state.now || !sameShortcutKeys(state.now, state);

const PLACES: Record<NonNullable<ShortcutDef["place"]>, string> = {
  terminal: "In a terminal", composer: "In the composer", "find-bar": "In the find bar",
};

/** What a row's keys do in a smaller place, where they belong to something else. */
export function elsewhereTexts({ row, now }: ShortcutState, states: ShortcutStates, newDesignTab: boolean): string[] {
  if (!now || row.place || row.fixed) return [];
  const design = DESIGN_SHORTCUTS.filter(({ keys, newTab }) =>
    (!newTab || newDesignTab) && (keys === now.keys || shortcutAnswers({ keys }, shortcutPress(now)) === "yes"));
  const others = [...states.values()].filter((other) => other.row.place && other.now && sameShortcutKeys(now, other, other.now));
  return [...design.map(({ label }) => `In Design: ${label}`), ...others.map((other) => `${PLACES[other.row.place!]}: ${shortcutName(other.row)}`)];
}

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
