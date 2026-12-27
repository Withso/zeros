// The keys a command has: what its tooltip, menu row and ⌘K row show, and
// whether a press is one of them.
import { shortcutAnswers, shortcutAria, type ShortcutAnswer } from "../../../shared/shortcut-keys";
import { shortcutById, type ShortcutId } from "../../../shared/shortcut-table";
import { isMacPlatform } from "../platform/external-links";
import { handleLayoutKey, shortcutPressTaken } from "../shared/lib/shortcut-letter";

type ShortcutEvent = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

/** A command's keys as text, for its tooltip or menu row. */
export function shortcutText(id: ShortcutId): string {
  return shortcutById(id).keys[0];
}

/** A command's keys as `aria-keyshortcuts`. */
export function shortcutAriaKeys(id: ShortcutId): string {
  return shortcutAria(shortcutText(id));
}

function answerOf(event: ShortcutEvent, id: ShortcutId, layoutKey?: string): ShortcutAnswer {
  const { keys, also = [], control } = shortcutById(id);
  const press = { key: event.key, code: event.code, control: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, meta: event.metaKey, layoutKey };
  const presses = [press];
  if (press.control && !press.meta && (control === "everywhere" || (control === "off-mac" && !isMacPlatform()))) {
    presses.push({ ...press, control: false, meta: true });
  }
  const answers = [...keys, ...also].flatMap((written) => presses.map((candidate) => shortcutAnswers(written, candidate)));
  return answers.find((answer) => answer !== "no") ?? "no";
}

/** Whether the press is this command's. Keys with Option and a letter depend on
 * the keyboard layout: they need `handleShortcut`. */
export function isShortcut(event: ShortcutEvent, id: ShortcutId): boolean {
  return answerOf(event, id) === "yes";
}

/** Claims the press and runs `action` when it is this command's and nothing else
 * took it. False also while the keyboard layout still has to tell, so a listener
 * may stop the press only on true. */
export function handleShortcut(event: KeyboardEvent, id: ShortcutId, action: () => void, signal?: AbortSignal): boolean {
  const answer = answerOf(event, id);
  if (answer === "layout") {
    handleLayoutKey(event, (key) => answerOf(event, id, key) === "yes", action, signal);
    return false;
  }
  if (answer === "no" || shortcutPressTaken(event) || event.isComposing || signal?.aborted) return false;
  event.preventDefault();
  action();
  return true;
}
