/** Controls that remember being focused by a click (`data-design-pointer-focus`):
 * the canvas goes on answering its keys then, as if it had the focus. */
export const DESIGN_CLICKED_CONTROL = '.zd-segment, [data-design-canvas-viewport] [role="toolbar"] button';

/** What a focused canvas tool answers itself or passes to the next one. */
const TOOL_KEYS = new Set(["Enter", " ", "Tab", "ArrowUp", "ArrowDown", "Backspace", "Delete"]);

/** Whether the focused control keeps this key from the canvas shortcuts, which
 * hear it wherever the focus is in the Design tab. */
export function designFocusedControlKeepsKey(event: KeyboardEvent): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  const target = event.target as Element | null;
  if (typeof target?.closest !== "function") return false;
  // A closed select jumps to the entry that starts with the letter.
  if (/^[\p{L}\p{N}]$/u.test(event.key) && target.closest('[role="combobox"]')) return true;
  if ((event.key === "Backspace" || event.key === "Delete") && target.closest("[data-design-style-token]")) return true;
  return TOOL_KEYS.has(event.key) &&
    target.closest('[data-design-canvas-viewport] [role="toolbar"] button:not([data-design-pointer-focus])') !== null;
}
