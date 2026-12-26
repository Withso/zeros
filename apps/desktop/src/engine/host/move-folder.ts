import { lstatSync, mkdirSync, renameSync, rmdirSync } from "node:fs";

/** What Windows says while another program, such as a virus scanner, has a file in the folder open. */
const HELD = new Set(["EPERM", "EACCES", "EBUSY"]), WAITS = [50, 100, 200, 400, 800, 1600];
const WINDOWS = process.platform === "win32";
const there = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? "";

/** Renames a folder to a name that is free. On Windows it tries for three seconds while something in it is held, then ends with EBUSY. */
export function renamePatiently(from: string, to: string, windows = WINDOWS, rename: (from: string, to: string) => void = renameSync): void {
  for (let n = 0; ; n += 1) {
    try { return rename(from, to); } catch (error) {
      if (!windows || !HELD.has(codeOf(error)) || there(to)) throw error;
      if (n === WAITS.length) throw Object.assign(new Error("Another program uses the folder.", { cause: error }), { code: "EBUSY", path: to });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAITS[n]);
    }
  }
}

/** Puts a finished folder where nothing is yet. Ends with EEXIST where something is, also an empty folder that somebody makes meanwhile. */
export function moveToFreeName(from: string, to: string, windows = WINDOWS, rename: (from: string, to: string) => void = renameSync): void {
  const taken = () => Object.assign(new Error("The name is taken."), { code: "EEXIST", path: to });
  if (windows) {
    // Windows renames onto nothing that is there: the rename itself proves that the name was free.
    if (there(to)) throw taken();
    try { return renamePatiently(from, to, windows, rename); } catch (error) { throw there(to) ? taken() : error; }
  }
  // Elsewhere it replaces an empty folder without a word: making it first proves that.
  mkdirSync(to);
  try { rename(from, to); } catch (error) {
    try { rmdirSync(to); } catch { /* somebody put something into it */ }
    throw codeOf(error) === "ENOTEMPTY" ? taken() : error;
  }
}
