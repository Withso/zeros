import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });
async function installation(folder = ".local-zeros-alpha") {
  vi.resetModules();
  vi.stubGlobal("__ZEROS_CLI_PLACE__", { place: "alpha", title: "Zeros Alpha" });
  const home = realpathSync(mkdtempSync(join(tmpdir(), "cli-name-"))), root = join(home, folder, "install"), bin = join(home, ".local", "bin"), launcher = join(root, "zeros");
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(root, "build-7"), { recursive: true });
  writeFileSync(launcher, '#!/bin/sh\necho "$0" "$@"\n', { mode: 0o700 });
  return { home, root, bin, launcher, path: `/usr/bin:${bin}:/bin`, ...await import("../../../cli-name") };
}

describe.skipIf(process.platform === "win32")("the name of an installed zeros", () => {
  it("is zeros only where a start file of ours works by it", async () => {
    const { home, bin, launcher, path, addStartFile, commandHere, removeStartFile } = await installation(), where = { home, path };
    const full = "~/.local-zeros-alpha/install/zeros";
    // The folder isn't there, or isn't in the PATH: nothing is made.
    expect([addStartFile(launcher, where), existsSync(join(home, ".local")), commandHere(launcher, where)]).toEqual([false, false, full]);
    mkdirSync(bin, { recursive: true });
    expect(addStartFile(launcher, { home, path: "/usr/bin:/bin" })).toBe(false);
    // Something else has the name already.
    const other = join(home, "other");
    mkdirSync(other);
    writeFileSync(join(other, "zeros"), "");
    expect(addStartFile(launcher, { home, path: `${path}:${other}` })).toBe(false);

    expect(addStartFile(launcher, where)).toBe(true);
    expect(execFileSync(join(bin, "zeros"), ["host", "status two"], { encoding: "utf8" })).toBe(`${launcher} host status two\n`);
    expect(commandHere(launcher, where)).toBe("zeros");
    expect(commandHere(launcher, { home, path: "/usr/bin:/bin" })).toBe(full);
    expect(commandHere(launcher, { home, path: `${other}:${path}` })).toBe(full);
    expect(addStartFile(launcher, where)).toBe(false);

    removeStartFile(launcher, home);
    expect(existsSync(join(bin, "zeros"))).toBe(false);
  });

  it("never replaces or removes a zeros that isn't exactly ours", async () => {
    const { home, bin, launcher, path, addStartFile, commandHere, removeStartFile } = await installation(), file = join(bin, "zeros");
    mkdirSync(bin, { recursive: true });
    symlinkSync(join(home, "gone"), file);
    expect(addStartFile(launcher, { home, path })).toBe(false);
    rmSync(file);
    addStartFile(launcher, { home, path });
    writeFileSync(file, readFileSync(file, "utf8") + "# mine\n");
    removeStartFile(launcher, home);
    expect(readFileSync(file, "utf8")).toMatch(/# mine\n$/);
    expect(commandHere(launcher, { home, path })).toBe("~/.local-zeros-alpha/install/zeros");

    rmSync(file);
    addStartFile(launcher, { home, path });
    renameSync(file, join(home, "moved"));
    symlinkSync(join(home, "moved"), file);
    removeStartFile(launcher, home);
    expect(existsSync(file)).toBe(true);
    rmSync(file);
    execFileSync("mkfifo", [file]);
    removeStartFile(launcher, home);
    expect([existsSync(file), commandHere(launcher, { home, path })]).toEqual([true, "~/.local-zeros-alpha/install/zeros"]);
  });

  it("can be pasted from a folder with a space or a quote too", async () => {
    const { home, launcher, path, bin, addStartFile, commandHere } = await installation("it's here"), name = commandHere(launcher, { home, path });
    expect(execFileSync("/bin/sh", ["-c", `${name} setup`], { encoding: "utf8" })).toBe(`${launcher} setup\n`);
    mkdirSync(bin, { recursive: true });
    addStartFile(launcher, { home, path });
    expect(execFileSync(join(bin, "zeros"), ["setup"], { encoding: "utf8" })).toBe(`${launcher} setup\n`);
  });

  it("is known from each file that a command can start with, and not in a Dev package", async () => {
    const { root, launcher, installedLauncher } = await installation();
    for (const started of ["zeros.cjs", join("build-7", "zeros.cjs"), join("build-7", "host.cjs")]) expect(installedLauncher(join(root, started))).toBe(launcher);
    expect(installedLauncher(join(root, "manager.cjs"))).toBeNull();
    expect(installedLauncher(join(root, "elsewhere", "zeros.cjs"))).toBeNull();
    vi.resetModules();
    vi.stubGlobal("__ZEROS_CLI_PLACE__", null);
    expect((await import("../../../cli-name")).installedLauncher(join(root, "zeros.cjs"))).toBeNull();
  });

  it("stands in each sentence that names a command, once, and nowhere else", async () => {
    const { home, launcher, path, named, nameCommands } = await installation(), full = "~/.local-zeros-alpha/install/zeros";
    expect(named("Signed out. Run zeros login first, then zeros host start.", full)).toBe(`Signed out. Run ${full} login first, then ${full} host start.`);
    for (const same of ["zeros alpha", "/srv/zeros host", "my-zeros host", `Run ${full} host start.`, "https://github.com/a/zeros link", "Zeros host",
      // The line to paste, for a computer with such a name.
      JSON.stringify({ name: "zeros host", expiresAt: 1, invitation: { version: 1 } })]) expect(named(same, full)).toBe(same);
    const said: unknown[][] = [], log = vi.spyOn(console, "log").mockImplementation((...line) => { said.push(line); });
    onTestFinished(() => { log.mockRestore(); });
    const before = console.error;
    nameCommands(launcher, { home, path });
    // The installer and the program it loads both do this.
    nameCommands(launcher, { home, path });
    console.log('{"next":"zeros setup"}', 3);
    console.error = before;
    expect(said).toEqual([[`{"next":"${full} setup"}`, 3]]);
    expect(JSON.parse(said[0]![0] as string)).toEqual({ next: `${full} setup` });
    chmodSync(launcher, 0o700);
  });
});

describe.runIf(process.platform === "win32")("the name of an installed zeros on Windows", () => {
  async function pc(folder = "Priya") {
    vi.resetModules();
    vi.stubGlobal("__ZEROS_CLI_PLACE__", { place: "alpha", title: "Zeros Alpha" });
    const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "cli-name-"))), home = join(parent, folder), root = join(home, ".local-zeros-alpha", "install"), launcher = join(root, "zeros.cmd");
    onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
    const apps = join(home, "AppData", "Local", "Microsoft", "WindowsApps"), system = join(process.env.SystemRoot!, "System32");
    for (const dir of [root, apps]) mkdirSync(dir, { recursive: true });
    writeFileSync(launcher, "@echo it runs %*\r\n@exit /b 7\r\n");
    const path = `${system};${join(system, "WindowsPowerShell", "v1.0")};${apps.toUpperCase()}\\;`, env = { ...process.env, USERPROFILE: home, PATH: path, Path: path };
    const powershell = (line: string) => spawnSync(join(system, "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-ExecutionPolicy", "Restricted", "-Command", `${line}; exit $LASTEXITCODE`], { env, encoding: "utf8" });
    const command = (line: string) => spawnSync(join(system, "cmd.exe"), ["/d", "/s", "/c", `"${line}"`], { env, encoding: "utf8", windowsVerbatimArguments: true });
    return { home, root, apps, launcher, where: { home, path }, powershell, command, ...await import("../../../cli-name") };
  }
  const ran = (result: { stdout: string; status: number | null }) => [result.stdout.trim(), result.status];

  it("is zeros in both windows once setup made its start file, also in a home folder with other letters", async () => {
    const { apps, home, launcher, where, addStartFile, commandHere, removeStartFile, powershell, command } = await pc("Łukasz O'Brien 測試");
    const full = `& '${launcher.slice(0, -4).replaceAll("'", "''")}'`;
    expect(commandHere(launcher, where)).toBe(full);
    expect(ran(powershell(`${full} setup now`))).toEqual(["it runs setup now", 7]);
    expect(addStartFile(launcher, where)).toBe(true);
    expect([commandHere(launcher, where), ran(powershell("zeros setup now")), ran(command("zeros setup now"))]).toEqual(["zeros", ["it runs setup now", 7], ["it runs setup now", 7]]);
    expect(addStartFile(launcher, where)).toBe(false);
    removeStartFile(launcher, home);
    expect(existsSync(join(apps, "zeros.cmd"))).toBe(false);
  });

  // With a space in the temporary folder's own path only PowerShell takes it, as in the test before.
  it.skipIf(tmpdir().includes(" "))("is the whole path otherwise, as both windows take it, and never ours where something else has the name", async () => {
    const { apps, home, launcher, where, addStartFile, commandHere, removeStartFile, powershell, command, installedLauncher, root } = await pc(), full = launcher.slice(0, -4);
    expect([commandHere(launcher, where), ran(powershell(`${full} whoami`)), ran(command(`${full} whoami`))]).toEqual([full, ["it runs whoami", 7], ["it runs whoami", 7]]);
    expect(addStartFile(launcher, { home, path: "C:\\Windows" })).toBe(false);
    // A script beside it would run first in PowerShell.
    writeFileSync(join(apps, "zeros.ps1"), "");
    expect(addStartFile(launcher, where)).toBe(false);
    rmSync(join(apps, "zeros.ps1"));
    expect(addStartFile(join(home, "..", "elsewhere", "zeros.cmd"), where)).toBe(false);
    addStartFile(launcher, where);
    writeFileSync(join(apps, "zeros.cmd"), "@rem mine\r\n");
    removeStartFile(launcher, home);
    expect([existsSync(join(apps, "zeros.cmd")), commandHere(launcher, where)]).toEqual([true, full]);
    expect(installedLauncher(join(root, "build-7", "zeros.cjs"))).toBe(launcher);
  });
});
