import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { IPty } from "node-pty";
import type { IsolatedPty, ShellCommand } from "./terminals";
import type { WorkspaceCommand } from "./text-turns";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { commandShellLaunch, shellQuote } from "@zeros/protocol/terminal-command-shell";

// Only for private, disposable checkouts. Deny sockets and special
// files, hard links and nested filesystems before exposing a writable mount.
export function checkout(root: string) {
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

/** What a limited terminal says first. windows-terminal.cs has the same words. */
export const LIMITED_TERMINAL = "This terminal is limited to this workspace, without Git and the network.";

/** Bash as a limited terminal starts it, for a line that a shell reads. */
export function limitedBash(command?: ShellCommand, stopKey = false): string {
  const args = ["--noprofile", "--norc", "-i"];
  const { file, args: all } = command ? commandShellLaunch("/bin/bash", args, command.text, command.token, { stopKey })! : { file: "/bin/bash", args };
  return [file, ...all].map(shellQuote).join(" ");
}

export function readyShell(pty: IPty): IsolatedPty {
  const marker = "ZEROS_READY";
  let acknowledge!: () => void;
  const ready = new Promise<void>(resolve => { acknowledge = resolve; });
  return {
    ready,
    pause: () => pty.pause(), resume: () => pty.resume(),
    write: data => pty.write(data), resize: (x, y) => pty.resize(x, y),
    kill: signal => pty.kill(signal), onExit: cb => pty.onExit(({ exitCode, signal }) => cb(signal ? null : exitCode)),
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
}

export type RunCommand = (root: string, ...args: Parameters<WorkspaceCommand>) => ReturnType<WorkspaceCommand>;

export function boundedCommand(launch: (root: string, identity: string) => ChildProcessWithoutNullStreams,
  kill: (child: ChildProcessWithoutNullStreams) => void = child => { child.kill("SIGKILL"); }): RunCommand {
  return async (root, script, signal, current) => {
    const valid = () => {
      try { return !signal.aborted && current(); } catch { return false; }
    };
    if (!valid() || !script.trim() || script.includes("\0") || Buffer.byteLength(script) > 8192)
      throw new Error("command-unavailable");
    const identity = checkout(root);
    if (!valid()) throw new Error("command-access-changed");
    return new Promise((resolve, reject) => {
      const child = launch(root, identity);
      let refused = false;
      const abort = () => {
        refused = true;
        kill(child);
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
