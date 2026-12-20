import { spawn as spawnCommand } from "node:child_process";
import type { WorkspaceCommand } from "./text-turns";
import { boundedCommand, checkout, readyShell } from "./workspace-shell";
import { isAbsolute } from "node:path";
import { spawn } from "node-pty";
import type { IsolatedShell } from "./terminals";

// A new session has no controlling terminal on the host. The inner PTY
// therefore needs a resize signal when the outer terminal's size changes.
// This constant helper runs inside the sandbox in isolated Python mode.
const bootstrap = `
import os, signal, sys, time
st = os.stat(".")
if str(st.st_dev) + ":" + str(st.st_ino) != sys.argv[1]:
    sys.exit(1)
parent = os.getpid()
size = os.get_terminal_size(0)
if os.fork() == 0:
    while os.getppid() == parent:
        time.sleep(0.15)
        changed = os.get_terminal_size(0)
        if changed != size:
            os.kill(parent, signal.SIGWINCH)
            size = changed
    os._exit(0)
os.execl("/usr/bin/script", "script", "-qefc", "printf ZEROS_READY; exec /bin/bash --noprofile --norc -i", "/dev/null")
`;

function isolation() {
  return [
    "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net",
    "--cap-drop", "ALL", "--disable-userns", "--die-with-parent", "--new-session", "--clearenv",
    "--ro-bind", "/usr/bin", "/usr/bin", "--ro-bind", "/usr/lib", "/usr/lib", "--ro-bind-try", "/usr/lib64", "/usr/lib64",
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--dev", "/dev", "--size", "33554432", "--tmpfs", "/tmp", "--dir", "/home/user",
    "--bind", ".", "/workspace", "--ro-bind", "/dev/null", "/workspace/.git", "--chdir", "/workspace",
    "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "HOME", "/home/user", "--setenv", "TERM", "xterm-256color",
  ];
}

/** Only an explicitly configured host may supply a trusted Bubblewrap
 * executable. No fallback to a native host shell. Start a second PTY inside
 * the new session to keep Bash job control separate from the host terminal. */
export function linuxWorkspaceShell(bwrap: string): IsolatedShell {
  if (process.platform !== "linux" || process.getuid?.() === 0 || !isAbsolute(bwrap)) throw new Error("terminal-unavailable");
  return (root, { cols, rows }, authorized) => {
    const identity = checkout(root);
    if (!authorized()) throw new Error("terminal-access-changed");
    const pty = spawn(bwrap, [
      ...isolation(),
      "/usr/bin/python3", "-I", "-S", "-c", bootstrap, identity,
    ], { cwd: root, env: { PATH: "/usr/bin:/bin" }, cols, rows });
    return readyShell(pty);
  };
}

// The agent gets a separate non-interactive process in the same workspace.
// Never type into a user's shell. Neither the script nor a login is in argv.
const commandBootstrap = `
import os, sys
st = os.stat(".")
if str(st.st_dev) + ":" + str(st.st_ino) != sys.argv[1]:
    sys.exit(1)
os.execl("/bin/bash", "bash", "--noprofile", "--norc", "-s")
`;

export function linuxWorkspaceCommand(bwrap: string): (root: string, ...args: Parameters<WorkspaceCommand>) => ReturnType<WorkspaceCommand> {
  if (process.platform !== "linux" || process.getuid?.() === 0 || !isAbsolute(bwrap)) throw new Error("command-unavailable");
  return boundedCommand((root, identity) =>
    spawnCommand(bwrap, [...isolation(), "/usr/bin/python3", "-I", "-S", "-c", commandBootstrap, identity],
      { cwd: root, env: { PATH: "/usr/bin:/bin" }, stdio: "pipe" }));
}
