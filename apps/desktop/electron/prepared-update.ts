// An update that Squirrel.Mac has unpacked and verified lies in `update.<random>/<App>.app` of
// its own folder. From then on its installer waits for the app to end, for whatever reason, and
// puts the update in. It gives up when the unpacked app is gone by then.

import { spawn } from "node:child_process";
import { readdirSync, renameSync } from "node:fs";
import { join } from "node:path";

function unpacked(folder: string): string[] {
  const inside = (name: string) => { try { return readdirSync(join(folder, name)).filter((app) => app.endsWith(".app")).map((app) => join(folder, name, app)); } catch { return []; } };
  try { return readdirSync(folder).filter((name) => name.startsWith("update.")).flatMap(inside); } catch { return []; }
}

/** Whether an unpacked update is still there. Its folder is a cache that others can empty. */
export function hasPreparedUpdate(folder: string): boolean {
  return unpacked(folder).length > 0;
}

/** Leaves the waiting installer nothing to put in. Renaming is done at once, before the app ends;
 * removing more than a gigabyte isn't waited for. Squirrel clears what a broken removal leaves. */
export function putPreparedUpdateAway(folder: string): boolean {
  const apps = unpacked(folder), away = apps.map((app) => `${app}.unused`);
  apps.forEach((app, index) => renameSync(app, away[index]!));
  if (away.length) spawn("/bin/rm", ["-rf", ...away], { cwd: "/", detached: true, stdio: "ignore" }).on("error", () => { /* Squirrel does it */ }).unref();
  return away.length > 0;
}
