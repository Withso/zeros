import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

function restoreDevNodePath(env: NodeJS.ProcessEnv): void {
  const executable = env.ZEROS_DEV_NODE_EXECUTABLE;
  if (
    !executable ||
    !path.isAbsolute(executable) ||
    /[\0\r\n]/.test(executable) ||
    !/^node(?:\.exe)?$/i.test(path.basename(executable))
  )
    return;
  const directory = path.dirname(executable);
  if (directory.includes(path.delimiter)) return;
  try {
    if (!statSync(executable).isFile()) return;
    accessSync(executable, constants.X_OK);
  } catch {
    return;
  }
  env.PATH = [
    directory,
    ...(env.PATH ?? "")
      .split(path.delimiter)
      .filter((entry) => entry !== directory),
  ].join(path.delimiter);
}

const DELIMITER = "_SHELL_ENV_DELIMITER_";
// The same command and variables as shell-env, which fix-path ran synchronously.
const LOGIN_SHELL_ARGS = ["-ilc", `echo -n "${DELIMITER}"; command env; echo -n "${DELIMITER}"; exit`];
const LOGIN_SHELL_ENV = { DISABLE_AUTO_UPDATE: "true", ZSH_TMUX_AUTOSTARTED: "true", ZSH_TMUX_AUTOSTART: "false" };
const LOGIN_SHELL_TIMEOUT_MS = 10_000;
// CSI, OSC, charset and two-character escape sequences that shell profiles can print.
const ESC = String.fromCharCode(0x1b), BEL = String.fromCharCode(0x07);
const ANSI = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}[()#][0-9A-Za-z]|${ESC}[@-Z\\\\-_]`, "g");

/** The account's login shell, then zsh and bash. Read at call time: the native
 * check replaces os.userInfo's shell with its stub before main runs. */
export function loginShells(): string[] {
  let shell: string | undefined;
  try { shell = os.userInfo().shell ?? undefined; } catch { /* no passwd entry */ }
  shell ||= process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
  return [shell, ...["/bin/zsh", "/bin/bash"].filter((fallback) => fallback !== shell)];
}

function loginShellOutput(shell: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(shell, LOGIN_SHELL_ARGS, { env, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 10 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

// Per-session shell state and names Zeros or its runtime own; the probe sets LOGIN_SHELL_ENV itself.
const SESSION_NAMES = new Set([
  "PATH", "PWD", "OLDPWD", "SHLVL", "TERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "TERM_SESSION_ID",
  "COLORTERM", "COLUMNS", "LINES", "TMUX", "TMUX_PANE", "STY", "WINDOW", "GPG_TTY", "SSH_TTY",
  "SSH_CLIENT", "SSH_CONNECTION", "PS1", "PS2", "PS3", "PS4", "PROMPT", "RPROMPT", "PROMPT_COMMAND",
  ...Object.keys(LOGIN_SHELL_ENV),
]);
const OWNED_PREFIXES = ["_", "ZEROS_", "ELECTRON_"];
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_SHELL_VARIABLES_BYTES = 128 * 1024;

let shellVariables: Record<string, string> = {};

/** Variables the last login-shell read added to the app's environment, for the engine to layer under agent settings. */
export function loginShellVariables(): Record<string, string> {
  return { ...shellVariables };
}

/** `env` output does not delimit values, so a value printed over several lines is dropped rather than guessed. */
export function parseLoginShellVariables(printed: string, inherited: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  let current: string | null = null;
  for (const line of printed.replace(/\n$/, "").split("\n")) {
    const eq = line.indexOf("=");
    const name = eq > 0 ? line.slice(0, eq) : "";
    if (name && !/\s/.test(name)) {
      current = ENV_NAME.test(name) && !(name in inherited) && !SESSION_NAMES.has(name) &&
        !OWNED_PREFIXES.some((prefix) => name.startsWith(prefix)) ? name : null;
      if (current) out[current] = line.slice(eq + 1);
    } else if (current) {
      delete out[current];
      current = null;
    }
  }
  return Buffer.byteLength(JSON.stringify(out)) > MAX_SHELL_VARIABLES_BYTES ? {} : out;
}

/** The first answering login shell's PATH ("" when it printed none) and added variables; throws when no shell answered. */
async function readLoginShellEnv(shells: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ shell: string; path: string; variables: Record<string, string> }> {
  let failure: unknown;
  for (const shell of shells) {
    try {
      const printed = ((await loginShellOutput(shell, env, timeoutMs)).split(DELIMITER)[1] ?? "").replace(ANSI, "");
      const paths = printed.split("\n").filter((entry) => entry.startsWith("PATH="));
      const line = paths.length === 1 ? paths[0] : undefined;
      return { shell, path: line?.slice("PATH=".length) ?? "", variables: parseLoginShellVariables(printed, env) };
    } catch (error) {
      failure = error;
    }
  }
  throw failure ?? new Error("no login shell");
}

type ShellRefresh = { path: string; variables: Record<string, string>; confirmed: boolean };
let refresh: Promise<ShellRefresh> | undefined;

export function loginShellRefresh(): Promise<ShellRefresh> | undefined {
  return refresh;
}

function validFolder(folder: unknown): folder is string {
  return typeof folder === "string" && path.isAbsolute(folder) && !/[\0\r\n:]/.test(folder);
}

function fitsCache(folders: string[]): boolean {
  return folders.length > 0 && Buffer.byteLength(folders.join(path.delimiter)) <= 64 * 1024;
}

async function savedPath(file: string): Promise<string | undefined> {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 256 * 1024) return;
      const folders: unknown = JSON.parse(await handle.readFile("utf8"));
      if (Array.isArray(folders) && folders.every(validFolder) && fitsCache(folders)) return folders.join(path.delimiter);
    } finally {
      await handle.close();
    }
  } catch { /* Missing or damaged cache: wait for the shell. */ }
}

async function savePath(file: string, folders: string[]): Promise<void> {
  const temp = file + "." + randomUUID();
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(temp, JSON.stringify(folders), { mode: 0o600, flag: "wx" });
    await rename(temp, file);
  } catch {
    await unlink(temp).catch(() => {});
  }
}

