// Crashed Browser preview frames. A cross-site frame runs in its own renderer
// process; when that process dies Electron emits nothing (`render-process-gone`
// is for the window's own document only). Electron 45 marks every frame of the
// dead process disposed: the WebFrameMain stays in its parent's `frames`, keeps
// its `frameTreeNodeId` and reports `isDestroyed()`, and every other read
// (name, url, osProcessId, parent) throws. A frame that navigates or is removed
// never shows up like that (the old document stays live until the new one
// commits; a removed iframe leaves `frames`), and a hidden tab's frame keeps its
// process. So a still-listed, destroyed Browser frame that last showed a web
// page crashed. A frame in the window's own process dies with the window, whose
// `frames` then throws, so it is never reported here.

const CONFIRMING_POLLS = 2;

export type ObservedFrameState =
  /** Live, showing an http(s) page. */
  | "web"
  /** Live, showing anything else (about:blank, an error page). */
  | "other"
  /** Still in the frame tree, but its renderer process is gone. */
  | "gone";

export interface ObservedBrowserFrame {
  /** Chromium's frame tree id: stable for the iframe element's lifetime. */
  id: number;
  /** The pinned Browser frame name; null when it can't be read (a gone frame)
   * or the frame is no Browser frame. */
  frameName: string | null;
  state: ObservedFrameState;
}

interface TrackedFrame {
  frameName: string;
  web: boolean;
  misses: number;
  reported: boolean;
}

export class FrameCrashWatch {
  private readonly frames = new Map<number, TrackedFrame>();

  /** One poll of the main frame's child frames; returns the names of Browser
   * frames that just crashed. Each crash is reported once, until the frame is
   * live again (Reload, or another address). */
  observe(frames: readonly ObservedBrowserFrame[]): string[] {
    const crashed: string[] = [];
    const seen = new Set<number>();
    for (const frame of frames) {
      if (frame.state !== "gone") {
        if (frame.frameName === null) continue;
        seen.add(frame.id);
        this.live(frame.id, frame.frameName, frame.state === "web");
        continue;
      }
      const tracked = this.frames.get(frame.id);
      if (!tracked) continue;
      seen.add(frame.id);
      if (!tracked.web || tracked.reported) continue;
      tracked.misses += 1;
      if (tracked.misses >= CONFIRMING_POLLS) {
        tracked.reported = true;
        crashed.push(tracked.frameName);
      }
    }
    for (const id of [...this.frames.keys()]) {
      if (!seen.has(id)) this.frames.delete(id);
    }
    return crashed;
  }

  /** The frame committed a page: remember what it shows, so a crash before the
   * next poll is still known to be a web page's. */
  committed(id: number, frameName: string, web: boolean): void {
    this.live(id, frameName, web);
  }

  get size(): number {
    return this.frames.size;
  }

  private live(id: number, frameName: string, web: boolean): void {
    this.frames.set(id, { frameName, web, misses: 0, reported: false });
  }
}
