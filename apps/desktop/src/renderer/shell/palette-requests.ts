// Lets surfaces outside the app shell open its palettes: the sidebar's Search
// button opens ⌘K, and the Help menus open the shortcuts list. A module-level
// channel like feedback-controller.ts, because the callers sit in unrelated
// trees (the sidebar, native-menu listeners).

export type AppPaletteRequest = "commands" | "shortcuts";

type Listener = (palette: AppPaletteRequest) => void;
const listeners = new Set<Listener>();

/** Open a palette. No-op until the app shell has mounted its host. */
export function requestAppPalette(palette: AppPaletteRequest): void {
  for (const listener of listeners) listener(palette);
}

/** Shell-side subscription. Returns an unsubscribe. */
export function onAppPaletteRequest(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
