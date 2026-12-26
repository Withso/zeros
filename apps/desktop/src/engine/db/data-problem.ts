import { statfsSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { DATA_PROBLEM_MESSAGE, type DataProblem } from "../../../shared/data-problem";
import { UnsupportedDatabaseSchemaError } from "./database";

const NO_SPACE = /^(?:ENOSPC|EDQUOT|SQLITE_FULL)/;
/** SQLite calls a full disk an ordinary I/O error where it only needs a little room beside the database. */
const ROOM_BYTES = 1024 * 1024;
function full(folder: string): boolean {
  try { const { bavail, bsize } = statfsSync(folder); return bavail * bsize < ROOM_BYTES; } catch { return false; }
}
/** A path tells whose Mac it is. */
const nameless = (text: string, home: string) => (home.length > 1 ? text.replaceAll(home, "~") : text)
  .replace(/(?<=^|[\s'"(:])(?:\/(?:Users|home)\/|[A-Za-z]:\\Users\\)[^/\\'")\n]+/g, "~");

/** `folder`: where the data lies. */
export function dataProblemOf(error: unknown, folder: string, home = homedir()): DataProblem {
  const chain: { code?: unknown; name?: unknown; message?: unknown; reason?: unknown }[] = [];
  for (let next: unknown = error; next && typeof next === "object" && chain.length < 5; next = (next as { cause?: unknown }).cause) chain.push(next as never);
  const code = (entry: { code?: unknown }) => typeof entry.code === "string" ? entry.code : "";
  return {
    reason: chain.some(entry => entry instanceof UnsupportedDatabaseSchemaError && entry.newer) ? "newer" : chain.some(entry => NO_SPACE.test(code(entry))) || full(folder) ? "no-space" : "other",
    detail: nameless(chain.length ? chain.map(entry => [code(entry), String(entry.message ?? entry.name ?? "")].filter(Boolean).join(": ")).join("\n") : String(error), home),
  };
}

/** Tells the app before this engine ends. Without an app there is only the log. */
export function sayDataProblem(problem: DataProblem): void {
  const fd = Number(process.env.ZEROS_CONTROL_FD);
  if (Number.isInteger(fd) && fd > 2) try { writeSync(fd, `${JSON.stringify({ type: DATA_PROBLEM_MESSAGE, ...problem })}\n`); } catch { /* The app is gone. */ }
}
