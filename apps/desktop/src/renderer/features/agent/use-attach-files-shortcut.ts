import { useEffect, useRef, type RefObject } from "react";
import { isAttachFilesShortcut } from "../../shared/lib/navigation-shortcuts";

/** ⌘U opens the composer's file picker while focus is inside the composer
 * card, or nowhere (the body) while this is the active composer. Focus in any
 * other control, menu or dialog keeps the key for that surface. */
export function useAttachFilesShortcut(
  cardRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  onAttach: () => void,
): void {
  const attachRef = useRef(onAttach);
  attachRef.current = onAttach;
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || !isAttachFilesShortcut(event)) return;
      const card = cardRef.current;
      if (!card) return;
      const focus = document.activeElement;
      const idle = !focus || focus === document.body;
      if (!idle && !card.contains(focus)) return;
      event.preventDefault();
      event.stopPropagation();
      attachRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [cardRef, enabled]);
}
