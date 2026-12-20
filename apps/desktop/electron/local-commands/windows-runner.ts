// One approved local command on a Windows computer, in PowerShell: the
// counterpart of runner.ts's login shell, with the same request, options and
// outcomes. PowerShell 7 (pwsh.exe) runs it when it is installed in Program
// Files and on PATH; otherwise Windows PowerShell 5.1 from System32. Its
// profile loads, its output is UTF-8, it reads no input, and a timeout or
// cancel ends the shell with every process it started that still runs.
import { spawn as spawnProcess } from "node:child_process";
import { existsSync, realpath } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import type { LocalCommandMacResult } from "@zeros/protocol/local-commands";
import type { LocalCommandRun, LocalCommandRunOptions } from "./runner";

const STREAM_BYTES = 1024 * 1024;
const KILL_GRACE_MS = 2_000;

/** Passed to the command by name, case-insensitively; `PROCESSOR_*` by prefix. */
const ALLOWED = new Set(["systemroot", "windir", "comspec", "pathext", "path", "psmodulepath", "systemdrive", "userprofile", "homedrive",
  "homepath", "appdata", "localappdata", "programdata", "programfiles", "programfiles(x86)", "programw6432", "commonprogramfiles",
  "commonprogramfiles(x86)", "commonprogramw6432", "temp", "tmp", "username", "userdomain", "computername", "os", "number_of_processors"]);
/** Never passed, even if the allowlist grows to name them. */
const NEVER = /^(zeros_|electron_|node_options$)/i;

/** The environment a Windows command sees: the allowlisted system and profile variables of this app's environment,
 * each once whatever its case, without Zeros, Electron or Node loader settings. */
export function windowsCommandEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}, seen = new Set<string>();
  for (const [name, value] of Object.entries(source)) {
    const key = name.toLowerCase();
    if (value === undefined || seen.has(key) || NEVER.test(name) || !(ALLOWED.has(key) || key.startsWith("processor_"))) continue;
    seen.add(key);
    env[name] = value;
  }
  return env;
}

const variable = (env: NodeJS.ProcessEnv, name: string) =>
  Object.entries(env).find(([key, value]) => key.toLowerCase() === name.toLowerCase() && value)?.[1];
const absolute = (value: string | undefined) => value && /^[A-Za-z]:\\/.test(value) ? win32.normalize(value) : undefined;

/**
 * The PowerShell to run: the first pwsh.exe on PATH that lies in a PowerShell
 * folder under Program Files, which only an administrator can change, else
 * Windows PowerShell from System32. A pwsh.exe anywhere else on PATH, such as a
 * user-writable folder, is never run by name.
 */
