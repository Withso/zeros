import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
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

/** The first answering login shell's PATH ("" when it printed none); throws when no shell answered. */
async function readLoginShellPath(shells: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string> {
  let failure: unknown;
  for (const shell of shells) {
    try {
      const printed = (await loginShellOutput(shell, env, timeoutMs)).split(DELIMITER)[1] ?? "";
      const line = printed.replace(ANSI, "").split("\n").find((entry) => entry.startsWith("PATH="));
      return line?.slice("PATH=".length) ?? "";
    } catch (error) {
      failure = error;
    }
  }
  throw failure ?? new Error("no login shell");
}

/** Load user-installed CLIs before the engine inherits the desktop environment.
 * The login shell runs asynchronously, so Electron's main thread keeps serving
 * the window and the other spawn prerequisites while profiles load. */
export async function hydrateShellPath(options: {
  development: boolean;
  localDevelopment?: boolean;
  env?: NodeJS.ProcessEnv;
  loadShellPath?: () => void | Promise<void>;
  shells?: readonly string[];
  timeoutMs?: number;
}): Promise<void> {
  const env = options.env ?? process.env;
  const started = performance.now();
  try {
    if (options.loadShellPath) await options.loadShellPath();
    else if (process.platform !== "win32") {
      const shellEnv: NodeJS.ProcessEnv = { ...env, ...LOGIN_SHELL_ENV };
      // Local admission belongs to this app, not to programs a profile starts.
      if (options.localDevelopment) delete shellEnv.ZEROS_LOCAL_DEVELOPMENT;
      const shellPath = await readLoginShellPath(options.shells ?? loginShells(), shellEnv, options.timeoutMs ?? LOGIN_SHELL_TIMEOUT_MS);
      env.PATH = shellPath || ["./node_modules/.bin", "/.nodebrew/current/bin", "/usr/local/bin", env.PATH].join(":");
    }
  } catch (err) {
    console.warn(
      `[Zeros] login shell PATH unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    // Login-shell initialization can replace the working Node selected by the
    // Dev launcher. Preserve that exact toolchain for engine/provider children,
    // without hiding user CLI directories or changing packaged app resolution.
    if (options.development) restoreDevNodePath(env);
  }
  console.log(
    `[Zeros] shell PATH hydrated (${(env.PATH ?? "").split(path.delimiter).length} entries) in ${Math.round(performance.now() - started)}ms`,
  );
}
