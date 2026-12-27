import { cn } from "./cn";

/** Travel before a press becomes a drag, as on tabs and queued messages. */
export const DRAG_THRESHOLD_PX = 4;
const EDGE_PX = 48;

/** How hard an edge pulls on a pointer at `at`: 0 away from both ends, ±1 at an end and past it. */
export function edgePull(at: number, start: number, end: number): number {
  const edge = Math.min(EDGE_PX, (end - start) / 4);
  if (at < start + edge) return -Math.min(1, (start + edge - at) / edge);
  if (at > end - edge) return Math.min(1, (at - end + edge) / edge);
  return 0;
}

/** Scrolls by an edge's pull. False when nothing moved. */
export function scrollByPull(scroller: HTMLElement, side: "scrollLeft" | "scrollTop", pull: number, ms: number, pxPerMs: number): boolean {
  if (pull === 0) return false;
  const before = scroller[side];
  scroller[side] = before + Math.sign(pull) * Math.ceil(Math.abs(pull) * pxPerMs * ms);
  return scroller[side] !== before;
}

/** Scrolls up or down while the pointer holds something at an edge, faster closer to it. `more` says whether that way
 * still has a place to show. */
export function edgeRoller(scroller: HTMLElement, startY: number, pxPerMs: number, more: (pull: number) => boolean = () => true) {
  let y = startY, frame = 0, rolledAt = 0, mayRoll = false;
  const roll = (now: number) => {
    const ms = rolledAt ? Math.min(32, now - rolledAt) : 16, area = scroller.getBoundingClientRect(), pull = edgePull(y, area.top, area.bottom);
    // One picked up at an edge stays there until the pointer goes towards that edge, or comes back to it.
    mayRoll ||= pull === 0 || (y - startY) * Math.sign(pull) >= DRAG_THRESHOLD_PX;
    rolledAt = mayRoll && more(pull) && scrollByPull(scroller, "scrollTop", pull, ms, pxPerMs) ? now : 0;
    frame = rolledAt ? requestAnimationFrame(roll) : 0;
  };
  return {
    at(next: number) {
      y = next;
      if (!frame) frame = requestAnimationFrame(roll);
    },
    stop: () => cancelAnimationFrame(frame),
  };
}

/** The press behind a drag still ends in a click on what was dragged, also after Esc,
 * and the other button would open its menu while it is held. */
export function holdClicks(): void {
  const swallow = (event: Event) => {
    // Enter and Space click too, and a release outside the window may never arrive.
    if (event.type === "click" && (event as MouseEvent).detail === 0) return;
    event.preventDefault();
    event.stopPropagation();
  };
  const letGo = () => {
    window.removeEventListener("click", swallow, true);
    window.removeEventListener("contextmenu", swallow, true);
    window.removeEventListener("pointerup", released, true);
    window.removeEventListener("pointerdown", letGo, true);
  };
  // The click follows its pointerup in the same task.
  const released = () => { setTimeout(letGo, 0); };
  window.addEventListener("click", swallow, true);
  window.addEventListener("contextmenu", swallow, true);
  window.addEventListener("pointerup", released, true);
  window.addEventListener("pointerdown", letGo, true);
}

const LIFTED_CLS = "pointer-events-none fixed top-0 left-0 z-dropdown shadow-[var(--shadow-dropdown)]";

/** A copy over everything else, to move with the pointer. `names` are the attributes that find the original. */
export function liftCopy(element: HTMLElement, names: readonly string[], className?: string): HTMLElement {
  const lifted = element.cloneNode(true) as HTMLElement;
  for (const name of ["role", "tabindex", "aria-label", ...names]) lifted.removeAttribute(name);
  lifted.setAttribute("inert", "");
  lifted.className = cn(element.className, LIFTED_CLS, className);
  document.body.append(lifted);
  return lifted;
}