export function resolveWindowsShell(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = existsSync): string {
  const systemRoot = absolute(variable(env, "SystemRoot")) ?? "C:\\Windows";
  const trusted = ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"].map(name => absolute(variable(env, name)))
    .filter((folder): folder is string => !!folder).map(folder => win32.join(folder, "PowerShell").toLowerCase() + "\\");
  for (const entry of (variable(env, "Path") ?? "").split(";")) {
    const folder = absolute(entry.trim().replace(/^"(.*)"$/, "$1"));
    if (!folder || !trusted.some(root => (folder.toLowerCase() + "\\").startsWith(root))) continue;
    const pwsh = win32.join(folder, "pwsh.exe");
    if (exists(pwsh)) return pwsh;
  }
  return win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** Prepended to the command: output as UTF-8 without a byte order mark, to the console and to native commands. */
export const WINDOWS_UTF8_PREAMBLE = "$OutputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false\n";

const nativeRealpath = promisify(realpath.native);

async function directory(home: string, cwd: string | undefined): Promise<string | undefined> {
  const path = cwd === undefined || cwd === "~" ? home : /^~[\\/]/.test(cwd) ? join(home, cwd.slice(2)) : resolve(home, cwd);
  try { const real = await nativeRealpath(path); return (await stat(real)).isDirectory() ? real : undefined; }
  catch { return undefined; }
}

export interface WindowsCommandDeps {
  spawn?: typeof spawnProcess;
  /** Ends a process and every process it started that still runs; taskkill /T /F by default. */
  killTree?: (pid: number) => void;
  exists?: (file: string) => boolean;
  graceMs?: number;
}

/** Never awaited: the app keeps running while Windows ends the tree. */
function taskkill(pid: number) {
  const systemRoot = absolute(variable(process.env, "SystemRoot")) ?? "C:\\Windows";
  const killer = spawnProcess(win32.join(systemRoot, "System32", "taskkill.exe"), ["/T", "/F", "/PID", String(pid)],
    { stdio: "ignore", windowsHide: true, timeout: 10_000 });
  killer.once("error", () => { /* The grace time still reports the run. */ });
  killer.unref();
}

/** One approved command in PowerShell. Only `command` is interpreted, by PowerShell; cwd is a path. Output stays in
 * memory, capped per stream, and is never logged. */
export async function runWindowsCommand(request: LocalCommandRun, options: LocalCommandRunOptions = {},
  deps: WindowsCommandDeps = {}): Promise<LocalCommandMacResult> {
  const home = options.home ?? homedir();
  const cwd = await directory(home, request.cwd);
  if (!cwd) return { outcome: "failed", error: "cwd_not_found" };
  if (options.signal?.aborted) return { outcome: "cancelled" };
  const source = options.env ?? process.env;
  const shell = options.shell ?? resolveWindowsShell(source, deps.exists);
  const limit = options.streamBytes ?? STREAM_BYTES, grace = deps.graceMs ?? KILL_GRACE_MS, killTree = deps.killTree ?? taskkill;
  return new Promise(settle => {
    let child: ReturnType<typeof spawnProcess>;
    try {
      child = (deps.spawn ?? spawnProcess)(shell, ["-NoLogo", "-NonInteractive", "-Command", WINDOWS_UTF8_PREAMBLE + request.command], {
        cwd, env: windowsCommandEnvironment(source), stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      });
    } catch {
      settle({ outcome: "failed", error: "spawn_failed", cwd });
      return;
    }
    const streams = { stdout: { text: "", bytes: 0, cut: false, decoder: new StringDecoder("utf8") }, stderr: { text: "", bytes: 0, cut: false, decoder: new StringDecoder("utf8") } };
    const take = (name: keyof typeof streams) => (chunk: Buffer) => {
      const stream = streams[name];
      if (stream.bytes >= limit) { stream.cut = true; return; }
      const part = chunk.subarray(0, limit - stream.bytes);
      if (part.length < chunk.length) stream.cut = true;
      stream.bytes += part.length; stream.text += stream.decoder.write(part);
    };
    child.stdout!.on("data", take("stdout")); child.stderr!.on("data", take("stderr"));
    let ended: "command_timed_out" | "cancelled" | undefined, settled = false, exited = false;
    let killer: ReturnType<typeof setTimeout> | undefined, drained: ReturnType<typeof setTimeout> | undefined;
    const report = (code: number | null) => {
      const stdout = streams.stdout.text + streams.stdout.decoder.end(), stderr = streams.stderr.text + streams.stderr.decoder.end();
      finish({ outcome: ended ?? "completed", code: ended ? null : code, cwd, stdout, stderr,
        stdoutTruncated: streams.stdout.cut, stderrTruncated: streams.stderr.cut, ...(ended === "command_timed_out" ? { timedOut: true } : {}) });
    };
    // Report on close, once the output has ended. A process the shell started can hold the output after the shell
    // exits, and Windows has no process group to end it with; taskkill /T only reaches processes whose parent still
    // runs. So once the shell has exited, the run waits the grace time for its output and then reports the shell's
    // exit code, leaving that process running. After a timeout or cancel the tree is ended at once, and the run
    // reports after the grace time even if something still holds the output.
    const end = (reason: "command_timed_out" | "cancelled") => {
      if (ended || settled || exited) return;
      ended = reason;
      if (child.pid !== undefined) try { killTree(child.pid); } catch { /* Already gone. */ }
      killer = setTimeout(() => {
        child.stdout?.destroy(); child.stderr?.destroy();
        report(null);
      }, grace);
      killer.unref?.();
    };
    const timer = setTimeout(() => end("command_timed_out"), request.timeoutMs);
    const abort = () => end("cancelled");
    options.signal?.addEventListener("abort", abort, { once: true });
    const finish = (result: LocalCommandMacResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); if (killer) clearTimeout(killer); if (drained) clearTimeout(drained);
      options.signal?.removeEventListener("abort", abort);
      settle(result);
    };
    child.once("error", () => finish({ outcome: "failed", error: "spawn_failed", cwd }));
    child.once("exit", code => {
      if (ended) return;
      exited = true;
      drained = setTimeout(() => {
        child.stdout?.destroy(); child.stderr?.destroy();
        report(code);
      }, grace);
      drained.unref?.();
    });
    child.once("close", code => report(code));
  });
}
