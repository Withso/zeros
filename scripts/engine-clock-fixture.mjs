// Loaded first by engine-lifecycle-cases.mjs. ZEROS_FIXTURE_CLOCK names a file with
// hours added to wall time and uptime. An optional third field shortens
// 30-minute timers only while testing the approval wait. The later clock
// jumps exercise a quiet turn with its normal inactivity deadline.
import { readFileSync } from "node:fs";

const file = process.env.ZEROS_FIXTURE_CLOCK;
delete process.env.ZEROS_FIXTURE_CLOCK;
if (file) {
  const RealDate = globalThis.Date, realTimeout = globalThis.setTimeout;
  const read = () => {
    const [wall, up = 0, shortTimeout] = readFileSync(file, "utf8").split(" ").map(Number);
    return { offset: wall * 3_600_000, uptime: up * 3_600_000, shortTimeout };
  };
  let clock = read();
  setInterval(() => { clock = read(); }, 20).unref();
  const { performance } = globalThis, now = performance.now.bind(performance);
  performance.now = () => now() + clock.uptime;
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [RealDate.now() + clock.offset])); }
    static now() { return RealDate.now() + clock.offset; }
  };
  globalThis.setTimeout = Object.assign(
    (fn, ms, ...args) => realTimeout(fn, ms === 30 * 60_000 && clock.shortTimeout ? clock.shortTimeout : ms, ...args), realTimeout);
}
