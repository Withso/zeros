import { SHORTCUT_CATEGORIES, type ShortcutCategory, type ShortcutDef, type ShortcutId } from "../../../shared/shortcut-table";
import { sendKeyNames, type SendKey } from "../features/settings/send-key";

/** The list for the chosen "Send messages with". Only the message box's own
 *  rows differ. */
export function shortcutCategories(sendKey: SendKey): readonly ShortcutCategory[] {
  if (sendKey === "enter") return SHORTCUT_CATEGORIES;
  const { glyph } = sendKeyNames(sendKey);
  const changed: Partial<Record<ShortcutId, Partial<ShortcutDef>>> = {
    "send-message": { keys: [glyph] },
    "send-now": { label: "Send now (on a selected queued message)", keys: [glyph] },
    "insert-line-break": { keys: ["↵", "⇧↵"] },
  };
  return SHORTCUT_CATEGORIES.map((category) => ({
    ...category,
    shortcuts: category.shortcuts.map((shortcut) => ({ ...shortcut, ...changed[shortcut.id as ShortcutId] })),
  }));
}
