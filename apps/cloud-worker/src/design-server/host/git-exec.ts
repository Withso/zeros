import { execFile, execFileSync } from "node:child_process";
import type * as Engine from "@zeros/design-engine/host/git-exec";
import { GitError, type GitErrorCode } from "@zeros/design-engine/git-errors";

type Expected = NonNullable<NonNullable<Parameters<typeof Engine.runGit>[2]>["treatAsExpected"]>[number];
const EXPECTED: Record<Expected, RegExp> = {
  conflict: /\bCONFLICT\b|Automatic merge failed/,
  behind: /\[rejected\][^\n]*\(non-fast-forward\)|Updates were rejected because the tip/,
  ahead: /Your branch is ahead of/,
  "nothing-to-do": /nothing to commit|nothing added to commit|no changes added to commit/,
};

function environment(readOnly: boolean | undefined, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(readOnly ? { GIT_OPTIONAL_LOCKS: "0" } : {}), ...extra };
}

function failure(args: readonly string[], stderr: string, code: GitErrorCode | undefined, cause: unknown): GitError {
  const detail = stderr.trim().split("\n").find(Boolean)?.slice(0, 500);
  return new GitError({ code: code ?? "GIT_COMMAND_FAILED", message: `git ${args[0] ?? ""} failed${detail ? `: ${detail}` : ""}`, cause });
}

export const runGit: typeof Engine.runGit = (cwd, args, opts = {}) => {
  // An empty cwd would run in the worker's own directory instead of the checkout.
  if (!cwd) return Promise.reject(new GitError({ code: "VALIDATION_FAILED", message: `git ${args[0] ?? ""}: refusing to run with an empty cwd` }));
  return new Promise((resolve, reject) => {
    const child = execFile("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd, encoding: "utf8", maxBuffer: opts.maxBufferBytes ?? 16 * 1024 * 1024, env: environment(opts.readOnly, opts.env),
      ...(opts.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {}), ...(opts.signal ? { signal: opts.signal } : {}),
    }, (error, stdout, stderr) => {
      if (!error) { resolve({ stdout, stderr }); return; }
      const expected = opts.treatAsExpected?.find(category => EXPECTED[category].test(`${stdout}\n${stderr}`));
      if (expected) { resolve({ stdout, stderr, expectedError: expected }); return; }
      reject(failure(args, stderr, opts.mapErrorCode?.(stderr), error));
    });
    child.stdin?.end(opts.input ?? undefined);
  });
};

export const runGitProbeSync: typeof Engine.runGitProbeSync = (cwd, _operation, args, options = {}) => {
  if (!cwd) throw new GitError({ code: "VALIDATION_FAILED", message: "Managed Git probe requires a checkout." });
  try {
    return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], env: environment(true),
      timeout: options.timeoutMs ?? 10_000, maxBuffer: options.maxBufferBytes ?? 1024 * 1024,
      ...(options.input !== undefined ? { input: options.input } : {}),
    });
  } catch (error) {
    if (options.expectedExitCodes?.includes((error as { status?: number }).status ?? -1)) return "";
    throw new GitError({ code: "GIT_COMMAND_FAILED", message: `git ${args[0] ?? ""} probe failed.`, cause: error });
  }
};
