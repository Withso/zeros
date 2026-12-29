import { useEffect, useRef, useState } from "react";

interface OpenPalette {
  /** What had the keyboard before it, or before the palette it took the place of. */
  priorFocus: Element | null;
}
let openPalette: OpenPalette | null = null;

/** Closing a palette gives the keyboard back to what had it, also when one
 * palette took the place of another. */
export function usePaletteFocus(): {
  onCloseAutoFocus: (event: Event) => void;
  /** What the person chose takes the keyboard instead. */
  leave: () => void;
} {
  const [palette] = useState<OpenPalette>(() => ({ priorFocus: openPalette ? openPalette.priorFocus : document.activeElement }));
  const left = useRef(false);
  useEffect(() => {
    openPalette = palette;
    return () => {
      if (openPalette === palette) openPalette = null;
    };
  }, [palette]);
  return {
    onCloseAutoFocus: (event) => {
      event.preventDefault();
      const { priorFocus } = palette;
      // Another palette is open by now: it has the keyboard, and gives it back.
      if (!left.current && !openPalette && priorFocus instanceof HTMLElement && priorFocus.isConnected) {
        priorFocus.focus({ preventScroll: true });
      }
    },
    leave: () => { left.current = true; },
  };
}
