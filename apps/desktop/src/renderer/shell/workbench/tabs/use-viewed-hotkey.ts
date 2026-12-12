// ⌥⌘V toggles Viewed for the changed file on screen in the active Changes
// stream or file view.

import { useEffect, useRef } from "react";

import { handleShortcutLetter } from "@/renderer/shared/lib/shortcut-letter";

// The chord types nothing, so it also works from the composer and editors
// without taking paste (⌘V) or an Option character (⌥V types one).
export const VIEWED_SHORTCUT = "⌥⌘V";

export function handleViewedShortcut(
  event: KeyboardEvent,
  toggle: () => void,
  signal?: AbortSignal,
): void {
  if (event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey && !event.repeat) {
    handleShortcutLetter(event, "v", toggle, signal);
  }
}

/** The file whose card holds the top of the stream: the last file in list
 *  order whose (sticky) header has reached the top edge, else the first header
 *  drawn inside the viewport. */
export function changesFileOnScreen(
  order: readonly string[],
  headerTops: ReadonlyMap<string, number>,
  viewport: { top: number; bottom: number },
): string | null {
  let current: string | null = null;
  let firstBelow: string | null = null;
  for (const path of order) {
    const top = headerTops.get(path);
    if (top === undefined) continue;
    if (top <= viewport.top + 1) current = path;
    else if (firstBelow === null && top < viewport.bottom) firstBelow = path;
  }
  return current ?? firstBelow;
}

/** Listens only while `active`, so retained hidden viewers stay inert. */
export function useViewedHotkey(active: boolean, toggle: () => void): void {
  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const handler = (event: KeyboardEvent) =>
      handleViewedShortcut(event, () => toggleRef.current(), controller.signal);
    window.addEventListener("keydown", handler);
    return () => {
      controller.abort();
      window.removeEventListener("keydown", handler);
    };
  }, [active]);
}
