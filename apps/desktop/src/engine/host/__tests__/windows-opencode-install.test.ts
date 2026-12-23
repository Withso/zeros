import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { openCodeHostRuntime } from "../../agents/adapters/opencode/runtime";
import { agentCli } from "../agent-cli";
import { managedOpenCode } from "./managed-opencode";
import { HostAgentInventory } from "../agent-inventory";
import { prepareHostSignIn } from "../agent-sign-in";
import { inspectWindowsManagedFile, windowsManagedRoot } from "../windows-managed-runtime";

// Opt-in on Windows x64: ZEROS_TEST_OPENCODE_WINDOWS_ARCHIVE names a local copy of
// @opencode/cli-windows-x64 2.4.4. Served in place of the registry; the real tar.exe,
// access-list checks and opencode.exe run.
const archive = process.env.ZEROS_TEST_OPENCODE_WINDOWS_ARCHIVE;
const target = openCodeHostRuntime.targets["win32-x64"]!;

function powershell(script: string, path: string) {
  const system = process.env.SystemRoot!;
  return execFileSync(join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", input: path, windowsHide: true }).trim();
}
const sddl = (path: string) => powershell("[IO.Directory]::GetAccessControl([Console]::In.ReadToEnd()).Sddl", path);
const grantEveryoneRead = (path: string) => execFileSync("icacls", [path, "/grant", "*S-1-1-0:(R)"], { windowsHide: true });

describe.runIf(process.platform === "win32" && process.arch === "x64" && !!archive)("managed OpenCode on a Windows x64 host", () => {
  function prepare(serve: (bytes: Buffer) => Buffer = bytes => bytes) {
    const home = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), "zwo-")));
    onTestFinished(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
    const bytes = readFileSync(archive!);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Uint8Array(serve(bytes))));
    onTestFinished(() => fetch.mockRestore());
    const lines: string[] = [];
    const io = { home, out: (line: string) => lines.push(line), interactive: false };
    const base = join(home, ".zeros-host");
    const managed = managedOpenCode(home)!;
    const inventory = (other?: string) => new HostAgentInventory({ home, searchPath: async () => "", signIn: async () => "configured",
      search: async name => ({ filename: name === "opencode" ? other ?? null : null, untrusted: false }) });
    const row = async (other?: string) => {
      const listed = inventory(other);
      return { row: (await listed.list()).agents.find(agent => agent.provider === "opencode")!, runtime: listed.runtime("opencode") };
    };
    return { home, base, managed, fetch, lines, row, inventory, install: () => agentCli(["install", "opencode"], io) };
  }

  it("installs the verified opencode.exe into private storage once, then reuses it", async () => {
    const { base, managed, fetch, install, row } = prepare();
    expect(managed.executable).toBe(join(base, "agent-runtimes", "opencode", "2.4.4", "win32-x64", "package", "bin", "opencode.exe"));
    expect(await install()).toBe(0);
    expect(createHash("sha256").update(readFileSync(managed.executable)).digest("hex")).toBe(target.executableSha256);
    await expect(inspectWindowsManagedFile(base, managed.executable)).resolves.toBeUndefined();
    expect(await install()).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    const { row: listed, runtime } = await row();
    expect(listed).toMatchObject({ runtime: { source: "managed", version: "2.4.4" }, unavailable: [] });
    expect(runtime).toMatchObject({ executable: managed.executable, sha256: target.executableSha256 });
    expect(readdirSync(dirname(managed.root)).filter(name => name.startsWith(".install-"))).toEqual([]);
  }, 300_000);

  it("refuses a download that isn't the pinned archive, publishes nothing, and installs cleanly on retry", async () => {
    let corrupt = true;
    const { managed, install } = prepare(bytes => {
      if (!corrupt) return bytes;
      const copy = Buffer.from(bytes);
      copy[copy.length >> 1]! ^= 1;
      return copy;
    });
    expect(await install()).toBe(1);
    expect(existsSync(managed.root)).toBe(false);
    expect(readdirSync(dirname(managed.root)).filter(name => name.startsWith(".install-"))).toEqual([]);
    corrupt = false;
    expect(await install()).toBe(0);
  }, 300_000);

  it("refuses a changed opencode.exe on reuse without falling back to another OpenCode", async () => {
    const { home, managed, install, row, fetch } = prepare();
    expect(await install()).toBe(0);
    const other = join(home, ".local", "bin", "opencode.exe");
    mkdirSync(dirname(other), { recursive: true });
    copyFileSync(managed.executable, other);
    appendFileSync(managed.executable, Buffer.from([0]));
    expect(await install()).toBe(1);
    const { row: listed, runtime } = await row(other);
    expect(listed.unavailable).toContain("changed");
    expect(runtime).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  }, 300_000);

  it("refuses a previously private installation after another account gains read access", async () => {
    const { install, managed, row, fetch } = prepare();
    expect(await install()).toBe(0);
    const bin = dirname(managed.executable);
    grantEveryoneRead(bin);
    const loosened = sddl(bin);
    expect(await install()).toBe(1);
    expect(fetch).toHaveBeenCalledOnce();
    expect((await row()).row.unavailable).toContain("untrusted-location");
    expect(sddl(bin)).toBe(loosened);
  }, 300_000);

  it("refuses an existing root with inherited permissions before downloading or changing it", async () => {
    const { base, install, fetch } = prepare();
    const root = windowsManagedRoot(base);
    mkdirSync(root, { recursive: true });
    const inherited = sddl(root);
    expect(await install()).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(readdirSync(root)).toEqual([]);
    expect(sddl(root)).toBe(inherited);
  }, 300_000);

  it("refuses a session start and sign-in on a pinned runtime whose storage another account can now read", async () => {
    const { base, managed, install, inventory } = prepare();
    expect(await install()).toBe(0);
    const listed = inventory();
    await listed.list();
    const runtime = listed.runtime("opencode")!;
    expect(runtime).toMatchObject({ executable: managed.executable, windowsStore: base });
    const signIn = listed.signInTarget("opencode")!;
    await expect(inspectWindowsManagedFile(runtime.windowsStore!, runtime.executable)).resolves.toBeUndefined();
    const bin = dirname(managed.executable);
    grantEveryoneRead(bin);
    const loosened = sddl(bin);
    // What a session start checks before it verifies and spawns the pinned file.
    await expect(inspectWindowsManagedFile(runtime.windowsStore!, runtime.executable)).rejects.toThrow();
    const spawn = vi.fn();
    expect(await prepareHostSignIn("opencode", signIn, { spawn })).toBeNull();
    expect(spawn).not.toHaveBeenCalled();
    listed.invalidate();
    expect((await listed.list()).agents.find(agent => agent.provider === "opencode")?.unavailable).toContain("changed");
    expect(listed.runtime("opencode")).toBeUndefined();
    expect(sddl(bin)).toBe(loosened);
  }, 300_000);

  it("installs the current version beside an older one and leaves the older one alone", async () => {
    const { base, install, managed } = prepare();
    expect(await install()).toBe(0);
    const older = join(windowsManagedRoot(base), "opencode", "2.4.3", "win32-x64", "package", "bin");
    mkdirSync(older, { recursive: true });
    writeFileSync(join(older, "opencode.exe"), "older");
    rmSync(managed.root, { recursive: true, force: true });
    expect(await install()).toBe(0);
    expect(readFileSync(join(older, "opencode.exe"), "utf8")).toBe("older");
  }, 300_000);
});
