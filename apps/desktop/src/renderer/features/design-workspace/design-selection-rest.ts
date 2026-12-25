/** `moving` while the camera moves, `changing` while the selection does,
 * `value` while a field shows a value of it live, `quiet` while something else
 * has the canvas: a drawing tool, typing, playback. */
export type DesignSelectionRest = "rest" | "moving" | "changing" | "value" | "quiet";

const published = new WeakMap<Element, { state: DesignSelectionRest; listeners: Set<(state: DesignSelectionRest) => void> }>();

function entryOf(surface: Element) {
  let entry = published.get(surface);
  if (!entry) published.set(surface, entry = { state: "rest", listeners: new Set() });
  return entry;
}

/** The tools at the selection know when everything rests. Cards stand beside
 * the canvas, outside its tree, so they hear it through the Design surface.
 * `rest` is told again whenever a place may have changed. */
export function publishDesignSelectionRest(surface: Element, state: DesignSelectionRest): void {
  const entry = entryOf(surface);
  if (entry.state === state && state !== "rest") return;
  entry.state = state;
  for (const listener of [...entry.listeners]) listener(state);
}

/** Calls `listener` now and on every change. */
export function observeDesignSelectionRest(surface: Element, listener: (state: DesignSelectionRest) => void): () => void {
  const { state, listeners } = entryOf(surface);
  listeners.add(listener);
  listener(state);
  return () => { listeners.delete(listener); };
}
