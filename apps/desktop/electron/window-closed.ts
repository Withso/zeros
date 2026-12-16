/** Window lifetime owners in main (lifecycle log, window state, keep-awake, event delivery, Browser asks, picker,
 * preview windows, iframe session) share ONE native `closed` listener per window. Eleven separate listeners tripped
 * Node's MaxListenersExceededWarning at every launch, and raising the limit would also hide a real leak. A leak through
 * this fan-out still warns once it passes OWNER_WARNING_THRESHOLD owners on one window. */

type ClosedEmitter = { on(event: "closed", listener: () => void): unknown };
type Entry = { run: () => void };
type Owners = { entries: Entry[]; warned: boolean };

export const OWNER_WARNING_THRESHOLD = 32;
const windows = new WeakMap<object, Owners>();

/** Runs `listener` once when the window closes, in subscription order. Returns an unsubscribe. */
export function onWindowClosed(win: ClosedEmitter, listener: () => void): () => void {
  let owners = windows.get(win);
  if (!owners) {
    const created: Owners = { entries: [], warned: false };
    owners = created;
    windows.set(win, created);
    win.on("closed", () => {
      if (windows.get(win) !== created) return;
      windows.delete(win);
      const pending = created.entries.splice(0, created.entries.length);
      // As with EventEmitter a throwing owner surfaces, but the owners after it still release the window.
      let failure: { error: unknown } | null = null;
      for (const entry of pending) {
        try {
          entry.run();
        } catch (error) {
          failure ??= { error };
        }
      }
      if (failure) throw failure.error;
    });
  }
  const entry: Entry = { run: listener };
  owners.entries.push(entry);
  if (!owners.warned && owners.entries.length > OWNER_WARNING_THRESHOLD) {
    owners.warned = true;
    process.emitWarning(
      `${owners.entries.length} window closed owners; possible listener leak`,
      "MaxListenersExceededWarning",
    );
  }
  const { entries } = owners;
  return () => {
    const index = entries.indexOf(entry);
    if (index >= 0) entries.splice(index, 1);
  };
}
