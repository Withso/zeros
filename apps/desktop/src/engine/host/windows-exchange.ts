import { closeSync, constants, openSync, renameSync } from "node:fs";

const wait = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
function retryHeld(operation: () => void, budget: number, pause: (ms: number) => void) {
  for (let next = 100; ; next = Math.min(1000, next * 2)) {
    try { operation(); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (!budget || !code || !["EBUSY", "EPERM", "EACCES"].includes(code)) throw error;
      const delay = Math.min(next, budget);
      pause(delay);
      budget -= delay;
    }
  }
}

/** Opening without truncation checks whether any process still runs from one of these files. */
export function beforeWindowsExchange(files: string[], patience = 60_000, probe = (file: string) => closeSync(openSync(file, constants.O_WRONLY)), pause = wait) {
  retryHeld(() => files.forEach(file => probe(file)), patience, pause);
}

/** A single rename over the destination, including after a scanner releases it. */
export function replaceOnWindows(from: string, to: string, replace = renameSync, pause = wait) {
  retryHeld(() => replace(from, to), 30_000, pause);
}
