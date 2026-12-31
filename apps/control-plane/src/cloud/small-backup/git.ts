import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";

export function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("backup_inconsistent");
}

export function escapeBytes(bytes: Buffer) {
  return Array.from(bytes, byte => byte >= 32 && byte <= 126 && byte !== 92
    ? String.fromCharCode(byte) : "\\x" + byte.toString(16).padStart(2, "0")).join("");
}

export function paths(bytes: Buffer, invalid?: (bytes: Buffer) => void): string[] {
  if (!bytes.length) return [];
  check(bytes.at(-1) === 0);
  if (isUtf8(bytes)) return bytes.toString().slice(0, -1).split("\0");
  check(invalid);
  const result = [];
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(0, start), field = bytes.subarray(start, end);
    if (isUtf8(field)) result.push(field.toString());
    else invalid(field);
    start = end + 1;
  }
  return result;
}

export function git(root: string, signal?: AbortSignal, index?: string) {
  return (args: string[], input?: Buffer | string) => new Promise<Buffer>((resolve, reject) => {
    signal?.throwIfAborted();
    const child = execFile("git", ["--no-optional-locks", "--no-replace-objects", "-c", "core.hooksPath=/dev/null",
      "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args], {
      cwd: root, signal, killSignal: "SIGKILL", encoding: "buffer", maxBuffer: 32 * 1024 * 1024,
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "",
        GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C", ...(index && { GIT_INDEX_FILE: index }) },
    }, (error, stdout) => error ? reject(new Error("backup_git_failed")) : resolve(stdout));
    child.stdin?.on("error", () => reject(new Error("backup_git_failed")));
    child.stdin?.end(input);
  });
}
export type Git = ReturnType<typeof git>;
