// Loaded first by engine-lifecycle-cases.mjs. ZEROS_FIXTURE_CLOCK names a file with
// two numbers: hours added to the wall clock, and to the time since start.
// The 30 minute approval wait takes 3 s. An engine the desktop starts loads this
// too, without the file, and keeps the real clock.
import { readFileSync } from "node:fs";

const file = process.env.ZEROS_FIXTURE_CLOCK;
delete process.env.ZEROS_FIXTURE_CLOCK;
if (file) {
  const RealDate = globalThis.Date, realTimeout = globalThis.setTimeout;
  const read = () => readFileSync(file, "utf8").split(" ").map(hours => (Number(hours) || 0) * 3_600_000);
  let [offset, uptime = 0] = read();
  setInterval(() => { [offset, uptime = 0] = read(); }, 20).unref();
  const { performance } = globalThis, now = performance.now.bind(performance);
  performance.now = () => now() + uptime;
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [RealDate.now() + offset])); }
    static now() { return RealDate.now() + offset; }
  };
  globalThis.setTimeout = Object.assign(
    (fn, ms, ...args) => realTimeout(fn, ms === 30 * 60_000 ? 3000 : ms, ...args), realTimeout);
}
