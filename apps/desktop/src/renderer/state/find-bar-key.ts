import { isShortcut } from "./shortcuts";

/** What a press inside a find bar means: Find selects its text again, and Close tab closes the nearest thing, which is the bar. */
export function findBarKey(event: KeyboardEvent): "find" | "close" | null {
  return isShortcut(event, "find") ? "find" : isShortcut(event, "close-tab") ? "close" : null;
}
