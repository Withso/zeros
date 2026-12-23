// Nobody without root can give a folder an exact size here. So the host looks often, and ends the space that takes too much.
import { execFile } from "node:child_process";
import { statfsSync } from "node:fs";
import { promisify } from "node:util";
import { freeze } from "./groups.mjs";

export const free = path => { const { bavail, bsize } = statfsSync(path); return bavail * bsize; };
/** What a space's own folders and its checkout hold on the disk. Counted only, never opened. */
export async function used({ home, temp, checkout }) {
  const { stdout } = await promisify(execFile)("/usr/bin/du", ["-skx", "--", home, temp, checkout], { timeout: 60_000, maxBuffer: 1024 * 1024 }).catch(error => ({ stdout: error.stdout ?? "" }));
  return stdout.split("\n").reduce((sum, line) => sum + (Number(line.split("\t")[0]) || 0), 0) * 1024;
}

/**
 * `each`: the most one space may hold. `stay`: what must stay free. Looks ten times a second, and counts folders every
 * half minute or when 1 GB went. `ended` hears which space it ended, and why. Its files stay: they are that person's work.
 */
export function watchDisk(path, spaces, { each, stay, ended, step = 2 ** 30, still = 64 * 2 ** 20, look = 100, count = 30_000 }) {
  let counted = { at: Date.now(), free: free(path) }, busy = false, reported = false;
  const before = new Map();
  const act = async () => {
    const now = free(path), low = now < stay, gone = counted.free - now;
    // The files of an ended space keep the disk full. That alone is no reason to end another one: only who still writes.
    if (low ? reported && gone < still : Date.now() - counted.at < count && gone < step) return;
    reported = low;
    const open = [...spaces];
    if (low) for (const space of open) freeze(space.group, true);
    const sizes = await Promise.all(open.map(async space => [space, await used(space)])), grown = ([space, size]) => size - (before.get(space) ?? 0);
    counted = { at: Date.now(), free: free(path) };
    const over = sizes.filter(([, size]) => size > each).map(([space]) => space);
    if (low && !over.length) over.push(...sizes.filter(row => grown(row) >= still).sort((a, b) => grown(b) - grown(a)).slice(0, 1).map(([space]) => space));
    for (const [space, size] of sizes) before.set(space, size);
    for (const space of over) { spaces.delete(space); before.delete(space); await space.end(); }
    if (low) for (const space of open) if (!over.includes(space)) freeze(space.group, false);
    for (const space of over) ended(space, low ? "disk-full" : "too-large");
  };
  const timer = setInterval(() => { if (busy) return; busy = true; void act().finally(() => { busy = false; }); }, look);
  return { stop: () => clearInterval(timer) };
}
