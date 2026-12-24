import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
