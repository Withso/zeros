import { linuxWorkload } from "./linux-workload";
import { shellIdle, terminalMark } from "./terminal-activity";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { commandShell, commandShellArgs } from "@zeros/protocol/terminal-command";
import { buildLoginArgs, pickShell } from "../pty/shell-setup";
import { spawnPty } from "./host-pty";
import type { HostGithubCommands } from "./github-commands";
import type { IsolatedShell } from "./terminals";
import { windowsAccountShell } from "./windows-workspace-shell";

const accountShellPath = () => process.env.SHELL || userInfo().shell || pickShell();
/** Whether the shell of the account that runs this host can start with a command. */
export const accountShellRuns = () => process.platform !== "win32" && commandShell(accountShellPath()) !== null;

/** `github`: its `git` and `gh`, on a person's own computer. */
export const accountShell = (github: Pick<HostGithubCommands, "terminal"> | null): IsolatedShell => (cwd, size, authorized, command) => {
  const windows = process.platform === "win32";
  const env: Record<string, string> = { TERM: "xterm-256color", PWD: cwd };
  for (const key of ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TZ",
    ...windows ? ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "USERNAME", "SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "TEMP", "TMP"] : []]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (windows && command) throw new Error("terminal-unavailable");
  if (windows) return windowsAccountShell(join(__dirname, "terminal.exe"), env)(cwd, size, authorized);
  const shell = accountShellPath();
  if (!isAbsolute(shell) || !authorized()) throw new Error("terminal-unavailable");
  const mark = terminalMark();
  Object.assign(env, mark);
  const through = github?.terminal(shell, env);
  const inside = through?.env ?? env, plain = [...buildLoginArgs(), ...through?.args ?? []];
  const args = command ? commandShellArgs(shell, plain, command.text, command.token, { prompt: inside.PROMPT_COMMAND }) : plain;
  if (!args) throw new Error("terminal-unavailable");
  const pty = spawnPty(...linuxWorkload(shell, args), { ...size, cwd, env: inside, name: env.TERM });
  let force: NodeJS.Timeout | undefined, hungUp = false;
  // What such a command started shares the shell's group. It ends with it, also when it ignores a hangup.
  const everything = () => { if (command) try { process.kill(-pty.pid, "SIGKILL"); } catch { /* Nothing is left. */ } };
  pty.onExit(() => { clearTimeout(force); if (hungUp) everything(); });
  return {
    idle: shellIdle(pty.pid, shell, mark.ZEROS_TERMINAL),
    pause: () => pty.pause(), resume: () => pty.resume(),
    write: data => pty.write(data), resize: (cols, rows) => pty.resize(cols, rows),
    kill(signal) {
      // Give the login shell a chance to hang up its jobs before forcing it to exit.
      hungUp = true;
      force = setTimeout(() => { everything(); pty.kill(signal); }, 2_000).unref();
      pty.kill("SIGHUP");
    },
    terminate: () => pty.kill("SIGTERM"), force: everything,
    onData: receive => pty.onData(receive), onExit: end => pty.onExit(({ exitCode, signal }) => end(signal ? null : exitCode)),
  };
};
