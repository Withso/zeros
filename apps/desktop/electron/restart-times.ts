// How long a restart for an update took, as one line in the log of the version that came out of it.

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface Restart { readonly from: string; readonly pressed: number; readonly ended: number }
const FILE = "restart.json";
/** An older note is of a restart that never came to an end. */
const LATEST_MS = 10 * 60_000;

export function noteRestart(folder: string, restart: Restart): void {
  try { writeFileSync(join(folder, FILE), JSON.stringify(restart)); } catch { /* then that line is missing */ }
}

/** To be read once the new window exists. Null when the app wasn't restarted for an update. */
export function readRestart(folder: string, version: string, now = Date.now()): string | null {
  const file = join(folder, FILE);
  try {
    const { from, pressed, ended } = JSON.parse(readFileSync(file, "utf8")) as Restart;
    rmSync(file, { force: true });
    if (typeof from !== "string" || !(pressed <= ended && ended <= now && now - pressed < LATEST_MS)) return null;
    const after = (time: number) => `${((time - pressed) / 1000).toFixed(1)} s`;
    return `${from === version ? `restarted, but it is still ${version}` : `updated from ${from} to ${version}`}: after the press ${after(ended)} until the old app ended and ${after(now)} until the new window`;
  } catch {
    return null;
  }
}
