import type { RefObject } from "react";
import { useShortcut } from "../../state/shortcuts";

/** ⌘U opens the composer's file picker while focus is inside the composer
 * card, or nowhere (the body) while this is the active composer. Focus in any
 * other control, menu or dialog keeps the key for that surface. */
export function useAttachFilesShortcut(
  cardRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  onAttach: () => void,
): void {
  useShortcut("attach-files", () => onAttach(), {
    enabled,
    capture: true,
    once: true,
    when: () => {
      const focus = document.activeElement;
      return !!cardRef.current && (!focus || focus === document.body || cardRef.current.contains(focus));
    },
  });
}
