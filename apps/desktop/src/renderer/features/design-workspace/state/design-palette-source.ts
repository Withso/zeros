// PURPOSE: The way from the app's ⌘K to the Design tab in view. Kept apart from
// what the tab finds, so that the shell doesn't load the tab for it.

export type DesignPaletteIcon = "frame" | "text" | "image" | "shape" | "component" | "instance" | "page" | "command";

export interface DesignPaletteEntry {
  id: string;
  group: string;
  label: string;
  detail?: string;
  shortcut?: string;
  keywords?: readonly string[];
  icon: DesignPaletteIcon;
  /** Shown before anything is typed. */
  first: boolean;
  wordsOnly?: boolean;
  /** Runs once the palette has given the focus back. */
  run(): void;
}

export interface DesignPalette {
  entries: DesignPaletteEntry[];
  /** Some frames aren't loaded, so nothing is known of their layers. */
  partial: boolean;
  /** Nobody is writing beside the tab, in the chat for example. */
  focused: boolean;
}

const NOTHING: DesignPalette = { entries: [], partial: false, focused: false };
let source: (() => DesignPalette) | null = null;

/** Until the returned function is called, or another tab provides its own. */
export function provideDesignPalette(read: () => DesignPalette): () => void {
  source = read;
  return () => { if (source === read) source = null; };
}

/** Read when the palette opens. Empty while no Design tab with the new look
 * is in view. */
export function readDesignPalette(): DesignPalette {
  return source?.() ?? NOTHING;
}
