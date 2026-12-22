import { describe, expect, it } from "vitest";
import { DirectoryAge, type SavedAge } from "../directory-age";

const HOUR = 3_600_000, LIMIT = 24 * HOUR;
/** A computer with a wall clock and one that only counts while it is awake. */
function computer(start = 1_800_000_000_000) {
  let wall = start, awake = 5_000;
  const clock = { wall: () => wall, awake: () => awake };
  return {
    clock,
    run(ms: number) { wall += ms; awake += ms; },
    sleep(ms: number) { wall += ms; },
    setClock(by: number) { wall += by; },
    /** A new process, perhaps after a reboot, continues from what was saved. */
    restart(saved: SavedAge, off = 0, reboot = true) { wall += off; if (reboot) awake = 1_000; else awake += off; return new DirectoryAge(clock, saved); },
  };
}

describe("a directory's age", () => {
  it("starts at nothing when the host is answered, and ends at its limit", () => {
    const at = computer(), age = new DirectoryAge(at.clock);
    at.run(LIMIT - 1);
    expect(age.within(LIMIT)).toBe(true);
    at.run(1);
    expect(age.within(LIMIT)).toBe(false);
    age.renew();
    expect(age.within(LIMIT)).toBe(true);
  });

  it("counts the time the computer slept, from its first check after waking", () => {
    const at = computer(), age = new DirectoryAge(at.clock);
    at.run(HOUR);
    at.sleep(LIMIT);
    expect(age.within(LIMIT)).toBe(false);
  });

  it("is no younger after the clock is set back, however often", () => {
    const at = computer(), age = new DirectoryAge(at.clock);
    for (let hour = 0; hour < 24; hour++) {
      at.run(HOUR);
      age.now();
      at.setClock(-HOUR);
      expect(age.now()).toBe((hour + 1) * HOUR);
    }
    expect(age.within(LIMIT)).toBe(false);
  });

  it("counts the time since the last look when the clock was set back in between", () => {
    const at = computer(), age = new DirectoryAge(at.clock);
    at.run(5 * HOUR);
    at.setClock(-5 * HOUR);
    expect(age.now()).toBe(5 * HOUR);
  });

  it("still counts a sleep that follows a clock set back", () => {
    const at = computer(), age = new DirectoryAge(at.clock);
    at.setClock(-72 * HOUR);
    age.now();
    at.sleep(LIMIT);
    expect(age.within(LIMIT)).toBe(false);
  });

  it("carries on across a restart, counting the time it was off", () => {
    const at = computer(), age = new DirectoryAge(at.clock);
    at.run(2 * HOUR);
    const again = at.restart(age.save(), 3 * HOUR);
    expect(again.now()).toBe(5 * HOUR);
    at.run(HOUR);
    expect(again.now()).toBe(6 * HOUR);
    expect(at.restart(again.save(), LIMIT).within(LIMIT)).toBe(false);
  });

  it("counts from the last save when it stopped without another", () => {
    const at = computer(), age = new DirectoryAge(at.clock);
    const saved = age.save();
    at.run(10 * HOUR);
    expect(at.restart(saved).now()).toBe(10 * HOUR);
  });

  it("is over when the clock went back while it was off, until the host is answered again", () => {
    const at = computer(), age = new DirectoryAge(at.clock);
    at.run(HOUR);
    const again = at.restart(age.save(), -2 * HOUR);
    expect(again.now()).toBe(Infinity);
    expect(again.within(LIMIT)).toBe(false);
    expect(again.within(null)).toBe(true);
    expect(at.restart(again.save()).within(LIMIT)).toBe(false);
    again.renew();
    expect(again.now()).toBe(0);
  });

  it("allows for a clock corrected by a moment while it was off", () => {
    const at = computer(), age = new DirectoryAge(at.clock);
    at.run(HOUR);
    expect(at.restart(age.save(), -90_000).now()).toBe(HOUR);
  });

  it("has no limit on a personal machine", () => {
    const at = computer(), age = new DirectoryAge(at.clock);
    at.sleep(400 * LIMIT);
    expect(age.within(null)).toBe(true);
  });

  it.each([{}, null, { ageMs: -1, at: 1 }, { ageMs: 1.5, at: 1 }, { ageMs: "0", at: 1 }])("is over when what was saved cannot be read: %j", saved => {
    const at = computer();
    expect(new DirectoryAge(at.clock, saved as never).within(LIMIT)).toBe(false);
  });
});
