/** The closest ancestor that scrolls vertically: the only container a growing
 * review box may move. Outer panes, even with overflow hidden, are left alone. */
export function nearestVerticalScroller(element: Element): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === "auto" || overflow === "scroll") return node;
  }
  return null;
}

/** Scroll `scroller` down just enough that `target`'s bottom is visible, but
 * never so far that `keepTop`'s top leaves the view (a box taller than the
 * pane keeps its start, and the text being edited, in place). Never scrolls
 * up. Returns whether there is nothing more to do. */
export function revealBottomIn(scroller: HTMLElement, target: Element, keepTop: Element = target): boolean {
  const view = scroller.getBoundingClientRect();
  const hidden = Math.ceil(target.getBoundingClientRect().bottom - view.bottom);
  const room = Math.floor(keepTop.getBoundingClientRect().top - view.top);
  const wanted = Math.min(hidden, room);
  if (wanted <= 0) return true;
  const before = scroller.scrollTop;
  scroller.scrollTop = before + wanted;
  return scroller.scrollTop - before >= wanted;
}

/** A virtualized diff resizes its own content a frame after a slot grows, so
 * the scroller may not have room yet. Try again for a few frames. */
export function revealBottomSoon(target: Element, keepTop: Element = target, frames = 4): () => void {
  const scroller = nearestVerticalScroller(target);
  if (!scroller) return () => {};
  let handle = 0;
  let left = frames;
  const attempt = () => {
    handle = 0;
    if (!target.isConnected || revealBottomIn(scroller, target, keepTop) || --left <= 0) return;
    handle = requestAnimationFrame(attempt);
  };
  attempt();
  return () => { if (handle) cancelAnimationFrame(handle); };
}
