// The app's own side runs only on macOS today. On Windows a folder can't be
// synced and every mode reads as open to others, whatever its access list
// says. A test there answers both for its own made-up peer folder and leaves
// the app's checks as they are.
import type * as Fs from "node:fs";

const WINDOWS = process.platform === "win32";
/** Linux and macOS can stand in for Windows, so that a fault shows before a Windows computer is asked. */
const IMITATED = !WINDOWS && process.env.ZEROS_TEST_PORTABLE_PEER === "1";
/** The made-up home itself, where the peer's folder is made, and that folder with all in it. */
const inPeer = (file: Fs.PathLike) => /[\\/]\.zr-[^\\/]+(?:[\\/]peer(?:[\\/].*)?)?$/.test(String(file));

export function portableFs(fs: typeof Fs): typeof Fs {
  if (!WINDOWS && !IMITATED) return fs;
  const opened = new Map<number, string>();
  const openSync = ((file: Fs.PathLike, ...rest: [Fs.OpenMode, Fs.Mode?]) => {
    const fd = fs.openSync(file, ...rest);
    if (inPeer(file)) opened.set(fd, String(file)); else opened.delete(fd);
    return fd;
  }) as typeof fs.openSync;
  const closeSync = (fd: number) => { opened.delete(fd); fs.closeSync(fd); };
  const windowsSync = (fd: number) => {
    if (IMITATED && opened.has(fd) && fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error("EPERM: operation not permitted, fsync"), { code: "EPERM" });
    fs.fsyncSync(fd);
  };
  const fsyncSync = (fd: number) => {
    try { windowsSync(fd); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EPERM" || !opened.has(fd) || !fs.fstatSync(fd).isDirectory()) throw error; }
  };
  const lstatSync = ((file: Fs.PathLike, options?: Fs.StatSyncOptions) => {
    const stat = fs.lstatSync(file, options as never) as Fs.Stats | Fs.BigIntStats | undefined;
    if (!stat || !stat.isDirectory() || !inPeer(file)) return stat;
    if (IMITATED) { if (typeof stat.mode === "bigint") stat.mode |= 0o066n; else (stat as Fs.Stats).mode |= 0o066; }
    if (typeof stat.mode === "bigint") stat.mode = stat.mode & ~0o077n; else (stat as Fs.Stats).mode &= ~0o077;
    return stat;
  }) as typeof fs.lstatSync;
  const changed = { openSync, closeSync, fsyncSync, lstatSync };
  return { ...fs, ...changed, default: { ...(fs as unknown as { default: object }).default, ...changed } } as unknown as typeof Fs;
}
