import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentFolder, installAgent } from "../../host/agent-install";
import type { AgentRelease } from "../../host/agent-releases";
import { resolveAcpRuntime } from "../adapters/acp/runtime";
import { prepareOpenCodePermissions } from "../adapters/opencode/permission-defaults";
import { renameReadOnlyFolder } from "../rename-folder";

// As macOS 15 does it: a folder that its owner can't write in isn't renamed, also not inside the same parent.
vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rename: async (from: string, to: string) => {
    const info = await fs.lstat(from);
    if (info.isDirectory() && !(info.mode & 0o200)) throw Object.assign(new Error(`EACCES: permission denied, rename '${from}'`), { code: "EACCES" });
    return fs.rename(from, to);
  } };
});

const unix = it.skipIf(process.platform === "win32"), platform = Object.getOwnPropertyDescriptor(process, "platform")!;
let at: string;
beforeEach(async () => { at = await mkdtemp(join(await realpath(tmpdir()), "zeros-macos-15-")); });
afterEach(async () => {
  Object.defineProperty(process, "platform", platform);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  const open = async (folder: string): Promise<void> => { await chmod(folder, 0o700); for (const entry of await readdir(folder, { withFileTypes: true })) if (entry.isDirectory()) await open(join(folder, entry.name)); };
  await open(at);
  await rm(at, { recursive: true, force: true });
});
const mode = async (path: string) => (await stat(path)).mode & 0o777;

unix("renames a read-only folder, which stays read-only, and leaves everything else as it is", async () => {
  const [from, to] = [join(at, "a"), join(at, "b")];
  await mkdir(from);
  await writeFile(join(from, "file"), "x", { mode: 0o444 });
  await chmod(from, 0o555);
  await expect(rename(from, to)).rejects.toThrow("EACCES");
  await renameReadOnlyFolder(from, to, "darwin");
  expect([await mode(to), await mode(join(to, "file")), await readdir(at)]).toEqual([0o555, 0o444, ["b"]]);
  // Another one is there already: it's told as ever, and nothing of it is touched.
  await mkdir(from);
  await writeFile(join(from, "file"), "y");
  await chmod(from, 0o555);
  await expect(renameReadOnlyFolder(from, to, "darwin")).rejects.toMatchObject({ code: expect.stringMatching(/ENOTEMPTY|EEXIST|EACCES/) });
  expect([await mode(to), await readFile(join(to, "file"), "utf8")]).toEqual([0o555, "x"]);
  // A link is renamed itself. What it leads to keeps its rights.
  await symlink(to, join(at, "link"));
  await renameReadOnlyFolder(join(at, "link"), join(at, "moved"), "darwin");
  expect([(await lstat(join(at, "moved"))).isSymbolicLink(), await mode(to)]).toEqual([true, 0o555]);
});

unix("installs an agent on a Mac with macOS 15, and replaces a damaged one there", async () => {
  const program = "#!/bin/sh\necho '2.0.0 (Claude Code)'\n", sha256 = createHash("sha256").update(program).digest("hex");
  const release: AgentRelease = { version: "2.0.0", system: "here", url: "https://maker.invalid/claude", bytes: program.length, digest: ["sha256", sha256], unpackedBytes: 0, executable: "claude", executableSha256: sha256, hosts: ["maker.invalid"] };
  vi.stubGlobal("fetch", async () => new Response(program));
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  const folder = agentFolder(at, "claude", release), install = () => installAgent("claude", { home: at, releases: [release] });
  await install();
  expect([await mode(folder), await readFile(join(folder, "claude"), "utf8")]).toEqual([0o555, program]);
  await chmod(join(folder, "claude"), 0o755);
  await writeFile(join(folder, "claude"), "broken");
  await chmod(folder, 0o555);
  await install();
  expect([await mode(folder), await readFile(join(folder, "claude"), "utf8"), await readdir(join(folder, ".."))]).toEqual([0o555, program, ["here"]]);
});

unix("prepares OpenCode on a Mac with macOS 15, twice at once, and after it was cut off in between", async () => {
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  const [first, second] = await Promise.all([prepareOpenCodePermissions(at), prepareOpenCodePermissions(at)]), folder = fileURLToPath(first);
  expect([second, await mode(folder)]).toEqual([first, 0o555]);
  await chmod(folder, 0o755);
  expect(await prepareOpenCodePermissions(at)).toBe(first);
  expect(await mode(folder)).toBe(0o555);
  // Others may never write in it.
  await chmod(folder, 0o775);
  await expect(prepareOpenCodePermissions(at)).rejects.toThrow(/OpenCode permission defaults/);
});

unix("installs a program for an agent of the app on a Mac with macOS 15", async () => {
  const source = join(at, "source"), executablePath = "package/bin/fixture", archive = join(at, "fixture.tgz");
  await mkdir(dirname(join(source, executablePath)), { recursive: true });
  await writeFile(join(source, executablePath), "#!/bin/sh\necho fixture-2.12.1\n", { mode: 0o755 });
  execFileSync("tar", ["-czf", archive, "-C", source, executablePath]);
  const bytes = await readFile(archive), integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  vi.stubGlobal("fetch", async () => new Response(new Uint8Array(bytes)));
  vi.stubEnv("ZEROS_DATA_DIR", at);
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  const { executable, version } = await resolveAcpRuntime({ id: "fixture", runtime: { version: "2.12.1", minimumVersion: "2.3.1",
    targets: { [`darwin-${process.arch}`]: { executablePath, archiveUrl: "https://runtime.example/fixture.tgz", integrity } } } });
  expect([version, await mode(executable), await mode(join(at, "agent-runtimes/fixture/2.12.1", `darwin-${process.arch}`))]).toEqual(["2.12.1", 0o555, 0o555]);
});
