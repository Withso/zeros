import { useEffect } from "react";
import { matchesShortcutLetter } from "../shared/lib/shortcut-letter";
import { workspacePreviewAvailable } from "../platform/cloud-workspace-access";
import { useWorkspaceStore, workbenchScopeKey } from "../state/workspace-store";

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

/** Cloud workspaces have no Browser, so ⇧⌘B stands down there and the
 * chord reaches whatever else handles it. */
export function openBrowserHotkeyEnabled(enabled: boolean, scope: string): boolean {
  return enabled && workspacePreviewAvailable(scope);
}

export function useOpenBrowserHotkey(
  enabled = true,
  onReveal?: () => void,
): void {
  const openBrowser = useOpenBrowserInWorkbench(onReveal);
  const scope = useWorkspaceStore(workbenchScopeKey);
  const available = openBrowserHotkeyEnabled(enabled, scope);
  useEffect(() => {
    if (!available) return;
    const handler = (event: KeyboardEvent) => {
      if (!matchesOpenBrowserHotkey(event)) return;
      event.preventDefault();
      openBrowser();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [available, openBrowser]);
}
