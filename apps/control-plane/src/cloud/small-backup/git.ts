import { execFile } from "node:child_process";

export function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("backup_inconsistent");
}

export function paths(bytes: Buffer): string[] {
  if (!bytes.length) return [];
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  check(text.endsWith("\0"));
  return text.slice(0, -1).split("\0");
}

export function git(root: string, signal?: AbortSignal) {
  return (args: string[], input?: Buffer | string) => new Promise<Buffer>((resolve, reject) => {
    signal?.throwIfAborted();
    const child = execFile("git", ["--no-optional-locks", "--no-replace-objects", "-c", "core.hooksPath=/dev/null",
      "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args], {
      cwd: root, signal, killSignal: "SIGKILL", encoding: "buffer", maxBuffer: 32 * 1024 * 1024,
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "",
        GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C" },
    }, (error, stdout) => error ? reject(new Error("backup_git_failed")) : resolve(stdout));
    child.stdin?.on("error", () => reject(new Error("backup_git_failed")));
    child.stdin?.end(input);
  });
}
export type Git = ReturnType<typeof git>;
