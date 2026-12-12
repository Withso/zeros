// Crashed Browser preview frames. A cross-site frame runs in its own renderer
// process; when that process dies Electron emits nothing (`render-process-gone`
// is for the window's own document only), but the frame's WebFrameMain stays
// and its `osProcessId` reads 0 once the process handle is gone. A committed
// frame always has a live process, also during a navigation (the old document
// keeps its process until the new one commits) and while the tab is hidden,
// so 0 on two polls in a row is a crash, not a page in between.

const CONFIRMING_POLLS = 2;

export interface ObservedBrowserFrame {
  /** Chromium's frame tree id: stable for the iframe element's lifetime. */
  id: number;
  frameName: string;
  osProcessId: number;
}

export class FrameCrashWatch {
  private readonly frames = new Map<
    number,
    { frameName: string; misses: number; reported: boolean }
  >();

  /** One poll of the window's Browser frames; returns frames that just
   * crashed. Each crash is reported once, until the frame loads a page again
   * (another tab can relaunch the same process without reviving this one). */
  observe(frames: readonly ObservedBrowserFrame[]): string[] {
    const crashed: string[] = [];
    const seen = new Set<number>();
    for (const frame of frames) {
      seen.add(frame.id);
      let state = this.frames.get(frame.id);
      if (!state || state.frameName !== frame.frameName) {
        state = { frameName: frame.frameName, misses: 0, reported: false };
        this.frames.set(frame.id, state);
      }
      if (frame.osProcessId > 0) {
        state.misses = 0;
        continue;
      }
      state.misses += 1;
      if (state.misses >= CONFIRMING_POLLS && !state.reported) {
        state.reported = true;
        crashed.push(frame.frameName);
      }
    }
    for (const id of [...this.frames.keys()]) {
      if (!seen.has(id)) this.frames.delete(id);
    }
    return crashed;
  }

  /** The frame committed a page: a later crash is a new one. */
  committed(id: number): void {
    const state = this.frames.get(id);
    if (!state) return;
    state.misses = 0;
    state.reported = false;
  }

  get size(): number {
    return this.frames.size;
  }
}
