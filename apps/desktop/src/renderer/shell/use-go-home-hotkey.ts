// ⇧⌘H → Home (the Dashboard), the same page change as the sidebar's Home row
// and the palette's "Go to Dashboard".

import { useEffect } from "react";

import { handleShortcutLetter } from "../shared/lib/shortcut-letter";
import { useWorkspaceDispatch } from "../state/store";

/** Fires inside editable surfaces too: ⇧⌘H types nothing, so Home is
 *  reachable from a focused composer or terminal. */
export function handleGoHomeShortcut(
  event: KeyboardEvent,
  goHome: () => void,
  signal?: AbortSignal,
): void {
  if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && !event.repeat) {
    handleShortcutLetter(event, "h", goHome, signal);
  }
}

export function useGoHomeHotkey(): void {
  const dispatch = useWorkspaceDispatch();
  useEffect(() => {
    const controller = new AbortController();
    const handler = (event: KeyboardEvent) =>
      handleGoHomeShortcut(
        event,
        () => dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" }),
        controller.signal,
      );
    window.addEventListener("keydown", handler);
    return () => {
      controller.abort();
      window.removeEventListener("keydown", handler);
    };
  }, [dispatch]);
}
