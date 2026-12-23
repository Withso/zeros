import { basename, dirname } from "node:path";

/** The folder of installed versions this program runs from, and its own version. */
export interface Installation { root: string; version: number }

/** Null for a build that no updater manages. */
export function runningInstallation(dir = __dirname): Installation | null {
  const version = /^build-([1-9]\d*)$/.exec(basename(dir))?.[1];
  return version ? { root: dirname(dir), version: Number(version) } : null;
}
