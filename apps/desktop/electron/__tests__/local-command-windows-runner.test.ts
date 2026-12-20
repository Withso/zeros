import { type ChildProcess, execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  resolveWindowsShell, runWindowsCommand, WINDOWS_UTF8_PREAMBLE, windowsCommandEnvironment, type WindowsCommandDeps,
} from "../local-commands/windows-runner";

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });
async function home() {
  // The real path as Windows names it, long names and case included, as the runner reports its folder.
  const directory = realpathSync.native(await mkdtemp(join(tmpdir(), "windows-command-home-"))); directories.push(directory);
  await mkdir(join(directory, "src", "app"), { recursive: true });
  return directory;
}

/** A shell that records how it was started and runs until the test ends it, or its tree is killed. */
function fakeShell() {
  const started: { file: string; args: readonly string[]; options: Record<string, unknown> }[] = [], killed: number[] = [];
  let current: (EventEmitter & { pid: number; stdout: PassThrough; stderr: PassThrough }) | undefined;
  const deps: WindowsCommandDeps = {
    spawn: ((file: string, args: readonly string[], options: Record<string, unknown>) => {
      started.push({ file, args, options });
      current = Object.assign(new EventEmitter(), { pid: 4242, stdout: new PassThrough(), stderr: new PassThrough() });
      return current as unknown as ChildProcess;
    }) as unknown as WindowsCommandDeps["spawn"],
    killTree: pid => { killed.push(pid); },
    graceMs: 50,
  };
  const child = () => current!;
  const exit = (code: number | null) => {
    child().stdout.end(); child().stderr.end();
    child().emit("exit", code, null); child().emit("close", code, null);
  };
  return { deps, started, killed, child, exit };
}

const env = {
  SystemRoot: "C:\\Windows", Path: "C:\\Windows\\System32", ProgramFiles: "C:\\Program Files", PSModulePath: "C:\\Modules",
  ZEROS_TOKEN: "x", NODE_OPTIONS: "--require evil", ELECTRON_RUN_AS_NODE: "1", SECRET_KEY: "y",
};