export async function hydrateShellPath(options: {
  development: boolean;
  cacheDir?: string;
  localDevelopment?: boolean;
  env?: NodeJS.ProcessEnv;
  loadShellPath?: () => void | Promise<void>;
  shells?: readonly string[];
  timeoutMs?: number;
}): Promise<void> {
  const env = options.env ?? process.env;
  const started = performance.now();
  const shells = options.shells ?? loginShells();
  const file = options.cacheDir && shells[0] && !options.loadShellPath && process.platform !== "win32"
    ? path.join(options.cacheDir, createHash("sha256").update(shells[0]).digest("hex") + ".json")
    : undefined;
  // Never feed yesterday's folders back through a profile that extends $PATH.
  const shellEnv: NodeJS.ProcessEnv = { ...env, ...LOGIN_SHELL_ENV };
  if (options.localDevelopment) delete shellEnv.ZEROS_LOCAL_DEVELOPMENT;
  const saved = file ? await savedPath(file) : undefined;
  if (saved) {
    env.PATH = saved;
    if (options.development) restoreDevNodePath(env);
  }
  // The Mac sidecar enables system trust for the engine. Keep the user's
  // inherited choice in both the startup and refresh messages.
  const inherited: Record<string, string> = {};
  if (process.platform === "darwin" && env.NODE_USE_SYSTEM_CA !== undefined) {
    inherited.NODE_USE_SYSTEM_CA = env.NODE_USE_SYSTEM_CA;
  }
  shellVariables = inherited;
  refresh = (async () => {
    let confirmed = false;
    try {
      if (options.loadShellPath) await options.loadShellPath();
      else if (process.platform !== "win32") {
        const read = await readLoginShellEnv(shells, shellEnv, options.timeoutMs ?? LOGIN_SHELL_TIMEOUT_MS);
        confirmed = read.shell === shells[0] && !!read.path;
        if (confirmed || !saved) {
          env.PATH = read.path || ["./node_modules/.bin", "/.nodebrew/current/bin", "/usr/local/bin", env.PATH].join(":");
        }
        shellVariables = { ...read.variables, ...inherited };
        if (file && confirmed) {
          const folders = read.path.split(path.delimiter).filter(validFolder);
          if (fitsCache(folders)) await savePath(file, folders);
        }
      }
    } catch {
      console.warn("[Zeros] login shell PATH unavailable");
    }
    if (options.development) restoreDevNodePath(env);
    console.log(
      `[Zeros] shell PATH hydrated (${(env.PATH ?? "").split(path.delimiter).length} entries) in ${Math.round(performance.now() - started)}ms`,
    );
    return { path: env.PATH ?? "", variables: shellVariables, confirmed };
  })();
  if (!saved) await refresh;
}
