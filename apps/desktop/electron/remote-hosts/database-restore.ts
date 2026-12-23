import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { syncDirectory } from "./controller-identity";

/** The copy prepareMigrationBackup (engine/db/migration-backup.ts) writes before it migrates `<name>.db`. */
const COPY = /^([A-Za-z0-9_-]+\.db)\.pre-migration-v\d+-([0-9A-Za-z]+)\.bak$/;
const HEADER = "SQLite format 3\0";

export const isMigrationCopy = (name: string) => COPY.test(name);
export const migratedDatabase = (copy: string) => COPY.exec(copy)?.[1];

/**
 * Writes each database back from the first copy a failed version made of it. Nothing may have it open. The file itself
 * stays, since the update's record names it. The copies go last, so an interrupted run is done again from the start.
 */
export function restoreDatabases(folder: string, copies: readonly string[]): void {
  const sorted = copies.map(name => ({ name, database: migratedDatabase(name)!, made: COPY.exec(name)![2]! })).sort((a, b) => a.made.localeCompare(b.made));
  for (const database of new Set(sorted.map(copy => copy.database))) {
    const own = sorted.filter(copy => copy.database === database);
    // Changes of the failed version that SQLite had not folded in yet would be applied to the old content.
    for (const suffix of ["-wal", "-shm", "-journal"]) remove(join(folder, database + suffix));
    write(join(folder, own[0]!.name), join(folder, database));
    for (const { name } of own.reverse()) remove(join(folder, name));
  }
  if (process.platform !== "win32") syncDirectory(folder);
}

function remove(file: string) {
  try { unlinkSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

function write(from: string, to: string) {
  const source = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const target = openSync(to, constants.O_RDWR | constants.O_NOFOLLOW);
    try {
      if (!fstatSync(source).isFile() || !fstatSync(target).isFile()) throw new Error("Not a database file");
      const chunk = Buffer.allocUnsafe(1024 * 1024);
      let at = 0;
      for (let read; (read = readSync(source, chunk, 0, chunk.length, at)); at += read) {
        if (!at && chunk.toString("latin1", 0, HEADER.length) !== HEADER) throw new Error("Not a database copy");
        for (let done = 0; done < read;) done += writeSync(target, chunk, done, read - done, at + done);
      }
      if (!at) throw new Error("Empty database copy");
      ftruncateSync(target, at);
      fsyncSync(target);
    } finally { closeSync(target); }
  } finally { closeSync(source); }
}
