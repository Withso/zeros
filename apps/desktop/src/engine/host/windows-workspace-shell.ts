import { spawn } from "node:child_process";
import { join } from "node:path";
import { localWindowsPath } from "./windows-profile";
import { checkout } from "./workspace-shell";
import type { IsolatedShell } from "./terminals";

// Only a trusted native harness supplies the helper. Neither a controller
// nor checkout configuration can choose the executable or the directory.
export function windowsWorkspaceShell(helper: string, diagnostic?: (code: string) => void): IsolatedShell {
  return windowsShell(helper, undefined, diagnostic);
}

export function windowsAccountShell(helper: string, env: Record<string, string>): IsolatedShell {
  return windowsShell(helper, env);
}

function windowsShell(helper: string, account?: Record<string, string>, diagnostic?: (code: string) => void): IsolatedShell {
  const system = process.env.SystemRoot;
  if (process.platform !== "win32" || !system || !/^[a-z]:\\Windows$/i.test(system) || !localWindowsPath(helper))
    throw new Error("terminal-unavailable");
  const bin = join(system, "System32");
  return (root, size, allowed, command) => {
    if (command || !localWindowsPath(root)) throw new Error("terminal-unavailable");
    if (!account) checkout(root);
    if (!allowed()) throw new Error("terminal-access-changed");
    const child = spawn(helper, [root, String(size.cols), String(size.rows), ...account ? ["--account"] : []], {
      cwd: bin, env: account ?? { SystemRoot: system, WINDIR: system, PATH: bin }, windowsHide: true, stdio: "pipe",
    });
    const marker = "ZEROS_READY";
    let start!: () => void;
    let pending: string | null = "";
    let exited: (() => void) | undefined;
    let receive: ((chunk: string) => void) | undefined;
    let stopped = false;
    const ready = new Promise<void>(resolve => { start = resolve; });
    let draining = false;
    const drain = () => { draining = true; child.stdout.resume(); };
    child.once("exit", drain);
    const close = () => {
      if (stopped) return;
      stopped = true;
      drain();
      child.stdin.end();
    };
    child.once("error", close);
    child.stdin.once("error", close);
    child.stderr.setEncoding("utf8").on("data", (data: string) => {
      // The helper writes stderr only on failure or just before closing the console.
      drain();
      if (/^terminal setup [0-7] \([A-F0-9]{8}\)$/.test(data.trim())) diagnostic?.(data.trim());
    });
    child.stdout.setEncoding("utf8").on("data", (data: string) => {
      if (stopped) return;
      if (pending === null) return receive?.(data);
      pending += data;
      const offset = pending.indexOf(marker);
      if (offset < 0) {
        if (pending.length > 8192) close();
        return;
      }
      const rest = pending.slice(offset + marker.length);
      pending = null;
      start();
      if (rest) receive?.(rest);
    });
    child.once("close", () => { stopped = true; exited?.(); });
    function send(line: string) {
      if (stopped || child.stdin.writableLength > 64 * 1024) throw new Error("terminal-unavailable");
      child.stdin.write(line + "\n");
    }
    return {
      ready, onExit: cb => { exited = cb; }, onData: cb => { receive = cb; },
      write: value => send("W " + Buffer.from(value).toString("base64")),
      resize: (x, y) => send("S " + x + " " + y),
      pause() { if (!draining) child.stdout.pause(); }, resume() { child.stdout.resume(); },
      kill: close,
    };
  };
}
