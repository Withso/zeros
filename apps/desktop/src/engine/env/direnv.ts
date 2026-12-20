import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Long enough for a cached nix or language-manager .envrc; a stuck one must not hold a start forever. */
const DIRENV_TIMEOUT_MS = 30_000;
const EXIT_GRACE_MS = 250;
const MAX_STDOUT_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const RC_NAMES = [".envrc", ".env"] as const;

export type DirenvResult =
  | { kind: "none" }
  /** Values are direnv's JSON diff: a string sets the variable, null unsets it. */
  | { kind: "loaded"; changes: Record<string, string | null> }
  | { kind: "blocked" };

export const DIRENV_BLOCKED_NOTICE =
  "direnv: .envrc is blocked, so its values were not loaded. Run `direnv allow` to load them.";

function hasRcFile(cwd: string): boolean {
  let dir = path.resolve(cwd);
  for (;;) {
    if (RC_NAMES.some((name) => fs.existsSync(path.join(dir, name)))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function findDirenv(env: Readonly<Record<string, string>>): string | null {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, "direnv");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* not here */
    }
  }
  return null;
}

function parseChanges(stdout: string): Record<string, string | null> | null {
  if (!stdout.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const changes: Record<string, string | null> = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (!name || /[=\0]/.test(name)) continue;
    if (value === null || typeof value === "string") changes[name] = value;
  }
  return changes;
}

/** Ask direnv for the workspace's environment, as its shell hook would at a
 *  prompt. direnv itself enforces its allow list: a blocked or denied .envrc
 *  contributes nothing, and Zeros never runs `direnv allow`. */
export async function loadDirenv(
  cwd: string,
  env: Readonly<Record<string, string>>,
  options: { timeoutMs?: number } = {},
): Promise<DirenvResult> {
  if (process.platform === "win32" || !hasRcFile(cwd)) return { kind: "none" };
  const direnv = findDirenv(env);
  if (!direnv) return { kind: "none" };
  const timeoutMs = options.timeoutMs ?? DIRENV_TIMEOUT_MS;
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let overflow = false;
    let settled = false;
    const child = spawn(direnv, ["export", "json"], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      // .envrc may start helpers that keep our pipes open; reap the whole group.
      detached: true,
    });
    const settle = (result: DirenvResult, reason?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already exited */
      }
      if (reason) console.warn(`[direnv] ${cwd}: ${reason}`);
      resolve(result);
    };
    const timer = setTimeout(
      () => settle({ kind: "none" }, `direnv export timed out after ${timeoutMs}ms`),
      timeoutMs,
    );
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (overflow) return;
      stdout += chunk;
      if (Buffer.byteLength(stdout, "utf8") > MAX_STDOUT_BYTES) {
        overflow = true;
        stdout = "";
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (Buffer.byteLength(stderr, "utf8") < MAX_STDERR_BYTES) stderr += chunk;
    });
    const finish = (code: number | null) => {
      if (settled) return;
      // eslint-disable-next-line no-control-regex
      const log = stderr.replace(/\u001b\[[0-9;]*m/g, "");
      if (/\bis blocked\b/.test(log)) {
        settle({ kind: "blocked" });
        return;
      }
      const changes = overflow ? null : parseChanges(stdout);
      if (!changes) {
        settle({ kind: "none" }, `direnv export failed (exit ${code ?? "signal"})`);
        return;
      }
      // Like the shell hook, keep what a failing .envrc exported before it stopped.
      settle({ kind: "loaded", changes }, code === 0 ? undefined : `.envrc exited with ${code}`);
    };
    child.on("error", (error) => settle({ kind: "none" }, error.message));
    // A helper the .envrc left running can hold our pipes open; don't wait on it after direnv exits.
    child.on("exit", (code) => {
      setTimeout(() => finish(code), EXIT_GRACE_MS).unref?.();
    });
    child.on("close", (code) => finish(code));
  });
}

/** Apply direnv's diff. Names in `keep` were chosen explicitly and win over the .envrc. */
export function applyDirenvChanges(
  env: Readonly<Record<string, string>>,
  changes: Readonly<Record<string, string | null>>,
  keep: ReadonlySet<string> = new Set(),
): Record<string, string> {
  const out = { ...env };
  for (const [name, value] of Object.entries(changes)) {
    if (keep.has(name)) continue;
    if (value === null) delete out[name];
    else out[name] = value;
  }
  return out;
}
