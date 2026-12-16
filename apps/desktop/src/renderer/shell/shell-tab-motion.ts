/**
 * Where each kept tab should slide from when the strip changes.
 *
 * `before` holds the resting positions from the last change. `painted` is
 * where each tab draws right now, with any slide still running, and
 * `resting` where it lands once motion settles, both in the new layout. The
 * gap between those two is the part of a slide still to come, so a tab
 * interrupted mid-slide carries on from where it was drawn instead of
 * jumping to its old resting place.
 */
export function tabSlideOffsets(
  before: ReadonlyMap<string, number>,
  painted: ReadonlyMap<string, number>,
  resting: ReadonlyMap<string, number>,
): Map<string, number> {
  const offsets = new Map<string, number>();
  for (const [id, now] of resting) {
    const was = before.get(id);
    if (was === undefined) continue;
    const inFlight = (painted.get(id) ?? now) - now;
    offsets.set(id, was + inFlight - now);
  }
  return offsets;
}
