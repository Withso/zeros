import { lstatSync } from "node:fs";
import { dirname } from "node:path";

/** What the file system refused, in words for the owner at this computer. Null for any other failure. */
export function fileProblem(error: unknown): string | null {
  const { code, path, cause } = (error ?? {}) as { code?: unknown; path?: unknown; cause?: unknown };
  if (typeof path !== "string" || typeof code !== "string") return cause ? fileProblem(cause) : null;
  if (code === "ENOSPC" || code === "EDQUOT") return `There is no space left for ${path}.`;
  if (code === "EROFS") return `${path} is on a read-only disk.`;
  if (code === "ENOTDIR" || code === "EEXIST") return `${fileAbove(path)} is a file, and Zeros needs a folder there. Move it away, then try again.`;
  if (code === "EACCES" || code === "EPERM") return `Zeros may not use ${path}. Check its owner and permissions, then try again.`;
  return null;
}

/** The part of `path` that is in the way. */
function fileAbove(path: string): string {
  for (let at = path; at !== dirname(at); at = dirname(at)) {
    try { return lstatSync(at).isDirectory() ? path : at; } catch { /* below the one in the way */ }
  }
  return path;
}
