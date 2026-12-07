import { expect, it, vi } from "vitest";
import { BOOT_TIMELINE_REPORT_AFTER_MS, createBootTimeline } from "../observability/boot-timeline";

function timeline(firstPaint: number | null = 120) {
  let clock = 0;
  const lines: string[] = [];
  const timers: Array<() => void> = [];
  const frames: Array<() => void> = [];
  const boot = createBootTimeline({
    now: () => clock,
    firstPaint: () => firstPaint ?? undefined,
    nextFrame: (callback) => frames.push(callback),
    schedule: (callback, ms) => { expect(ms).toBe(BOOT_TIMELINE_REPORT_AFTER_MS); timers.push(callback); },
    log: (line) => lines.push(line),
  });
  return { boot, lines, timers, frames, at: (ms: number) => { clock = ms; } };
}

// Phase 0: every launch logs when the window painted, when the sidebar and the
// chat were on screen, when that chat could send, and when the engine connected.
it("reports one closed-label line once every milestone has landed", () => {
  const t = timeline();
  t.at(300.4); t.boot.mark("sidebar");
  t.at(310); t.boot.markPainted("transcript");
  t.boot.markPainted("transcript");
  expect(t.frames).toHaveLength(1);
  t.at(370); t.frames.shift()!();
  t.at(371); t.boot.mark("send-ready");
  expect(t.lines).toEqual([]);
  t.at(1_450); t.boot.mark("engine-connected");
  expect(t.lines).toEqual([
    "[Zeros] renderer boot timeline (ms since start): first-paint=120 sidebar=300 transcript=370 send-ready=371 engine-connected=1450",
  ]);
  t.boot.mark("engine-connected");
  t.timers.forEach((report) => report());
  expect(t.lines).toHaveLength(1);
});

it("reports what landed when a launch never shows a chat", () => {
  const t = timeline(null);
  t.at(250); t.boot.mark("sidebar");
  t.at(900); t.boot.mark("engine-connected");
  expect(t.timers).toHaveLength(1);
  t.timers[0]!();
  expect(t.lines).toEqual([
    "[Zeros] renderer boot timeline (ms since start): sidebar=250 engine-connected=900 missing=transcript,send-ready",
  ]);
  t.boot.mark("transcript");
  expect(t.lines).toHaveLength(1);
});

it("logs nothing for a renderer that records no milestone", () => {
  const log = vi.fn();
  createBootTimeline({ log, schedule: vi.fn() });
  expect(log).not.toHaveBeenCalled();
});
