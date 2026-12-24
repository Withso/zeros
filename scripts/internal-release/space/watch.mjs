// What the kernel gives to everybody together and limits for nobody: the disk, its number of files, and memory it counts for
// no group. A host without root can only look, often, and end the space that takes too much. One person's space must never
// end another's, so nobody is ended for what the counts don't explain, unless it goes on.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { freeze, kill } from "./groups.mjs";

const MB = 2 ** 20, GB = 2 ** 30, COUNT = join(dirname(fileURLToPath(import.meta.url)), "count.py");
/** What the kernel keeps for one file lock. No group is charged for it. */
const LOCK = 224;
const NOTHING = { bytes: 0, files: 0, memory: 0, unknown: true };
const total = () => Number(/^MemTotal:\s+(\d+) kB$/m.exec(readFileSync("/proc/meminfo", "utf8"))[1]) * 1024;

export const free = path => { const { bavail, bsize } = statfsSync(path); return bavail * bsize; };
/** Null where the file system names no number, such as Btrfs. */
export const freeFiles = path => { const { ffree, files } = statfsSync(path); return files ? ffree : null; };
export const freeMemory = () => Number(/^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync("/proc/meminfo", "utf8"))[1]) * 1024;

/** Memory of a group that the kernel can't take back by itself. */
function charged(group) {
  try { return [...readFileSync(join(group, "memory.stat"), "utf8").matchAll(/^(?:anon|shmem|slab_unreclaimable|kernel_stack|pagetables|sock) (\d+)$/gm)].reduce((sum, [, bytes]) => sum + Number(bytes), 0); } catch { return 0; }
}

/** What one space holds now. A folder closed to everybody is opened for the count, and for that the space has to stand still. */
export async function used({ home, temp, checkout, group }, { frozen = false, seconds = 10, thaw = () => freeze(group, false) } = {}) {
  const ask = async still => JSON.parse((await promisify(execFile)("/usr/bin/python3", ["-I", "-S", COUNT, group, String(seconds), still ? "frozen" : "-", ...[home, temp, checkout].filter(existsSync)],
    { timeout: (seconds + 5) * 1000, killSignal: "SIGKILL" })).stdout);
  try {
    let row = await ask(frozen);
    if (row.closed && !frozen) {
      freeze(group, true);
      try { row = await ask(true); } finally { thaw(); }
    }
    return { bytes: row.bytes, files: row.files, memory: row.locks * LOCK + charged(group), unknown: row.unknown };
  } catch { return NOTHING; }
}

/**
 * Whom to end when something runs low. `rows`: each space with what it holds and what it held `before`, if that is known.
 * `fell` since then, `rate` a second; `alone` a second while every space stood still. `again`: the last look explained nothing either.
 * Null when somebody outside the spaces takes it.
 */
export function whom(name, rows, { fell, rate, alone, again, most }) {
  const grown = row => row.before ? row.now[name] - row.before[name] : 0, first = (list, by) => [...list].sort((a, b) => by(b) - by(a)).slice(0, 1);
  const over = rows.filter(row => row.now[name] > most);
  if (over.length) return over;
  const growing = rows.filter(row => grown(row) > 0);
  if (growing.length && growing.reduce((sum, row) => sum + grown(row), 0) >= fell / 2) return first(growing, grown);
  if (alone >= rate / 2) return null;
  if (!again) return [];
  const hidden = rows.filter(row => row.now.unknown || !row.before);
  return first(hidden.length ? hidden : rows, row => row.now[name]);
}

const WHY = { bytes: ["disk-full", "too-large"], files: ["disk-full", "too-many-files"], memory: ["memory-full", "memory-full"] };

/**
 * `each`: the most one space may hold. `stay`: what must stay free. It looks ten times a second, and counts every half minute
 * or when 1 GB went. `ended` hears which space it ended, and why. Its files stay: they are that person's work.
 */
export function watchComputer(path, spaces, { each = {}, stay = {}, ended, look = 100, count = 30_000, step = GB, notable = { bytes: 64 * MB, files: 5_000, memory: 32 * MB } }) {
  const most = { bytes: 20 * GB, files: 2_000_000, memory: Infinity, ...each };
  const keep = { bytes: 10 * GB, files: statfsSync(path).files / 20, memory: Math.max(GB / 2, total() / 20), ...stay };
  const left = () => ({ at: Date.now(), bytes: free(path), files: freeFiles(path), memory: freeMemory() }), NAMES = Object.keys(WHY);
  // `round` tells a slow count that a newer one has taken its place.
  let last = left(), round = 0, judging = false, counting = false, stopped = false;
  const before = new Map(), low = new Set(), unexplained = new Set();

  async function end(which, why) {
    for (const space of which) { spaces.delete(space); before.delete(space); }
    await Promise.all(which.map(async space => { await space.end(); ended(space, why); }));
  }
  async function judge(name, now) {
    const open = [...spaces];
    let chosen = [];
    round++;
    for (const space of open) freeze(space.group, true);
    try {
      const paused = left();
      const rows = await Promise.all(open.map(async space => ({ space, before: before.get(space), now: await used(space, { frozen: true }) })));
      if (Date.now() - paused.at < 250) await sleep(250);
      const then = left(), rate = (from, to) => (from[name] - to[name]) / Math.max(0.1, (to.at - from.at) / 1000);
      const found = whom(name, rows, { fell: last[name] - now[name], rate: rate(last, now), alone: rate(paused, then), again: unexplained.has(name), most: most[name] });
      chosen = found ?? [];
      if (chosen.length) unexplained.delete(name); else if (found) unexplained.add(name);
      for (const row of rows) before.set(row.space, row.now);
      // Before the others go on, so that it takes nothing more. How long it needs to go is not their matter.
      for (const row of chosen) kill(row.space.group);
    } finally { for (const space of open) freeze(space.group, false); }
    await end(chosen.map(row => row.space), WHY[name][0]);
    last = left();
  }
  async function countAll() {
    const now = left(), own = ++round, open = [...spaces], rows = await Promise.all(open.map(async space => [space, await used(space, { thaw: () => { if (!judging) freeze(space.group, false); } })]));
    if (own !== round) return;
    last = now;
    for (const [space, row] of rows) {
      if (!spaces.has(space)) continue;
      before.set(space, row);
      const name = NAMES.find(name => row[name] > most[name]);
      if (name) await end([space], WHY[name][1]);
    }
  }
  const timer = setInterval(() => {
    if (judging || stopped) return;
    const now = left();
    for (const name of NAMES) {
      if (now[name] === null) continue;
      if (now[name] >= keep[name]) { low.delete(name); unexplained.delete(name); continue; }
      // What an ended space left keeps the disk full. That alone is no reason to end another one: only who still takes.
      if (!spaces.size || (low.has(name) && last[name] - now[name] < notable[name])) continue;
      low.add(name);
      judging = true;
      void judge(name, now).catch(() => {}).finally(() => { judging = false; });
      return;
    }
    if (counting || !spaces.size || (now.at - last.at < count && last.bytes - now.bytes < step && [...spaces].every(space => before.has(space)))) return;
    counting = true;
    void countAll().catch(() => {}).finally(() => { counting = false; });
  }, look);
  return { stop: () => { stopped = true; clearInterval(timer); } };
}
