import { useEffect, useRef } from "react";
import { useShortcut } from "../../state/shortcuts";
import { browserEscapeExitsDesignMode, browserShortcutAllowed } from "./browser-shortcuts";

/** The keys of Design Mode while the window has the keyboard: its own to turn
 * it on and off, and Esc. With focus inside the page, the picker forwards the
 * first as `zeros:picker:toggle-request` and handles Esc itself. `enabled`:
 * the tab is in front and its page can be picked in. */
export function useDesignModeKeys({ enabled, on, toggle, root, escape }: {
  enabled: boolean;
  on: boolean;
  toggle: () => void;
  root: () => Element | null;
  escape: () => void;
}): void {
  useShortcut("browser-design-mode", toggle, {
    enabled,
    // Text fields keep the chord.
    when: browserShortcutAllowed,
  });
  const latest = useRef({ root, escape });
  latest.current = { root, escape };
  // Only on this tab: Esc in a text field, another pane, or one that closed a
  // menu leaves Design Mode on.
  useEffect(() => {
    if (!enabled || !on) return;
    const handler = (e: KeyboardEvent) => {
      const tabRoot = latest.current.root();
      const tabFrame = tabRoot?.closest("[data-workbench-frame]") ?? tabRoot;
      if (!browserEscapeExitsDesignMode(e, tabFrame)) return;
      e.preventDefault();
      latest.current.escape();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [enabled, on]);
}
