import { ALLOW_BUBBLEWRAP, APPARMOR_PROFILES, bubblewrapLocked } from "./apparmor";
import { linuxWorkload } from "./linux-workload";
import { shellIdle, terminalMark } from "./terminal-activity";
import { withoutInheritedRights } from "./inherited-rights";
import { createPrivateDirectory } from "../env/private-directory";
import { execFileSync, spawn as spawnCommand } from "node:child_process";
import { existsSync, lstatSync, rmSync, writeFileSync } from "node:fs";
import type { WorkspaceCommand } from "./text-turns";
import { boundedCommand, checkout, LIMITED_TERMINAL, limitedBash, readyShell } from "./workspace-shell";
import { isAbsolute, join } from "node:path";
import { spawnPty } from "./host-pty";
import type { IsolatedShell } from "./terminals";
import { userNamespaceFilter } from "./linux-userns-filter";

// A new session has no controlling terminal on the host. The inner PTY
// therefore needs a resize signal when the outer terminal's size changes.
// This constant helper runs inside the sandbox in isolated Python mode, and
// ends with it. It is forked twice because util-linux script never exits, and
// keeps a processor busy, while it has a child besides the shell.
const bootstrap = `
import os, signal, sys, time
st = os.stat(".")
if str(st.st_dev) + ":" + str(st.st_ino) != sys.argv[1]:
    sys.exit(1)
parent = os.getpid()
size = os.get_terminal_size(0)
helper = os.fork()
if helper == 0:
    if os.fork():
        os._exit(0)
    while True:
        time.sleep(0.15)
        changed = os.get_terminal_size(0)
        if changed != size:
            os.kill(parent, signal.SIGWINCH)
            size = changed
os.waitpid(helper, 0)
os.execl("/usr/bin/script", "script", "-qefc", "printf 'ZEROS_READY%s\\\\n' '${LIMITED_TERMINAL}'; export ZEROS_TERMINAL=" + sys.argv[2] + "; exec " + sys.argv[3], "/dev/null")
`;

function isolation(filtered = false, sized = true) {
  return [
    "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net",
    "--cap-drop", "ALL", ...(filtered ? ["--seccomp", "3"] : ["--disable-userns"]), "--die-with-parent", "--new-session", "--clearenv",
    "--ro-bind", "/usr/bin", "/usr/bin", "--ro-bind", "/usr/lib", "/usr/lib", "--ro-bind-try", "/usr/lib64", "/usr/lib64",
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--dev", "/dev", ...(sized ? ["--size", "33554432"] : []), "--tmpfs", "/tmp", "--dir", "/home/user",
    "--bind", ".", "/workspace", "--ro-bind", "/dev/null", "/workspace/.git", "--chdir", "/workspace",
    "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "HOME", "/home/user", "--setenv", "TERM", "xterm-256color",
  ];
}

// Hands the constant filter to Bubblewrap's --seccomp 3 through a pipe, then becomes Bubblewrap.
const launcher = `
import os, sys
read, write = os.pipe()
os.write(write, bytes.fromhex(sys.argv[1]))
os.close(write)
if read != 3:
    os.dup2(read, 3)
    os.close(read)
os.set_inheritable(3, True)
os.execv(sys.argv[2], sys.argv[2:])
`;

const detected = new Map<string, { filtered: boolean; sized: boolean }>();

/** What this Bubblewrap build offers, from its own help, once per file version. Without --disable-userns
 * (Ubuntu 22.04 ships 0.6.1) the same guarantee comes from a seccomp filter; /tmp is then as large as the
 * sandbox's other in-memory folders when --size is missing too. */
function offered(bwrap: string) {
  let key: string;
  try {
    const file = lstatSync(bwrap, { bigint: true });
    key = [bwrap, file.dev, file.ino, file.size, file.ctimeNs, file.mtimeNs].join(":");
  } catch { return { filtered: false, sized: true }; }
  let found = detected.get(key);
  if (!found) {
    let help: string | null = null;
    try { help = execFileSync(bwrap, ["--help"], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }); }
    catch { /* launched as a Bubblewrap with --disable-userns, whose own error the readiness check reports */ }
    const option = (name: string) => new RegExp(`^\\s+${name}\\b`, "m").test(help ?? "");
    found = { filtered: !option("--disable-userns") && option("--seccomp") && userNamespaceFilter() !== null, sized: option("--size") };
    if (help !== null) detected.set(key, found);
  }
  return found;
}

/** The program and arguments that start `bwrap` with the shell isolation. */
function sandboxed(bwrap: string): [string, string[], boolean] {
  const { filtered, sized } = offered(bwrap);
  if (!filtered) return [bwrap, isolation(), false];
  return ["/usr/bin/python3", ["-I", "-S", "-c", launcher, userNamespaceFilter()!.toString("hex"), bwrap, ...isolation(true, sized)], true];
}

/** Only an explicitly configured host may supply a trusted Bubblewrap
 * executable. No fallback to a native host shell. Start a second PTY inside
 * the new session to keep Bash job control separate from the host terminal. */
