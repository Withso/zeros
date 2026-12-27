import { matchesShortcutLetter } from "../../shared/lib/shortcut-letter";

export interface CopyPathKey {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented: boolean;
}

/** ⌘C copies the worktree path, but only when it cannot be a real copy: no
 * text selection, focus not on a typing surface, and no other listener that
 * uses the key. Listeners on window run in registration order, so a surface
 * that owns ⌘C for its own selection (the Design canvas copies the selected
 * layer) may not have seen the event yet: decide once every listener has. */
export function handleCopyPathKey(
  event: CopyPathKey,
  env: { active: boolean; editable: boolean; textSelected: boolean; defer(work: () => void): void; copy(): void },
): void {
  if (!env.active || event.defaultPrevented) return;
  if (!event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || !matchesShortcutLetter(event, "c")) return;
  if (env.editable || env.textSelected) return;
  env.defer(() => {
    if (!event.defaultPrevented) env.copy();
  });
}

/** True when a key event originates from a surface that owns typing — ⌘C
 *  must never hijack a real copy there (composer, rename input, xterm's
 *  hidden textarea, …). */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}
