// The six gallery poses read differently from one another, in plush and cog families alike.
import { describe, expect, it } from "vitest";

import { poseAt } from "../avatar-paint";

describe("gallery poses", () => {
  it.each(["clover", "cog"] as const)("gives %s a distinct face and mark for each state", (type) => {
    const thinking = poseAt("thinking", 1, type), done = poseAt("done", 1, type);
    expect(thinking.fx).toBe("dots");
    expect(thinking.gy).toBeLessThan(-0.5);
    expect(done.fx).toBe("spark");
    expect(done.eye).toBe("happy");
    expect(poseAt("sleeping", 1, type).fx).toBe("z");
    expect(poseAt("failed", 1, type).fx).toBe("sweat");
    expect(poseAt("working", 1, type).scan).not.toBeNull();
    expect(poseAt("idle", 1, type).fx).toBeNull();
  });

  it("never raises an alert: New Bot has no needs-you state", () => {
    for (const state of ["idle", "working", "thinking", "sleeping", "done", "failed"] as const) {
      for (let t = 0; t < 8; t += 0.1) for (const type of ["clover", "cog"] as const) expect(poseAt(state, t, type).fx).not.toBe("alert");
    }
  });

  it("loops each state seamlessly", () => {
    for (const state of ["thinking", "done"] as const) {
      const a = poseAt(state, 0.001, "clover"), b = poseAt(state, { thinking: 4, done: 3.2 }[state] + 0.001, "clover");
      expect(b.y).toBeCloseTo(a.y, 5);
      expect(b.gx).toBeCloseTo(a.gx, 5);
    }
  });
});
