// Lets surfaces outside the app shell open its palettes: the sidebar's Search
// button opens ⌘K, the Help menus open the shortcuts list, and the Files tab's
// search passes its words on to ⇧⌘F. A module-level
// channel like feedback-controller.ts, because the callers sit in unrelated
// trees (the sidebar, native-menu listeners).

export type AppPaletteRequest = "commands" | "shortcuts";

type Listener = (palette: AppPaletteRequest) => void;
type TextSearchListener = (words?: string) => void;
const listeners = new Set<Listener>();
const textSearchListeners = new Set<TextSearchListener>();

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

/** Search the text of the open workspace's files, for `words` or as it was left. */
export function requestTextSearch(words?: string): void {
  for (const listener of textSearchListeners) listener(words);
}

export function onTextSearchRequest(listener: TextSearchListener): () => void {
  textSearchListeners.add(listener);
  return () => {
    textSearchListeners.delete(listener);
  };
}
