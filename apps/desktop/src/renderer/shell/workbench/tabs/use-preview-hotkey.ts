// ⌘E switches the active file viewer between Preview and Code (Markdown, SVG
// and HTML), the same action as its header button.

import { useEffect, useRef } from "react";

import { handleShortcutLetter } from "@/renderer/shared/lib/shortcut-letter";

export const PREVIEW_SHORTCUT = "⌘E";

export function handlePreviewShortcut(
  event: KeyboardEvent,
  toggle: () => void,
  signal?: AbortSignal,
): void {
  if (event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey && !event.repeat) {
    handleShortcutLetter(event, "e", toggle, signal);
  }
}

/** Listens only while `active`, so retained hidden viewers stay inert. */
export function usePreviewHotkey(active: boolean, toggle: () => void): void {
  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const handler = (event: KeyboardEvent) =>
      handlePreviewShortcut(event, () => toggleRef.current(), controller.signal);
    window.addEventListener("keydown", handler);
    return () => {
      controller.abort();
      window.removeEventListener("keydown", handler);
    };
  }, [active]);
}
