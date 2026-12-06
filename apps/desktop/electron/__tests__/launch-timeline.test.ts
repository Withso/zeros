import { describe, expect, it } from "vitest";
import { createLaunchTimeline } from "../launch-timeline";

describe("launch timeline", () => {
  it("reports the first engine start once, in order, from process start", () => {
    let clock = 0;
    const lines: string[] = [];
    const timeline = createLaunchTimeline(() => clock, (line) => lines.push(line));
    clock = 120.4; timeline.mark("spawn-requested");
    clock = 310; timeline.mark("prerequisites");
    clock = 330; timeline.mark("child-started");
    clock = 900; timeline.mark("engine-ready");
    clock = 905; timeline.mark("engine-ready");
    expect(lines).toEqual([]);
    clock = 1_120.6; timeline.mark("verified");
    expect(lines).toEqual([
      "[Zeros] launch timeline (ms since start): spawn-requested=120 prerequisites=310 child-started=330 engine-ready=900 verified=1121",
    ]);
  });

  it("ignores later respawns", () => {
    const lines: string[] = [];
    const timeline = createLaunchTimeline(() => 1, (line) => lines.push(line));
    timeline.mark("verified");
    timeline.mark("spawn-requested");
    timeline.mark("verified");
    expect(lines).toHaveLength(1);
  });
});