export function linuxWorkspaceShell(bwrap: string | (() => string)): IsolatedShell {
  if (process.platform !== "linux" || process.getuid?.() === 0 || (typeof bwrap === "string" && !isAbsolute(bwrap))) throw new Error("terminal-unavailable");
  return (root, { cols, rows }, authorized, command) => {
    const executable = typeof bwrap === "string" ? bwrap : bwrap();
    if (!isAbsolute(executable)) throw new Error("terminal-unavailable");
    const identity = checkout(root);
    if (!authorized()) throw new Error("terminal-access-changed");
    const [program, args] = sandboxed(executable);
    const mark = terminalMark();
    const pty = spawnPty(...linuxWorkload(program, [
      ...args,
      "/usr/bin/python3", "-I", "-S", "-c", bootstrap, identity, mark.ZEROS_TERMINAL, limitedBash(command, true),
    ]), { cwd: root, env: { PATH: "/usr/bin:/bin" }, cols, rows });
    return { ...readyShell(pty), idle: shellIdle(pty.pid, "/bin/bash", mark.ZEROS_TERMINAL, true) };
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
  return boundedCommand((root, identity) => {
    const [program, args] = sandboxed(bwrap);
    return spawnCommand(...linuxWorkload(program, [...args, "/usr/bin/python3", "-I", "-S", "-c", commandBootstrap, identity]),
      { cwd: root, env: { PATH: "/usr/bin:/bin" }, stdio: "pipe" });
  });
}

const probe = `
import os, sys
if all(os.access(path, os.X_OK) for path in ("/usr/bin/script", "/bin/bash")):
    if len(sys.argv) < 2 or __import__("ctypes").CDLL(None).unshare(0x10000000) != 0:
        sys.stdout.write("ZEROS_READY")
`;

/** What a short run printed, its first line only, without control characters. */
function said(output: string) {
  const line = output.split("\n").find(entry => entry.trim())?.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 200);
  return line ? ` (${line})` : "";
}

function run(bwrap: string, cwd: string, asService: boolean) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; missing: boolean }>(resolve => {
    const [program, args, filtered] = sandboxed(bwrap);
    const command = ["/usr/bin/python3", "-I", "-S", "-c", probe, ...(filtered ? ["userns"] : [])];
    const plain = [program, ...args, ...command], [file, ...rest] = asService && existsSync(bwrap) ? withoutInheritedRights(plain) : plain;
    const child = spawnCommand(file!, rest, { cwd, env: { PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
    const output = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"] as const)
      child[name].on("data", (chunk: Buffer) => { output[name] = (output[name] + chunk.toString("utf8")).slice(0, 4096); });
    child.once("error", (error: NodeJS.ErrnoException) => resolve({ code: null, ...output, missing: error.code === "ENOENT" }));
    child.once("close", code => resolve({ code, ...output, missing: false }));
  });
}

/** Debian, Ubuntu and what is made from them have this file. */
const system = { apt: () => existsSync("/etc/debian_version"), locked: bubblewrapLocked };
/** What an administrator runs for the terminals here. Each one looks for Bubblewrap again, so nothing has to restart afterwards. */
function toGet(packages: string[], { apt, locked }: typeof system) {
  const how = !apt() ? `Install the package ${packages.join(" ")}. `
    : locked() ? `To get it, run both lines:\nsudo apt install ${[...packages, APPARMOR_PROFILES].join(" ")}\n${ALLOW_BUBBLEWRAP}\n`
    : `To get it, run: sudo apt install ${packages.join(" ")}. `;
  return `The terminal in Zeros doesn't work on this computer yet. ${how}Files, Git and chats work already.`;
}

/** One launch with the shell isolation in an empty private folder: null when it starts and can't create a user namespace,
 * else an owner-only reason. Never rejects. `asService`: as the service here would find it, which gets no rights of this shell's. */
export async function linuxTerminalReadiness(bubblewrap: () => string, asService = false, here = system): Promise<string | null> {
  const unavailable = (reason: string) => `Isolated terminals are unavailable on this host: ${reason} Files, Git and chats keep working.`;
  if (process.getuid?.() === 0) return unavailable("the host runs as root. Run it as an unprivileged account.");
  let bwrap: string;
  try { bwrap = bubblewrap(); }
  catch { return unavailable("the configured Bubblewrap changed since the host verified it. Restart the host."); }
  let folder: string;
  try { folder = createPrivateDirectory("terminal-probe-"); }
  catch { return unavailable("the host couldn't create a private folder to check Bubblewrap. Check free space in this profile, then restart the host."); }
  try {
    try { writeFileSync(join(folder, ".git"), ""); }
    catch { return unavailable("the host couldn't prepare a private folder to check Bubblewrap. Check free space in this profile, then restart the host."); }
    const launched = await run(bwrap, folder, asService);
    if (launched.code === 0 && launched.stdout === "ZEROS_READY") return null;
    if (launched.missing) return toGet(["bubblewrap"], here);
    const detail = said(launched.stderr);
    if (launched.stderr.includes("--disable-userns")) {
      return unavailable(`Bubblewrap at ${bwrap} is older than 0.8, which isolated terminals require${detail}. ` +
        "Install Bubblewrap 0.8 or later, then restart the host.");
    }
    if (here.apt() && here.locked()) return toGet([], here);
    return unavailable(`Bubblewrap at ${bwrap} couldn't start an isolated shell${detail}. ` +
      "Check that this account may create user namespaces, and that /usr/bin/python3, /usr/bin/script and /bin/bash are installed, " +
      "then restart the host.");
  } catch {
    return unavailable(`the host couldn't check Bubblewrap at ${bwrap}. Restart the host to check again.`);
  } finally {
    try { rmSync(folder, { recursive: true, force: true }); } catch { /* a later engine removes it */ }
  }
}
