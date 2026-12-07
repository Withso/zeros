// ──────────────────────────────────────────────────────────
// Renderer boot timeline — one log line per launch
// ──────────────────────────────────────────────────────────
//
// The main process logs the engine's launch milestones (electron/
// launch-timeline.ts). This is the renderer's half: when the window first
// painted, when the sidebar and the active chat's transcript were on screen,
// when that chat could accept a send, and when the engine connected. Each is
// ms since the renderer started. Closed labels only: no paths, ids or text.
//
// The line is reported once, as soon as every milestone has landed, or after
// a bound with whatever landed (a launch that opens on Home has no transcript).

import { logEvent } from "./logging/renderer-log";

export type BootMilestone = "sidebar" | "transcript" | "send-ready" | "engine-connected";

const MILESTONES: readonly BootMilestone[] = ["sidebar", "transcript", "send-ready", "engine-connected"];
export const BOOT_TIMELINE_REPORT_AFTER_MS = 30_000;

export interface BootTimeline {
  /** Record a milestone at its first occurrence. Later calls are ignored. */
  mark(milestone: BootMilestone): void;
  /** Record a milestone at the next painted frame. */
  markPainted(milestone: BootMilestone): void;
}

export function createBootTimeline(options: {
  now?: () => number;
  firstPaint?: () => number | undefined;
  nextFrame?: (callback: () => void) => void;
  schedule?: (callback: () => void, ms: number) => void;
  log?: (line: string) => void;
} = {}): BootTimeline {
  const now = options.now ?? (() => performance.now());
  const firstPaint = options.firstPaint ?? readFirstPaint;
  const nextFrame = options.nextFrame ?? paintedFrame;
  const schedule = options.schedule ?? ((callback, ms) => void setTimeout(callback, ms));
  const log = options.log ?? ((line) => logEvent(line));
  const marks = new Map<BootMilestone, number>();
  const painting = new Set<BootMilestone>();
  let reported = false;
  let bounded = false;

  const report = () => {
    if (reported) return;
    reported = true;
    const paint = firstPaint();
    const parts = [
      ...(paint !== undefined ? [`first-paint=${Math.round(paint)}`] : []),
      ...MILESTONES.filter((name) => marks.has(name)).map((name) => `${name}=${marks.get(name)}`),
    ];
    const missing = MILESTONES.filter((name) => !marks.has(name));
    log(`[Zeros] renderer boot timeline (ms since start): ${parts.join(" ")}${missing.length ? ` missing=${missing.join(",")}` : ""}`);
  };

  const mark = (milestone: BootMilestone) => {
    if (reported || marks.has(milestone)) return;
    marks.set(milestone, Math.round(now()));
    if (!bounded) {
      bounded = true;
      schedule(report, BOOT_TIMELINE_REPORT_AFTER_MS);
    }
    if (MILESTONES.every((name) => marks.has(name))) report();
  };

  return {
    mark,
    markPainted(milestone) {
      if (reported || marks.has(milestone) || painting.has(milestone)) return;
      painting.add(milestone);
      nextFrame(() => mark(milestone));
    },
  };
}

function readFirstPaint(): number | undefined {
  if (typeof performance === "undefined" || typeof performance.getEntriesByType !== "function") return undefined;
  const entries = performance.getEntriesByType("paint");
  return (entries.find((entry) => entry.name === "first-contentful-paint") ?? entries[0])?.startTime;
}

/** The start of the frame after the next one: by then the current DOM has
 * been presented, not merely committed. A single frame callback runs before
 * that frame paints. */
function paintedFrame(callback: () => void): void {
  if (typeof requestAnimationFrame !== "function") {
    callback();
    return;
  }
  requestAnimationFrame(() => requestAnimationFrame(callback));
}

export const bootTimeline = createBootTimeline();
