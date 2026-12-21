import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveAcpRuntime } from "../../agents/adapters/acp/runtime";
import { openCodeHostRuntime, openCodeRuntime } from "../../agents/adapters/opencode/runtime";
import { HostAgentInventory } from "../agent-inventory";
import { managedOpenCode } from "../agent-cli";
import { assertWindowsManagedFile, prepareWindowsManagedFolder, windowsManagedRoot, windowsTar } from "../windows-managed-runtime";

function folder() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "zwm-"));
  onTestFinished(() => { execFileSync("chmod", ["-R", "u+rwX", dir]); rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

/** Records what the native access-list checks were asked, and refuses what `refuse` names. */
function storage(refuse: (root: string, children: string[]) => boolean = () => false) {
  const created: string[] = [], asserted: [string, string[]][] = [];
  return {
    created, asserted,
    deps: {
      create(root: string) { created.push(root); mkdirSync(root); },
      assert(root: string, children: string[]) {
        asserted.push([root, children]);
        if (refuse(root, children)) throw new Error("not private");
      },
    },
  };
}

describe("OpenCode's Windows x64 host runtime", () => {
  it("pins the published @opencode/cli-windows-x64 2.4.4 archive and its opencode.exe for hosts only", () => {
    expect(openCodeHostRuntime.version).toBe("2.4.4");
    expect(openCodeHostRuntime.targets["win32-x64"]).toEqual({
      archiveUrl: "https://registry.npmjs.org/@opencode/cli-windows-x64/-/cli-windows-x64-2.4.4.tgz",
      executablePath: "package/bin/opencode.exe",
      integrity: "sha512-8Hvn4pQEMA3eomp4q9yh6JARa2erqI0ViOWVSUWSvIZfG/4+8tujsbpsG/dcmMfzX7FzoX940xQMHTzR7sjkjg==",
      executableSha256: "09325decbff4915a45a2ec626b32eccfdee5579db088a6e8271c3d3ec11db824",
    });
    for (const platform of Object.keys(openCodeRuntime.targets))
      expect(openCodeHostRuntime.targets[platform]).toBe(openCodeRuntime.targets[platform]);
    // Local desktop still manages no OpenCode on Windows.
    expect(openCodeRuntime.targets["win32-x64"]).toBeUndefined();
  });

  it("extracts with Windows' own tar.exe and nothing from the caller's PATH", () => {
    expect(windowsTar("C:\\Windows")).toEqual({
      command: "C:\\Windows\\System32\\tar.exe", env: { SystemRoot: "C:\\Windows", PATH: "C:\\Windows\\System32" },
    });
    for (const system of [undefined, "", "D:\\Apps", "\\\\server\\Windows", "C:\\Windows\\..\\Users"]) expect(() => windowsTar(system)).toThrow();
  });
});

describe("Windows managed runtime storage", () => {
  it("creates a missing private folder, then the version folders inside it, and checks them all natively", async () => {
    const base = join(folder(), ".zeros-host");
    const check = storage();
    const target = join(windowsManagedRoot(base), "opencode", "2.4.4");
    await prepareWindowsManagedFolder(base, target, check.deps);
    const root = join(base, "agent-runtimes");
    expect(windowsManagedRoot(base)).toBe(root);
    expect(check.created).toEqual([root]);
    expect(check.asserted).toEqual([[root, []], [root, [join(root, "opencode"), target]]]);
    expect(statSync(target).isDirectory()).toBe(true);
  });

  it("checks an existing private folder without recreating or changing it", async () => {
    const base = join(folder(), ".zeros-host");
    const root = windowsManagedRoot(base);
    mkdirSync(root, { recursive: true, mode: 0o750 });
    const check = storage();
    await prepareWindowsManagedFolder(base, join(root, "opencode", "2.4.4"), check.deps);
    expect(check.created).toEqual([]);
    expect(statSync(root).mode & 0o777).toBe(0o750);
  });

  it("refuses an existing folder that isn't private, and creates nothing inside it", async () => {
    const base = join(folder(), ".zeros-host");
    const root = windowsManagedRoot(base);
    mkdirSync(root, { recursive: true, mode: 0o755 });
    const check = storage(target => target === root);
    await expect(prepareWindowsManagedFolder(base, join(root, "opencode", "2.4.4"), check.deps)).rejects.toThrow();
    expect(check.created).toEqual([]);
    expect(readdirSync(root)).toEqual([]);
    expect(statSync(root).mode & 0o777).toBe(0o755);
  });

  it("refuses a linked or non-folder base or root, and a target outside it", async () => {
    const dir = folder();
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere);
    const linkedBase = join(dir, "linked");
    symlinkSync(elsewhere, linkedBase);
    await expect(prepareWindowsManagedFolder(linkedBase, join(windowsManagedRoot(linkedBase), "opencode"), storage().deps)).rejects.toThrow();
    const base = join(dir, ".zeros-host");
    mkdirSync(base);
    symlinkSync(elsewhere, windowsManagedRoot(base));
    await expect(prepareWindowsManagedFolder(base, join(windowsManagedRoot(base), "opencode"), storage().deps)).rejects.toThrow();
    const fileBase = join(dir, "file-base");
    mkdirSync(fileBase);
    writeFileSync(windowsManagedRoot(fileBase), "");
    await expect(prepareWindowsManagedFolder(fileBase, join(windowsManagedRoot(fileBase), "opencode"), storage().deps)).rejects.toThrow();
    const clean = join(dir, "clean");
    for (const outside of [clean, join(clean, "agent-runtimes", "..", "x"), join(dir, "other")])
      await expect(prepareWindowsManagedFolder(clean, outside, storage().deps)).rejects.toThrow();
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("uses a folder another start created at the same moment", async () => {
    const base = join(folder(), ".zeros-host");
    mkdirSync(base);
    const check = storage();
    const racing = { ...check.deps, create(root: string) { mkdirSync(root); throw new Error("moved first"); } };
    await prepareWindowsManagedFolder(base, join(windowsManagedRoot(base), "opencode"), racing);
    expect(check.asserted).toHaveLength(2);
  });

  it("checks every folder from the private root down to a managed file", () => {
    const base = join(folder(), ".zeros-host");
    const root = windowsManagedRoot(base);
    const file = join(root, "opencode", "2.4.4", "win32-x64", "package", "bin", "opencode.exe");
    const check = storage();
    assertWindowsManagedFile(base, file, check.deps);
    expect(check.asserted).toEqual([[root, [
      join(root, "opencode"), join(root, "opencode", "2.4.4"), join(root, "opencode", "2.4.4", "win32-x64"),
      join(root, "opencode", "2.4.4", "win32-x64", "package"), join(root, "opencode", "2.4.4", "win32-x64", "package", "bin"), file,
    ]]]);
    for (const outside of [root, join(base, "agents.json"), join(root, "..", "elsewhere.exe")])
      expect(() => assertWindowsManagedFile(base, outside, storage().deps)).toThrow();
    expect(() => assertWindowsManagedFile(base, file, storage(() => true).deps)).toThrow();
  });
});

const target = openCodeRuntime.targets[process.platform + "-" + process.arch];

describe.runIf(!!target && process.platform !== "win32")("a host install protected by an access list", () => {
  function archive(home: string) {
    const source = `#!/bin/sh\ntest "$1" = "--version" && { echo "opencode v${openCodeRuntime.version}"; exit 0; }\n`;
    mkdirSync(join(home, "package", "bin"), { recursive: true });
    writeFileSync(join(home, "package", "bin", "opencode"), source, { mode: 0o755 });
    const tar = execFileSync("tar", ["-czf", "-", target!.executablePath], { cwd: home });
    const integrity = "sha512-" + createHash("sha512").update(tar).digest("base64");
    const manifest = { ...openCodeRuntime, targets: { [process.platform + "-" + process.arch]: { ...target!, integrity } } };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Uint8Array(tar)));
    onTestFinished(() => fetch.mockRestore());
    return manifest;
  }

  it("extracts with the given tar and leaves mode bits alone", async () => {
    const home = folder();
    const runtime = archive(home);
    const tar = join(home, "tar-wrapper");
    writeFileSync(tar, `#!/bin/sh\ntouch "${join(home, "tar-ran")}"\nexec /usr/bin/tar "$@"\n`, { mode: 0o700 });
    const dataDir = join(home, "data");
    const { executable } = await resolveAcpRuntime({ id: "opencode", runtime }, undefined, undefined, {
      cwd: home, dataDir, tar: { command: tar, env: { PATH: "/usr/bin:/bin" } }, protectedBy: "access-list",
      // Windows runs a file without an execute bit; this stand-in needs one.
      trusted: async file => { chmodSync(file, 0o700); return true; },
    });
    expect(existsSync(join(home, "tar-ran"))).toBe(true);
    expect(statSync(executable).mode & 0o222).not.toBe(0);
    expect(statSync(join(executable, "..")).mode & 0o200).not.toBe(0);
  });
});

describe.runIf(!!target)("a Windows host's inventory of its managed OpenCode", () => {
  function installed() {
    const home = folder();
    const managed = managedOpenCode(home)!;
    mkdirSync(join(managed.executable, ".."), { recursive: true });
    const source = `#!/bin/sh\necho "opencode v${openCodeRuntime.version}"\n`;
    writeFileSync(managed.executable, source, { mode: 0o755 });
    const original = target!.executableSha256;
    target!.executableSha256 = createHash("sha256").update(source).digest("hex");
    onTestFinished(() => { target!.executableSha256 = original; });
    const other = join(home, "other-opencode");
    writeFileSync(other, source, { mode: 0o755 });
    const version = vi.fn(async () => openCodeRuntime.version);
    let refuse = false;
    const checked: string[] = [];
    const inventory = new HostAgentInventory({
      home, platform: "win32", searchPath: async () => "", signIn: async () => "configured", managed: () => undefined, version,
      search: async name => ({ filename: name === "opencode" ? other : null, untrusted: false }),
      windowsStorage: (base, file) => { checked.push(file); if (refuse) throw new Error("not private"); expect(base).toBe(join(home, ".zeros-host")); },
    });
    const row = async () => (await inventory.list()).agents.find(agent => agent.provider === "opencode")!;
    return { managed, inventory, version, checked, row, refuse: () => { refuse = true; } };
  }

  it("uses it once its storage passes the native check", async () => {
    const { managed, inventory, checked, row } = installed();
    expect(await row()).toMatchObject({ runtime: { source: "managed", version: openCodeRuntime.version }, unavailable: [] });
    expect(inventory.runtime("opencode")?.executable).toBe(managed.executable);
    expect(checked).toContain(managed.executable);
  });

  it("refuses storage that isn't private, without probing it or falling back to another OpenCode", async () => {
    const { managed, inventory, version, refuse, row } = installed();
    refuse();
    expect((await row()).unavailable).toContain("untrusted-location");
    expect(version).not.toHaveBeenCalledWith("opencode", managed.executable);
    expect(inventory.runtime("opencode")).toBeUndefined();
    expect(inventory.signInTarget("opencode")).toBeUndefined();
  });

  it("stops using a pinned runtime once its storage no longer passes", async () => {
    const { inventory, refuse, row } = installed();
    expect((await row()).unavailable).toEqual([]);
    refuse();
    inventory.invalidate();
    expect((await row()).unavailable).toContain("changed");
    expect(inventory.runtime("opencode")).toBeUndefined();
  });
});

describe.runIf(!!target && process.platform !== "win32")("a managed OpenCode on macOS or Linux", () => {
  it("never asks for the Windows storage check", async () => {
    const home = folder();
    const managed = managedOpenCode(home)!;
    mkdirSync(join(managed.executable, ".."), { recursive: true });
    const source = `#!/bin/sh\necho "opencode v${openCodeRuntime.version}"\n`;
    writeFileSync(managed.executable, source, { mode: 0o755 });
    const original = target!.executableSha256;
    target!.executableSha256 = createHash("sha256").update(source).digest("hex");
    onTestFinished(() => { target!.executableSha256 = original; });
    chmodSync(home, 0o700);
    const windowsStorage = vi.fn();
    const inventory = new HostAgentInventory({ home, searchPath: async () => "", signIn: async () => "configured", managed: () => undefined,
      version: async () => openCodeRuntime.version, search: async () => ({ filename: null, untrusted: false }), windowsStorage });
    expect((await inventory.list()).agents.find(agent => agent.provider === "opencode")?.unavailable).toEqual([]);
    expect(windowsStorage).not.toHaveBeenCalled();
  });
});
