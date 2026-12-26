import { designCardSpotAt, type DesignPlacementArea } from "./design-selection-placement";
import { beginDesignPointerGesture } from "./design-pointer-gesture";
import { designCardSpot, observeDesignCardSpot, setDesignCardSpot } from "./state/design-cards";

const DRAG_THRESHOLD_PX = 3;
/** What does something else when it is pressed. */
const CONTROLS = "button, input, a, [role='button']";

/** The head of a card moves it anywhere on the canvas, and a double-click there
 * brings it back. `place` puts it at its spot, or without one at its usual
 * place. Of two cards that overlap, the one pressed last is on top. `card` is
 * what the spot belongs to. */
export function moveDesignCardByHead({ element, card, canvas, area, place }: {
  element: HTMLElement;
  card: object;
  canvas: HTMLElement;
  area(): DesignPlacementArea;
  place(): void;
}): () => void {
  let cancel: (() => void) | null = null;
  const headOf = ({ target }: Event) => {
    const head = target instanceof Element && !target.closest(CONTROLS) ? target.closest<HTMLElement>("[data-design-card-head]") : null;
    // A card opened from this one is in it, and has a head of its own.
    return head?.closest("[data-movable]") === element ? head : null;
  };
  const press = (event: PointerEvent) => {
    for (const other of element.parentElement?.querySelectorAll(":scope > [data-front]") ?? []) other.removeAttribute("data-front");
    element.setAttribute("data-front", "");
    const head = headOf(event);
    if (!head || event.button !== 0 || !event.isPrimary) return;
    cancel?.();
    const before = designCardSpot(card), at = element.getBoundingClientRect(), origin = canvas.getBoundingClientRect();
    let moved = false;
    const end = () => {
      cancel = null;
      element.removeAttribute("data-dragging");
      // The press took the keyboard from the canvas, and the head has no use for it.
      if (document.activeElement === document.body) canvas.focus({ preventScroll: true });
    };
    cancel = beginDesignPointerGesture({
      target: head,
      pointerId: event.pointerId,
      cursor: "grabbing",
      onMove: ({ clientX, clientY }) => {
        const x = clientX - event.clientX, y = clientY - event.clientY;
        if (!moved && Math.hypot(x, y) < DRAG_THRESHOLD_PX) return;
        moved = true;
        element.setAttribute("data-dragging", "");
        setDesignCardSpot(card, designCardSpotAt({ x: at.x - origin.x + x, y: at.y - origin.y + y },
          { width: element.offsetWidth, height: element.offsetHeight }, area()));
      },
      onFinish: end,
      onCancel: () => {
        if (moved) setDesignCardSpot(card, before);
        end();
      },
    });
  };
  const back = (event: MouseEvent) => { if (headOf(event)) setDesignCardSpot(card, null); };
  const stopPlacing = observeDesignCardSpot(card, place);
  element.addEventListener("pointerdown", press);
  element.addEventListener("dblclick", back);
  element.setAttribute("data-movable", "");
  return () => {
    stopPlacing();
    element.removeEventListener("pointerdown", press);
    element.removeEventListener("dblclick", back);
    cancel?.();
    for (const name of ["data-movable", "data-front", "data-moved"]) element.removeAttribute(name);
  };
}
