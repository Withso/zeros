import { useShortcut } from "@/renderer/state/shortcuts";

/** ⌘E switches the active file viewer between Preview and Code (Markdown, SVG
 * and HTML), the same action as its header button. It listens only while
 * `active`, so retained hidden viewers stay inert. */
export function usePreviewHotkey(active: boolean, toggle: () => void): void {
  useShortcut("toggle-file-preview", () => toggle(), { enabled: active, once: true });
}
