import { closeSync, constants, openSync, readSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { inodeOf, migrationCopy, type RestoreStep } from "../../src/engine/host/update-record";
import { syncDirectory } from "./controller-identity";

const HEADER = "SQLite format 3\0";

/** What moves back: of each database the first copy a failed version made. Throws before anything changed if one can't be used. */
export function planRestore(folder: string, copies: readonly string[]): RestoreStep[] {
  const first = new Map<string, string>();
  for (const copy of copies.map(name => migrationCopy(name)!).sort((a, b) => a.made.localeCompare(b.made)))
    if (!first.has(copy.database)) first.set(copy.database, copy.name);
  return [...first].map(([database, copy]) => {
    const start = Buffer.alloc(HEADER.length), file = openSync(join(folder, copy), constants.O_RDONLY | constants.O_NOFOLLOW);
    try { readSync(file, start, 0, start.length, 0); } finally { closeSync(file); }
    if (start.toString("latin1") !== HEADER) throw new Error(`${copy} is not a database.`);
    return { database, copy, inode: inodeOf(join(folder, copy), false) };
  });
}

/** Nothing may have a database open. Done again after a kill, it goes on where it stopped. `made`: all copies of the failed version. */
export function moveBack(folder: string, steps: readonly RestoreStep[], made: readonly string[]): void {
  for (const { database, copy, inode } of steps) {
    if (inodeOf(join(folder, database), false) === inode) continue;
    // SQLite would apply what the failed version left there to the old content, and call it sound.
    for (const suffix of ["-wal", "-shm", "-journal"]) remove(join(folder, database + suffix));
    renameSync(join(folder, copy), join(folder, database));
  }
  for (const name of made) if (!steps.some(({ copy }) => copy === name)) remove(join(folder, name));
  if (process.platform !== "win32") syncDirectory(folder);
}

function remove(file: string) {
  try { unlinkSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
