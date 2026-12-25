import { app } from "electron";
import { lstatSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

let held: boolean | undefined;

/** Requests Electron's single-instance lock for the current userData once per
 *  process. Every failed request notifies the holder again (one more
 *  `second-instance`), and a later request can succeed after the holder quits,
 *  so profile selection and deep-link routing must share one answer. */
export function holdSingleInstanceLock(): boolean {
  held ??= app.requestSingleInstanceLock();
  return held;
}

/** Whether the lock was refused because the disk is full. Chromium can't write it then, and its answer is the same as when
 *  another Zeros holds it. */
export function lockNeedsSpace(): boolean {
  const folder = app.getPath("userData");
  try {
    lstatSync(join(folder, "SingletonLock"));
    return false;
  } catch { /* Nobody holds it. */ }
  const probe = join(folder, `.space-${process.pid}`);
  try {
    writeFileSync(probe, Buffer.alloc(4096));
    return false;
  } catch (error) {
    return ["ENOSPC", "EDQUOT"].includes((error as NodeJS.ErrnoException).code ?? "");
  } finally {
    rmSync(probe, { force: true });
  }
}
