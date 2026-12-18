import { spawn as spawnCommand } from "node:child_process";
import type { WorkspaceCommand } from "./text-turns";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { spawn } from "node-pty";
import type { IsolatedShell } from "./terminals";

// Only for private, disposable Linux checkouts. Deny sockets and special
// files, hard links and nested filesystems before exposing a writable mount.
function checkout(root: string) {
  const folder = lstatSync(root, { bigint: true });
  if (!folder.isDirectory() || realpathSync(root) !== root || !lstatSync(join(root, ".git")).isFile())
    throw new Error("terminal-checkout-unavailable");
  const pending = [root];
  let remaining = 50_000;
  while (pending.length) {
    const dir = pending.pop()!;
    for (const name of readdirSync(dir)) {
      if (--remaining < 0) throw new Error("terminal-checkout-too-large");
      const file = join(dir, name);
      const stat = lstatSync(file, { bigint: true });
      if (stat.dev !== folder.dev) throw new Error("terminal-checkout-unavailable");
      if (stat.isDirectory()) pending.push(file);
      else if (!stat.isSymbolicLink() && (!stat.isFile() || stat.nlink !== 1n)) throw new Error("terminal-checkout-unavailable");
    }
  }
  return folder.dev + ":" + folder.ino;
}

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
    const marker = "ZEROS_READY";
    let acknowledge!: () => void;
    const ready = new Promise<void>(resolve => { acknowledge = resolve; });
    return {
      ready,
      write: data => pty.write(data), resize: (x, y) => pty.resize(x, y),
      kill: signal => pty.kill(signal), onExit: cb => pty.onExit(cb),
      onData(cb) {
        // Suppress sandbox diagnostics before startup, including host paths.
        let pending: string | null = "";
        pty.onData(chunk => {
          if (pending === null) return cb(chunk);
          pending += chunk;
          if (pending.startsWith(marker)) {
            const rest = pending.slice(marker.length);
            pending = null;
            acknowledge();
            if (rest) cb(rest);
          } else if (!marker.startsWith(pending)) {
            pending = "";
            try { pty.kill("SIGKILL"); } catch { /* already stopped */ }
          }
        });
      },
    };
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
  return async (root, script, signal, current) => {
    const valid = () => {
      try { return !signal.aborted && current(); } catch { return false; }
    };
    if (!valid() || !script.trim() || script.includes("\0") || Buffer.byteLength(script) > 8192)
      throw new Error("command-unavailable");
    const identity = checkout(root);
    if (!valid()) throw new Error("command-access-changed");
    return new Promise((resolve, reject) => {
      const child = spawnCommand(bwrap, [...isolation(), "/usr/bin/python3", "-I", "-S", "-c", commandBootstrap, identity],
        { cwd: root, env: { PATH: "/usr/bin:/bin" }, stdio: "pipe" });
      let refused = false;
      const abort = () => {
        refused = true;
        child.kill("SIGKILL");
      };
      const monitor = setInterval(() => { if (!valid()) abort(); }, 250);
      const timer = setTimeout(abort, 30_000);
      const chunks: Buffer[] = [];
      let bytes = 0;
      const capture = (chunk: Buffer) => {
        if (refused) return;
        bytes += chunk.length;
        if (bytes > 64 * 1024) return abort();
        chunks.push(chunk);
      };
      signal.addEventListener("abort", abort, { once: true });
      child.on("error", () => { refused = true; });
      child.stdout.on("data", capture);
      child.stderr.on("data", capture);
      child.stdin.on("error", abort);
      child.once("close", code => {
        clearTimeout(timer);
        clearInterval(monitor);
        signal.removeEventListener("abort", abort);
        if (refused || code === null || !valid()) reject(new Error("command-incomplete"));
        else resolve({ exitCode: code, output: Buffer.concat(chunks).toString("utf8") });
      });
      child.stdin.end(script + "\n");
    });
  };
}
