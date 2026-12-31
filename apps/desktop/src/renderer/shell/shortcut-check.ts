// What the shortcuts list says about keys that another row has.
import { sameShortcutKeys, sharePlace, type ShortcutState, type ShortcutStates } from "../../../shared/shortcut-changes";
import { shortcutAnswers, shortcutPress, shortcutWords, type ShortcutKeys } from "../../../shared/shortcut-keys";
import { DESIGN_SHORTCUTS, type ShortcutDef } from "../../../shared/shortcut-table";

/** A row's name inside a sentence, without "…" and what the list adds in brackets or after ", ⌘". */
export const shortcutName = ({ label }: ShortcutDef): string => label.replace(/…$| \([^)]*\)$|, ⌘\d.*$/, "");

/** Whether it is off or has other keys than its standard ones. */
export const isShortcutChanged = (state: ShortcutState): boolean => !state.now || !sameShortcutKeys(state.now, state);

const PLACES: Record<NonNullable<ShortcutDef["place"]>, string> = {
  terminal: "In a terminal", composer: "In the composer", "find-bar": "In the find bar",
};

/** Why a row is off that the person never turned off: an update gave it keys that were theirs already. */
function takenOverText({ id, row, standard, now, change }: ShortcutState, states: ShortcutStates): string | null {
  if (now || change?.off) return null;
  const keys = change?.keys ? { keys: change.keys, code: change.code } : undefined;
  const owner = [...states.values()].find((other) =>
    other.id !== id && sharePlace(other.row, row) && other.now?.code && sameShortcutKeys(other.now, { id, row, standard }, keys));
  return owner ? `${owner.now!.keys} is yours for ${shortcutName(owner.row)}` : null;
}

/** What a row's keys do in a smaller place, where they belong to something else. */
function elsewhereTexts({ row, now }: ShortcutState, states: ShortcutStates): string[] {
  if (!now || row.place || row.fixed) return [];
  const design = DESIGN_SHORTCUTS.filter(({ keys }) =>
    (keys === now.keys || shortcutAnswers({ keys }, shortcutPress(now)) === "yes"));
  const others = [...states.values()].filter((other) => other.row.place && other.now && sameShortcutKeys(now, other, other.now));
  return [...design.map(({ label }) => `In Design: ${label}`), ...others.map((other) => `${PLACES[other.row.place!]}: ${shortcutName(other.row)}`)];
}

/** The quiet words after a row's name about its keys and other rows. */
export const keysTexts = (slots: readonly ShortcutState[], states: ShortcutStates): string[] =>
  [...new Set(slots.flatMap((slot) => [takenOverText(slot, states) ?? [], elsewhereTexts(slot, states)].flat()))];

/** The shortcut that has these keys in the same place. */
export function shortcutOwner(id: string, keys: ShortcutKeys, states: ShortcutStates): ShortcutState | null {
  const slot = states.get(id)!;
  const restoring = sameShortcutKeys(keys, slot);
  return [...states.values()].find((other) => {
    // A selection action and its fallback intentionally share their standard keys.
    if (restoring && other.standard === slot.standard && !other.now?.code) return false;
    return other.id !== id && sharePlace(other.row, slot.row) && other.now && sameShortcutKeys(keys, other, other.now);
  }) ?? null;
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
