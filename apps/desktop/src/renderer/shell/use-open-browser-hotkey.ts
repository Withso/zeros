import { useEffect } from "react";
import { matchesShortcutLetter } from "../shared/lib/shortcut-letter";

import { useOpenBrowserInWorkbench } from "./workbench/use-open-browser";

type BrowserHotkeyEvent = Pick<
  KeyboardEvent,
  "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "code" | "key"
>;

/** Codex/ChatGPT desktop Browser uses Cmd+Shift+B (Ctrl+Shift+B on Windows). */
export function matchesOpenBrowserHotkey(event: BrowserHotkeyEvent): boolean {
  return (
    (event.metaKey || event.ctrlKey) &&
    event.shiftKey &&
    !event.altKey &&
    matchesShortcutLetter(event, "b")
  );
}

export function useOpenBrowserHotkey(
  enabled = true,
  onReveal?: () => void,
): void {
  const openBrowser = useOpenBrowserInWorkbench(onReveal);
  useEffect(() => {
    if (!enabled) return;
    const handler = (event: KeyboardEvent) => {
      if (!matchesOpenBrowserHotkey(event)) return;
      event.preventDefault();
      openBrowser();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [enabled, openBrowser]);
}
