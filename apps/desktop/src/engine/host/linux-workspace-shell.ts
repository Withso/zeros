import { spawn as spawnCommand } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { WorkspaceCommand } from "./text-turns";
import { boundedCommand, checkout, readyShell } from "./workspace-shell";
import { isAbsolute, join } from "node:path";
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
export function linuxWorkspaceShell(bwrap: string | (() => string)): IsolatedShell {
  if (process.platform !== "linux" || process.getuid?.() === 0 || (typeof bwrap === "string" && !isAbsolute(bwrap))) throw new Error("terminal-unavailable");
  return (root, { cols, rows }, authorized) => {
    const executable = typeof bwrap === "string" ? bwrap : bwrap();
    if (!isAbsolute(executable)) throw new Error("terminal-unavailable");
    const identity = checkout(root);
    if (!authorized()) throw new Error("terminal-access-changed");
    const pty = spawn(executable, [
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

const probe = `
import os, sys
if all(os.access(path, os.X_OK) for path in ("/usr/bin/script", "/bin/bash")):
    sys.stdout.write("ZEROS_READY")
`;

/** What a short run printed, its first line only, without control characters. */
function said(output: string) {
  const line = output.split("\n").find(entry => entry.trim())?.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 200);
  return line ? ` (${line})` : "";
}

function run(bwrap: string, args: string[], cwd: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; missing: boolean }>(resolve => {
    const child = spawnCommand(bwrap, args, { cwd, env: { PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
    const output = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"] as const)
      child[name].on("data", (chunk: Buffer) => { output[name] = (output[name] + chunk.toString("utf8")).slice(0, 4096); });
    child.once("error", (error: NodeJS.ErrnoException) => resolve({ code: null, ...output, missing: error.code === "ENOENT" }));
    child.once("close", code => resolve({ code, ...output, missing: false }));
  });
}

/** One launch with the shell isolation in an empty private folder: null when it starts, else an owner-only reason. Never rejects.
 * --disable-userns needs Bubblewrap 0.8; Ubuntu 22.04 ships 0.6.1. */
export async function linuxTerminalReadiness(bubblewrap: () => string): Promise<string | null> {
  const unavailable = (reason: string) => `Isolated terminals are unavailable on this host: ${reason} Files, Git and chats keep working.`;
  if (process.getuid?.() === 0) return unavailable("the host runs as root. Run it as an unprivileged account.");
  let bwrap: string;
  try { bwrap = bubblewrap(); }
  catch { return unavailable("the configured Bubblewrap changed since the host verified it. Restart the host."); }
  let folder: string;
  try { folder = mkdtempSync(join(realpathSync(tmpdir()), "zeros-terminal-probe-")); }
  catch { return unavailable("the host couldn't create a private temporary folder to check Bubblewrap. Check the temporary folder, then restart the host."); }
  try {
    try { writeFileSync(join(folder, ".git"), ""); }
    catch { return unavailable("the host couldn't prepare a private folder to check Bubblewrap. Check free space in the temporary folder, then restart the host."); }
    const launched = await run(bwrap, [...isolation(), "/usr/bin/python3", "-I", "-S", "-c", probe], folder);
    if (launched.code === 0 && launched.stdout === "ZEROS_READY") return null;
    if (launched.missing) return unavailable(`Bubblewrap isn't installed at ${bwrap}. Install Bubblewrap 0.8 or later there, then restart the host.`);
    const detail = said(launched.stderr);
    if (launched.stderr.includes("--disable-userns")) {
      return unavailable(`Bubblewrap at ${bwrap} is older than 0.8, which isolated terminals require${detail}. ` +
        "Install Bubblewrap 0.8 or later, then restart the host.");
    }
    return unavailable(`Bubblewrap at ${bwrap} couldn't start an isolated shell${detail}. ` +
      "Check that this account may create user namespaces, and that /usr/bin/python3, /usr/bin/script and /bin/bash are installed, " +
      "then restart the host.");
  } catch {
    return unavailable(`the host couldn't check Bubblewrap at ${bwrap}. Restart the host to check again.`);
  } finally {
    try { rmSync(folder, { recursive: true, force: true }); } catch { /* the temporary folder's own cleanup removes it */ }
  }
}
