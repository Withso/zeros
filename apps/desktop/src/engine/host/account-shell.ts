import { linuxWorkload } from "./linux-workload";
import { shellIdle, terminalMark } from "./terminal-activity";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { buildLoginArgs, pickShell } from "../pty/shell-setup";
import { spawnPty } from "./host-pty";
import type { HostGithubCommands } from "./github-commands";
import type { IsolatedShell } from "./terminals";
import { windowsAccountShell } from "./windows-workspace-shell";

/** `github`: its `git` and `gh`, on a person's own computer. */
export const accountShell = (github: Pick<HostGithubCommands, "terminal"> | null): IsolatedShell => (cwd, size, authorized) => {
  const windows = process.platform === "win32";
  const env: Record<string, string> = { TERM: "xterm-256color", PWD: cwd };
  for (const key of ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TZ",
    ...windows ? ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "USERNAME", "SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "TEMP", "TMP"] : []]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (windows) return windowsAccountShell(join(__dirname, "terminal.exe"), env)(cwd, size, authorized);
  const shell = env.SHELL || userInfo().shell || pickShell();
  if (!isAbsolute(shell) || !authorized()) throw new Error("terminal-unavailable");
  const mark = terminalMark();
  Object.assign(env, mark);
  const through = github?.terminal(shell, env);
  const pty = spawnPty(...linuxWorkload(shell, [...buildLoginArgs(), ...through?.args ?? []]), { ...size, cwd, env: through?.env ?? env, name: env.TERM });
  let force: NodeJS.Timeout | undefined;
  pty.onExit(() => clearTimeout(force));
  return {
    idle: shellIdle(pty.pid, shell, mark.ZEROS_TERMINAL),
    pause: () => pty.pause(), resume: () => pty.resume(),
    write: data => pty.write(data), resize: (cols, rows) => pty.resize(cols, rows),
    kill(signal) {
      // Give the login shell a chance to hang up its jobs before forcing it to exit.
      force = setTimeout(() => pty.kill(signal), 2_000).unref();
      pty.kill("SIGHUP");
    },
    onData: receive => pty.onData(receive), onExit: end => pty.onExit(end),
  };
};