describe("Windows local command runner", () => {
  it("passes only the allowlisted variables, whatever their case, never Zeros, Electron or Node loader settings", () => {
    expect(windowsCommandEnvironment({
      PATH: "C:\\bin", path: "C:\\other", systemroot: "C:\\Windows", PROCESSOR_ARCHITECTURE: "AMD64", processor_level: "6",
      "ProgramFiles(x86)": "C:\\Program Files (x86)", USERPROFILE: "C:\\Users\\u", ZEROS_PATH: "z", zeros_home: "z", Zeros_Token: "z",
      NODE_OPTIONS: "--x", node_options: "--x", ELECTRON_RUN_AS_NODE: "1", GITHUB_TOKEN: "t", NODE_PATH: "n", HOME: "/h", Undefined: undefined,
    })).toEqual({
      PATH: "C:\\bin", systemroot: "C:\\Windows", PROCESSOR_ARCHITECTURE: "AMD64", processor_level: "6",
      "ProgramFiles(x86)": "C:\\Program Files (x86)", USERPROFILE: "C:\\Users\\u",
    });
  });

  it("runs PowerShell 7 only from Program Files, else Windows PowerShell from System32", () => {
    const files = new Set(["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "C:\\Users\\u\\bin\\pwsh.exe", "D:\\Tools\\PowerShell\\pwsh.exe"]);
    const exists = (file: string) => files.has(file);
    const base = { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files" };
    // A pwsh.exe earlier on PATH in a folder the person can write is never run by name.
    expect(resolveWindowsShell({ ...base, Path: "C:\\Users\\u\\bin;D:\\Tools\\PowerShell;\"C:\\Program Files\\PowerShell\\7\"" }, exists))
      .toBe("C:\\Program Files\\PowerShell\\7\\pwsh.exe");
    expect(resolveWindowsShell({ ...base, PATH: "C:\\Users\\u\\bin;relative\\PowerShell" }, exists))
      .toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    // Installed but not on PATH: Windows PowerShell, as the person's own shell would find.
    expect(resolveWindowsShell({ ...base, Path: "C:\\Windows\\System32" }, exists)).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(resolveWindowsShell({ systemroot: "D:\\WINNT", Path: "" }, exists)).toBe("D:\\WINNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(resolveWindowsShell({ SystemRoot: "relative", Path: "" }, exists)).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  });

  it("starts PowerShell with its profile, UTF-8 output and no input, in the resolved folder, and reports the exit code", async () => {
    const h = await home(), shell = fakeShell();
    const run = runWindowsCommand({ command: "Write-Output 'hé'; exit 3", cwd: "~/src", timeoutMs: 10_000 }, { home: h, env }, shell.deps);
    await expect.poll(() => shell.started.length).toBe(1);
    const [{ file, args, options }] = shell.started;
    expect(file).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(args).toEqual(["-NoLogo", "-NonInteractive", "-Command", WINDOWS_UTF8_PREAMBLE + "Write-Output 'hé'; exit 3"]);
    expect(args).not.toContain("-NoProfile");
    expect(options).toMatchObject({ cwd: join(h, "src"), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    expect(options.env).toEqual({ SystemRoot: "C:\\Windows", Path: "C:\\Windows\\System32", ProgramFiles: "C:\\Program Files", PSModulePath: "C:\\Modules" });
    // A character split across two writes is decoded whole.
    const bytes = Buffer.from("hé\r\n");
    shell.child().stdout.write(bytes.subarray(0, 2)); shell.child().stdout.write(bytes.subarray(2));
    shell.child().stderr.write("warn\r\n");
    shell.exit(3);
    expect(await run).toEqual({ outcome: "completed", code: 3, cwd: join(h, "src"), stdout: "hé\r\n", stderr: "warn\r\n",
      stdoutTruncated: false, stderrTruncated: false });
    expect(shell.killed).toEqual([]);
  });

  it("resolves the folder from home, refuses a missing one, and reports a shell that cannot start", async () => {
    const h = await home(), shell = fakeShell();
    const at = async (cwd: string | undefined) => {
      const run = runWindowsCommand({ command: "x", cwd, timeoutMs: 10_000 }, { home: h, env }, shell.deps);
      await expect.poll(() => shell.started.length).toBeGreaterThan(0);
      const where = shell.started.pop()!.options.cwd;
      shell.exit(0);
      await run;
      return where;
    };
    expect(await at(undefined)).toBe(h);
    expect(await at("~")).toBe(h);
    expect(await at("src/app")).toBe(join(h, "src", "app"));
    expect(await at("~\\src")).toBe(join(h, "src"));
    expect(await runWindowsCommand({ command: "x", cwd: "nope", timeoutMs: 10_000 }, { home: h, env }, shell.deps))
      .toEqual({ outcome: "failed", error: "cwd_not_found" });
    await writeFile(join(h, "file"), "");
    expect(await runWindowsCommand({ command: "x", cwd: "file", timeoutMs: 10_000 }, { home: h, env }, shell.deps))
      .toEqual({ outcome: "failed", error: "cwd_not_found" });
    expect(shell.started).toHaveLength(0);
    const failing = runWindowsCommand({ command: "x", timeoutMs: 10_000 }, { home: h, env }, shell.deps);
    await expect.poll(() => shell.started.length).toBe(1);
    shell.child().emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
    expect(await failing).toEqual({ outcome: "failed", error: "spawn_failed", cwd: h });
    const throwing = { ...shell.deps, spawn: (() => { throw new Error("EINVAL"); }) as unknown as WindowsCommandDeps["spawn"] };
    expect(await runWindowsCommand({ command: "x", timeoutMs: 10_000 }, { home: h, env }, throwing))
      .toEqual({ outcome: "failed", error: "spawn_failed", cwd: h });
    const controller = new AbortController();
    controller.abort();
    expect(await runWindowsCommand({ command: "x", timeoutMs: 10_000 }, { home: h, env, signal: controller.signal }, shell.deps))
      .toEqual({ outcome: "cancelled" });
  });

  it("ends the whole tree on timeout and cancel, keeping partial output, and reports even if a stray process holds the output", async () => {
    const h = await home(), shell = fakeShell();
    const timed = runWindowsCommand({ command: "x", timeoutMs: 30 }, { home: h, env }, shell.deps);
    await expect.poll(() => shell.started.length).toBe(1);
    shell.child().stdout.write("partial");
    await expect.poll(() => shell.killed).toEqual([4242]);
    shell.exit(1);
    expect(await timed).toEqual({ outcome: "command_timed_out", timedOut: true, code: null, cwd: h, stdout: "partial", stderr: "",
      stdoutTruncated: false, stderrTruncated: false });
    const controller = new AbortController();
    const cancelled = runWindowsCommand({ command: "x", timeoutMs: 60_000 }, { home: h, env, signal: controller.signal }, shell.deps);
    await expect.poll(() => shell.started.length).toBe(2);
    shell.child().stderr.write("err");
    controller.abort();
    // The shell is gone but its output stays open: the run still reports after the grace time.
    expect(await cancelled).toMatchObject({ outcome: "cancelled", code: null, stderr: "err" });
    expect(shell.killed).toEqual([4242, 4242]);
  });

  it("reports the shell's exit code once its output ends, or after the grace time when a process it started still holds it", async () => {
    const h = await home(), shell = fakeShell();
    const run = runWindowsCommand({ command: "Start-Process -NoNewWindow ping; exit 4", timeoutMs: 60_000 }, { home: h, env }, shell.deps);
    await expect.poll(() => shell.started.length).toBe(1);
    shell.child().stdout.write("started");
    // The shell exits; the process it started keeps the pipes open, so no close follows.
    shell.child().emit("exit", 4, null);
    const begin = Date.now();
    expect(await run).toEqual({ outcome: "completed", code: 4, cwd: h, stdout: "started", stderr: "", stdoutTruncated: false, stderrTruncated: false });
    expect(Date.now() - begin).toBeLessThan(5_000);
    expect(shell.child().stdout.destroyed).toBe(true);
    expect(shell.killed).toEqual([]);
    // A cancel after the shell exited does not change what it reported.
    const controller = new AbortController();
    const late = runWindowsCommand({ command: "x", timeoutMs: 60_000 }, { home: h, env, signal: controller.signal }, shell.deps);
    await expect.poll(() => shell.started.length).toBe(2);
    shell.child().emit("exit", 0, null);
    controller.abort();
    expect(await late).toMatchObject({ outcome: "completed", code: 0 });
    expect(shell.killed).toEqual([]);
  });

  it("caps each stream at 1 MiB of UTF-8 and never claims the command may have run", async () => {
    const h = await home(), shell = fakeShell();
    const run = runWindowsCommand({ command: "x", timeoutMs: 10_000 }, { home: h, env, streamBytes: 8 }, shell.deps);
    await expect.poll(() => shell.started.length).toBe(1);
    shell.child().stdout.write("12345"); shell.child().stdout.write("67890");
    shell.child().stderr.write("short");
    shell.exit(0);
    const result = await run;
    expect(result).toMatchObject({ outcome: "completed", code: 0, stdout: "12345678", stdoutTruncated: true, stderr: "short", stderrTruncated: false });
    expect(result).not.toHaveProperty("mayHaveRun");
  });
});

/** Run on a Windows computer: real PowerShell, a real process tree. */
describe.runIf(process.platform === "win32")("Windows local command runner on Windows", () => {
  const alive = (pid: number) => {
    try { return execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH"], { encoding: "utf8" }).includes(String(pid)); } catch { return false; }
  };

  it("runs PowerShell in the folder with UTF-8 output, an exit code and no Zeros variables", async () => {
    const h = await home();
    const result = await runWindowsCommand({
      command: "Write-Output (Get-Location).Path; Write-Output 'é ✓ \"quoted\" \\\\back'; Write-Output \"[$env:ZEROS_PROBE]\"; [Console]::Error.WriteLine('err'); exit 3",
      cwd: "src/app", timeoutMs: 60_000,
    }, { home: h, env: { ...process.env, ZEROS_PROBE: "leak" } });
    expect(result).toMatchObject({ outcome: "completed", code: 3, cwd: join(h, "src", "app"), stdoutTruncated: false, stderrTruncated: false });
    const [where, ...said] = result.stdout!.split(/\r?\n/);
    expect(where!.toLowerCase()).toBe(join(h, "src", "app").toLowerCase());
    expect(said.slice(0, 2)).toEqual(["é ✓ \"quoted\" \\\\back", "[]"]);
    expect(result.stderr).toContain("err");
  }, 90_000);

  it("runs PowerShell 7 when it is installed under Program Files and on PATH, else Windows PowerShell 5", async () => {
    // Worked out from the computer, not from the runner's resolver, so a run says which shell it used.
    const folders = (process.env.Path ?? process.env.PATH ?? "").split(";").map(entry => entry.trim().replace(/^"(.*)"$/, "$1").toLowerCase());
    const installed = ["ProgramFiles", "ProgramW6432"].map(name => process.env[name]).filter((root): root is string => !!root)
      .map(root => win32.join(root, "PowerShell", "7")).some(folder => existsSync(win32.join(folder, "pwsh.exe")) &&
        folders.some(entry => win32.normalize(entry).replace(/\\$/, "") === folder.toLowerCase()));
    const result = await runWindowsCommand({ command: "Write-Output $PSVersionTable.PSVersion.Major", timeoutMs: 60_000 }, { home: await home() });
    expect(result).toMatchObject({ outcome: "completed", code: 0 });
    expect(result.stdout!.trim()).toBe(installed ? "7" : "5");
  }, 90_000);

  it("reports a shell that exited while a process it started still holds the output, leaving that process running", async () => {
    const h = await home(), pidFile = join(h, "held.pid");
    const begin = Date.now();
    const result = await runWindowsCommand({
      command: `$p = Start-Process -PassThru -NoNewWindow ping -ArgumentList '-n','60','127.0.0.1'; $p.Id | Set-Content '${pidFile}'; exit 5`,
      timeoutMs: 60_000,
    }, { home: h });
    expect(result).toMatchObject({ outcome: "completed", code: 5 });
    expect(Date.now() - begin).toBeLessThan(30_000);
    const held = Number((await readFile(pidFile, "utf8")).trim());
    expect(alive(held)).toBe(true);
    execFileSync("taskkill", ["/F", "/PID", String(held)], { stdio: "ignore" });
  }, 90_000);

  it("ends a grandchild on timeout and on cancel", async () => {
    const h = await home(), pidFile = join(h, "grandchild.pid");
    // The shell starts a PowerShell that starts a long ping: the ping is the shell's grandchild. It can take about 2 s
    // to appear, so the shell looks for it for up to 10 s and writes its id only once it has one.
    const command = `$p = Start-Process -PassThru -WindowStyle Hidden powershell -ArgumentList '-NoProfile','-Command','ping -n 120 127.0.0.1'; ` +
      `$end = (Get-Date).AddSeconds(10); do { Start-Sleep -Milliseconds 200; ` +
      `$ping = (Get-CimInstance Win32_Process -Filter "ParentProcessId=$($p.Id) AND Name='PING.EXE'").ProcessId } until ($ping -or (Get-Date) -gt $end); ` +
      `if ($ping) { $ping | Set-Content '${pidFile}' }; Start-Sleep 120`;
    const written = () => readFile(pidFile, "utf8").then(text => Number(text.trim())).catch(() => 0);
    // Well past the grandchild's start and the 10 s search, so the timeout always finds it running.
    const timed = await runWindowsCommand({ command, timeoutMs: 20_000 }, { home: h });
    expect(timed).toMatchObject({ outcome: "command_timed_out", timedOut: true, code: null });
    const grandchild = await written();
    expect(grandchild).toBeGreaterThan(0);
    await expect.poll(() => alive(grandchild), { timeout: 10_000 }).toBe(false);
    await rm(pidFile);
    const controller = new AbortController();
    const cancelled = runWindowsCommand({ command, timeoutMs: 60_000 }, { home: h, signal: controller.signal });
    // Cancel only once the grandchild is running and named.
    await expect.poll(written, { timeout: 30_000 }).toBeGreaterThan(0);
    const second = await written();
    controller.abort();
    expect(await cancelled).toMatchObject({ outcome: "cancelled", code: null });
    await expect.poll(() => alive(second), { timeout: 10_000 }).toBe(false);
  }, 120_000);
});
