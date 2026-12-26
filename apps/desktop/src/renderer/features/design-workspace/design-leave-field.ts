import { useLayoutEffect, useState, type RefObject } from "react";

/** Whether the surface is shown, told one step late when it is left: a field
 * takes its typed value on blur, and refuses it once the surface is off. The
 * browser's own blur of a hidden field comes after that. */
export function useDesignFieldLeftFirst(active: boolean, surfaceRef: RefObject<HTMLElement | null>): boolean {
  const [shown, setShown] = useState(active);
  if (active && !shown) setShown(true);
  useLayoutEffect(() => {
    if (active || !shown) return;
    const field = document.activeElement;
    if (field instanceof HTMLElement && (surfaceRef.current?.contains(field) || field.closest("[data-design-popover]"))) field.blur();
    setShown(false);
  }, [active, shown, surfaceRef]);
  return active || shown;
}
