import { shellIdle, terminalMark } from "./terminal-activity";
import { spawn } from "node:child_process";
import { endCommandPrograms, TERMINAL_COMMAND_STOP_SIGNAL } from "@zeros/protocol/terminal-command-shell";
import { endTerminalPrograms } from "../pty/terminal-programs";
import { spawnPty } from "./host-pty";
import type { IsolatedShell, ShellCommand } from "./terminals";
import { boundedCommand, checkout, LIMITED_TERMINAL, limitedBash, readyShell, type RunCommand } from "./workspace-shell";

// Source-only macOS proof. sandbox-exec is deprecated. Never fall back to
// using the host's ordinary account when sandbox launch or validation fails.
const executable = "/usr/bin/sandbox-exec";
const policy = `
(version 1)
(deny default)
(allow process-fork)
(allow process-exec (subpath "/bin") (subpath "/usr/bin"))
(allow signal (target same-sandbox))
(allow sysctl-read)
(allow file-read-metadata)
(allow file-read-data (literal "/"))
(allow file-map-executable (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/lib") (subpath "/System/Library"))
(allow file-read* (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/lib") (subpath "/System/Library")
  (subpath "/usr/share") (literal "/dev/random") (literal "/dev/urandom"))
(allow file-read* file-write* (literal "/dev/null"))
(allow file-read* file-write* (subpath (param "ROOT")))
(deny file-read* file-write* (subpath (param "GIT")) (subpath (param "STATE")))
(deny file-write-unlink (literal (param "ROOT")))
`;

// The PTY owns its controlling device. Reopen it by the session-relative
// name so ioctl access never has to extend to another user's tty.
const interactivePolicy = policy + '(allow file-read* file-write* file-ioctl (literal "/dev/tty"))';

function checkHost() {
  if (process.platform !== "darwin" || !process.getuid?.()) throw new Error("terminal-unavailable");
}

function options(root: string) {
  return { cwd: root, env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color",
    HISTFILE: "/dev/null", HOME: "/var/empty", BASH_SILENCE_DEPRECATION_WARNING: "1" } };
}

function command(root: string, identity: string, interactive: boolean, first?: ShellCommand) {
  const setup = '[[ $(/usr/bin/stat -f "%d:%i" .) == "$1" ]] || exit 1; ';
  const start = interactive
    ? "exec </dev/tty >/dev/tty 2>/dev/tty || exit 1; printf 'ZEROS_READY%s\\n' '" + LIMITED_TERMINAL + "'; exec " + limitedBash(first)
    : "exec /bin/bash --noprofile --norc -s";
  return ["-D", "ROOT=" + root, "-D", "GIT=" + root + "/.git", "-D", "STATE=" + root + "/.zeros",
    "-p", interactive ? interactivePolicy : policy, "/bin/bash", "--noprofile", "--norc", "-c", setup + start, "workspace", identity];
}

export function macWorkspaceShell(): IsolatedShell {
  checkHost();
  return (root, { cols, rows }, authorized, first) => {
    const args = command(root, checkout(root), true, first);
    if (!authorized()) throw new Error("terminal-access-changed");
    const base = options(root), mark = terminalMark();
    const pty = spawnPty(executable, args, { ...base, env: { ...base.env, ...mark }, cols, rows });
    return { ...readyShell(pty), terminate: () => pty.kill(TERMINAL_COMMAND_STOP_SIGNAL), rest: before => endCommandPrograms(pty.pid, before), force: () => endTerminalPrograms(pty.pid), idle: shellIdle(pty.pid, "/bin/bash", mark.ZEROS_TERMINAL) };
  };
}

export function macWorkspaceCommand(): RunCommand {
  checkHost();
  return boundedCommand((root, identity) =>
    spawn(executable, command(root, identity, false), { ...options(root), detached: true, stdio: "pipe" }),
  child => {
    if (child.pid === undefined) return;
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* close confirms termination */ }
  });
}
