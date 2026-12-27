import { useLayoutEffect, useState, type RefObject } from "react";

/** A value of the inspector or of a card beside it. An unfinished name, in
 * Layers too, is dropped when the surface is left. */
const takesItsValue = (field: HTMLElement, surface: HTMLElement | null) =>
  !field.closest("[data-design-panel-row]") &&
  (field.closest("[data-design-popover]") !== null ||
    (surface?.contains(field) === true && field.closest("[data-design-inspector]") !== null));

/** Whether the surface is shown, told one step late when it is left: a field
 * takes its typed value on blur, and refuses it once the surface is off. The
 * browser's own blur of a hidden field comes after that. */
export function useDesignFieldLeftFirst(active: boolean, surfaceRef: RefObject<HTMLElement | null>): boolean {
  const [shown, setShown] = useState(active);
  if (active && !shown) setShown(true);
  useLayoutEffect(() => {
    if (active || !shown) return;
    const field = document.activeElement;
    if (field instanceof HTMLElement && takesItsValue(field, surfaceRef.current)) field.blur();
    setShown(false);
  }, [active, shown, surfaceRef]);
  return active || shown;
}
