// The seven gallery poses read differently from one another, in plush and cog families alike.
import { describe, expect, it } from "vitest";

import { poseAt } from "../avatar-paint";

describe("gallery poses", () => {
  it.each(["clover", "cog"] as const)("gives %s a distinct face and mark for each state", (type) => {
    const needs = poseAt("needs", 1.2, type), thinking = poseAt("thinking", 1, type), done = poseAt("done", 1, type);
    expect(needs.fx).toBe("alert");
    expect(needs.open).toBeGreaterThan(1);
    expect(thinking.fx).toBe("dots");
    expect(thinking.gy).toBeLessThan(-0.5);
    expect(done.fx).toBe("spark");
    expect(done.eye).toBe("happy");
    expect(poseAt("sleeping", 1, type).fx).toBe("z");
    expect(poseAt("failed", 1, type).fx).toBe("sweat");
    expect(poseAt("working", 1, type).scan).not.toBeNull();
    expect(poseAt("idle", 1, type).fx).toBeNull();
  });

  it("loops each state seamlessly", () => {
    for (const state of ["needs", "thinking", "done"] as const) {
      const a = poseAt(state, 0.001, "clover"), b = poseAt(state, { needs: 2.4, thinking: 4, done: 3.2 }[state] + 0.001, "clover");
      expect(b.y).toBeCloseTo(a.y, 5);
      expect(b.gx).toBeCloseTo(a.gx, 5);
    }
  });
});
