// file-link-v1's worker half against a real checkout: digest and content reads, guarded writes, and links, special
// files and hard links reported without being opened, read through or written through.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { FileLinkFiles } from "../workspace/file-links";
import { commandRunner } from "../workspace/commands";
import { workerChildEnvironment } from "../drivers/shared/agent-environment";

const exec = promisify(execFile);
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const SECRET = "synthetic-delivered-credential";

async function fixture(limits?: { fileBytes: number; frameBytes: number }) {
  const directory = await mkdtemp(join(tmpdir(), "file-link-files-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "checkout"), outside = join(directory, "outside");
  await mkdir(root); await mkdir(outside);
  await writeFile(join(outside, "hosts.yml"), SECRET);
  const git = (...args: string[]) => exec("git", args, { cwd: root, env: workerChildEnvironment(), timeout: 10_000 });
  await git("init", "--initial-branch=main");
  await git("config", "user.name", "Fixture"); await git("config", "user.email", "fixture@example.invalid");
  await writeFile(join(root, "a.md"), "alpha\n"); await git("add", "."); await git("commit", "-m", "initial");
  return { root, outside, git, files: new FileLinkFiles(root, commandRunner(root, {}), limits) };
}

it("reads digests without content and content within maxBytes, never deferring the first file", async () => {
  const f = await fixture();
  await mkdir(join(f.root, "docs"));
  await writeFile(join(f.root, "docs", "b.md"), "beta, with a BOM: \uFEFF and é\n");
  await writeFile(join(f.root, "bin.dat"), Buffer.from([1, 0, 2]));
  const b = await readFile(join(f.root, "docs", "b.md"));
  const digests = await f.files.read({ paths: ["a.md", "docs/b.md", "bin.dat", "gone.md", "docs/gone/c.md"], contents: false });
  expect(digests).toEqual({ state: "ready", files: [
    { path: "a.md", kind: "text", bytes: 6, sha256: sha("alpha\n") },
    { path: "docs/b.md", kind: "text", bytes: b.length, sha256: sha(b) },
    { path: "bin.dat", kind: "binary", bytes: 3 },
    { path: "gone.md", kind: "missing" }, { path: "docs/gone/c.md", kind: "missing" }] });
  const content = await f.files.read({ paths: ["docs/b.md", "a.md"], maxBytes: 1 });
  expect(content).toEqual({ state: "ready", files: [
    { path: "docs/b.md", kind: "text", bytes: b.length, sha256: sha(b), content: b.toString("utf8") },
    { path: "a.md", kind: "deferred" }] });
  expect(Buffer.byteLength((content as any).files[0].content)).toBe(b.length);
});

it("defers what would take a reply past the frame limit, and reports too-large files by size", async () => {
  const f = await fixture({ fileBytes: 50, frameBytes: 256 * 1024 + 30 });
  await writeFile(join(f.root, "b.md"), "\u0001".repeat(10));
  await writeFile(join(f.root, "large.md"), "x".repeat(51));
  // Ten control characters escape to sixty bytes of JSON: past this frame's room after the first file.
  expect(await f.files.read({ paths: ["a.md", "b.md", "large.md"], maxBytes: 1000 })).toEqual({ state: "ready", files: [
    { path: "a.md", kind: "text", bytes: 6, sha256: sha("alpha\n"), content: "alpha\n" },
    { path: "b.md", kind: "deferred" }, { path: "large.md", kind: "too-large", bytes: 51 }] });
});

it("reports links, folders, special files and hard links as unsupported on read and write, and never reaches outside", async () => {
  const f = await fixture();
  await symlink(join(f.outside, "hosts.yml"), join(f.root, "notes.md"));
  await symlink(f.outside, join(f.root, "linked"));
  await symlink("a.md", join(f.root, "inside.md"));
  await mkdir(join(f.root, "folder.md"));
  await exec("mkfifo", [join(f.root, "pipe.md")]);
  await link(join(f.outside, "hosts.yml"), join(f.root, "hard.md"));
  await writeFile(join(f.root, "plain"), "a file where a folder is expected");
  const unsupported = ["notes.md", "linked/hosts.yml", "inside.md", "folder.md", "pipe.md", "hard.md", "plain/x.md"];
  for (const contents of [false, true]) {
    const reply = await f.files.read(contents ? { paths: unsupported, maxBytes: 1_000_000 } : { paths: unsupported, contents: false });
    expect(reply).toEqual({ state: "ready", files: unsupported.map(path => ({ path, kind: "unsupported" })) });
    expect(JSON.stringify(reply)).not.toContain(SECRET);
  }
  const target = sha(SECRET);
  for (const path of unsupported) {
    expect(await f.files.write({ path, mirrorText: "overwritten", expectedSha256: target })).toEqual({ kind: "unsupported", path });
    expect(await f.files.write({ path, mirrorText: "overwritten", expectedMissing: true })).toMatchObject({ kind: "unsupported" });
  }
  // A missing file below a linked folder is never created through it.
  expect(await f.files.write({ path: "linked/new.md", mirrorText: "x", expectedMissing: true })).toEqual({ kind: "unsupported", path: "linked/new.md" });
  expect(await readFile(join(f.outside, "hosts.yml"), "utf8")).toBe(SECRET);
  expect((await readdir(f.outside)).sort()).toEqual(["hosts.yml"]);
  expect((await lstat(join(f.root, "notes.md"))).isSymbolicLink()).toBe(true);
});

it("creates a missing file and its folders, and replaces only the file whose digest the pass read", async () => {
  const f = await fixture();
  expect(await f.files.write({ path: "docs/new/c.md", mirrorText: "gamma\n", expectedMissing: true }))
    .toEqual({ kind: "success", path: "docs/new/c.md", bytes: 6 });
  expect(await readFile(join(f.root, "docs/new/c.md"), "utf8")).toBe("gamma\n");
  // It appeared meanwhile: a create never replaces it.
  expect(await f.files.write({ path: "docs/new/c.md", mirrorText: "other", expectedMissing: true })).toEqual({ kind: "changed", path: "docs/new/c.md" });
  expect(await f.files.write({ path: "a.md", mirrorText: "x", expectedSha256: sha("not what is there") })).toEqual({ kind: "changed", path: "a.md" });
  expect(await f.files.write({ path: "gone.md", mirrorText: "x", expectedSha256: sha("alpha\n") })).toEqual({ kind: "changed", path: "gone.md" });
  expect(await f.files.write({ path: "gone/x.md", mirrorText: "x", expectedSha256: sha("alpha\n") })).toEqual({ kind: "changed", path: "gone/x.md" });
  await chmod(join(f.root, "a.md"), 0o600);
  expect(await f.files.write({ path: "a.md", mirrorText: "alpha 2\n", expectedSha256: sha("alpha\n") })).toEqual({ kind: "success", path: "a.md", bytes: 8 });
  expect(await readFile(join(f.root, "a.md"), "utf8")).toBe("alpha 2\n");
  expect((await stat(join(f.root, "a.md"))).mode & 0o777).toBe(0o600);
  expect(await f.files.write({ path: "a.md", mirrorText: "y".repeat(2_000_001), expectedSha256: sha("alpha 2\n") })).toEqual({ kind: "too-large", path: "a.md", bytes: 2_000_001 });
  // No temporary file is left behind.
  expect((await readdir(f.root)).filter(name => name.startsWith(".zeros-link-"))).toEqual([]);
  expect((await readdir(join(f.root, "docs/new")))).toEqual(["c.md"]);
});

it("waits while Git has work in progress or a requested path is unmerged", async () => {
  const f = await fixture();
  await writeFile(join(f.root, ".git", "MERGE_HEAD"), "0".repeat(40) + "\n");
  expect(await f.files.read({ paths: ["a.md"], contents: false })).toEqual({ state: "git-busy" });
  expect(await f.files.write({ path: "a.md", mirrorText: "x", expectedSha256: sha("alpha\n") })).toEqual({ kind: "git-busy" });
  await rm(join(f.root, ".git", "MERGE_HEAD"));
  await mkdir(join(f.root, ".git", "rebase-merge"));
  expect(await f.files.read({ paths: ["a.md"], contents: false })).toEqual({ state: "git-busy" });
  await rm(join(f.root, ".git", "rebase-merge"), { recursive: true });
  const blob = (await exec("git", ["hash-object", "-w", "a.md"], { cwd: f.root })).stdout.trim();
  const child = execFile("git", ["update-index", "--index-info"], { cwd: f.root });
  child.stdin!.end(`100644 ${blob} 1\tc.md\n100644 ${blob} 2\tc.md\n`);
  await once(child);
  // Only the requested paths count: c.md is unmerged, a.md and c1.md are not.
  expect(await f.files.read({ paths: ["a.md", "c1.md"], contents: false })).toMatchObject({ state: "ready" });
  expect(await f.files.read({ paths: ["a.md", "c.md"], contents: false })).toEqual({ state: "git-busy" });
  expect(await f.files.write({ path: "c.md", mirrorText: "x", expectedMissing: true })).toEqual({ kind: "git-busy" });
});

function once(child: ReturnType<typeof execFile>): Promise<void> {
  return new Promise((resolve, reject) => { child.on("exit", code => code === 0 ? resolve() : reject(new Error(`exit ${code}`))); });
}

it("lists a folder as Git sees it, entering no link and no repository inside, and names what a link can't carry", async () => {
  const f = await fixture(), put = async (path: string | Buffer, text = "x") => {
    const full = Buffer.concat([Buffer.from(`${f.root}/`), Buffer.from(path)]);
    await mkdir(full.subarray(0, full.lastIndexOf(47)), { recursive: true }); await writeFile(full, text);
  };
  for (const path of ["src/kept.ts", "src/deep/[id].tsx", "src/deep/(shop)/@app/page.tsx", "src/gone.ts", "src/.gitignore", "src-other/no.ts", "src/s1/also.ts"]) await put(path);
  await put("src/.gitignore", "build/\n*.log\n");
  await f.git("add", "."); await f.git("commit", "-m", "files");
  await rm(join(f.root, "src/gone.ts"));
  for (const path of ["src/new ü.ts", "src/build/out.js", "src/a.log", "src/.env", "src/prod.key", "src/line\nbreak.ts", "src/back\\slash.ts", "src/end."]) await put(path);
  await put(Buffer.from([...Buffer.from("src/bad-"), 0xff]));
  await symlink("../outside", join(f.root, "src/away"));
  await mkdir(join(f.root, "src/inner")); await exec("git", ["init"], { cwd: join(f.root, "src/inner"), env: workerChildEnvironment() });
  await put("src/inner/theirs.ts");
  const listed = await f.files.list("src");
  if (listed.state !== "ready") throw new Error(listed.state);
  expect([...listed.files].sort()).toEqual(["src/away", "src/deep/(shop)/@app/page.tsx", "src/deep/[id].tsx", "src/inner", "src/kept.ts", "src/new ü.ts", "src/s1/also.ts"].sort());
  expect([...listed.refused].sort()).toEqual(["src/back\\slash.ts", "src/bad-\ufffd", "src/end.", "src/line\\u{a}break.ts"].sort());
  // The link and the repository are answered for when they are read.
  expect(await f.files.read({ paths: ["src/away", "src/inner"], contents: false }, true)).toEqual({ state: "ready", files: [{ path: "src/away", kind: "unsupported", link: true }, { path: "src/inner", kind: "unsupported" }] });
  expect(await f.files.read({ paths: ["src/away", "src/away/x"], contents: false })).toEqual({ state: "ready", files: [{ path: "src/away", kind: "unsupported" }, { path: "src/away/x", kind: "unsupported" }] });
  // Never a pattern: each folder is that folder.
  await put("src/[s]/one.ts");
  expect(await f.files.list("src/[s]")).toEqual({ state: "ready", files: ["src/[s]/one.ts"], refused: [] });
  for (const folder of ["src/away", "src/away/deeper"]) expect(await f.files.list(folder), folder).toEqual({ state: "unsupported", link: true });
  for (const folder of ["src/kept.ts", "src/inner"]) expect(await f.files.list(folder), folder).toEqual({ state: "unsupported" });
  expect(await f.files.list("src/nowhere")).toEqual({ state: "missing" });
});

it("treats a submodule as one entry of its folder", async () => {
  const f = await fixture(), other = join(f.outside, "module");
  await mkdir(other); const there = (...args: string[]) => exec("git", args, { cwd: other, env: workerChildEnvironment() });
  await there("init"); await there("-c", "user.name=F", "-c", "user.email=f@example.invalid", "commit", "--allow-empty", "-m", "one");
  await f.git("-c", "protocol.file.allow=always", "submodule", "add", other, "libs/module");
  await writeFile(join(f.root, "libs/own.ts"), "x");
  const listed = await f.files.list("libs");
  expect(listed).toEqual({ state: "ready", files: expect.arrayContaining(["libs/module", "libs/own.ts"]), refused: [] });
  expect((listed as { files: string[] }).files).toHaveLength(2);
  expect(await f.files.list("libs/module")).toEqual({ state: "unsupported" });
});

it("ends the listing at one file too many, however large the folder is", async () => {
  const f = await fixture();
  await mkdir(join(f.root, "src"));
  const add = (from: number, to: number) => Promise.all(Array.from({ length: to - from }, (_, i) => writeFile(join(f.root, "src", `f${from + i}.ts`), "")));
  await add(0, 500);
  expect(await f.files.list("src")).toMatchObject({ state: "ready", files: { length: 500 } });
  // What a link leaves out on purpose doesn't count.
  await mkdir(join(f.root, "src/.cache")); await mkdir(join(f.root, "src/node_modules"));
  for (const path of [".env", "prod.key", ".cache/a", "node_modules/b.js"]) await writeFile(join(f.root, "src", path), "");
  expect(await f.files.list("src")).toMatchObject({ state: "ready", files: { length: 500 }, refused: [] });
  await add(500, 501);
  expect(await f.files.list("src")).toEqual({ state: "too-many" });
  await rm(join(f.root, "src", "f7.ts"));
  expect(await f.files.list("src")).toMatchObject({ state: "ready" });
});

it("answers a file that changes while it is read for that file only, to a client of the newer kind", async () => {
  const f = await fixture();
  await writeFile(join(f.root, "b.md"), "beta\n");
  const files = f.files as unknown as { content(dir: unknown, name: string, info: unknown): Promise<Buffer> }, content = files.content.bind(f.files);
  let changes = true;
  files.content = async (dir, name, info) => { if (changes && name === "a.md") await writeFile(join(f.root, "a.md"), `${Math.random()}\n`); return content(dir, name, info); };
  expect(await f.files.read({ paths: ["a.md", "b.md"], contents: false })).toEqual({ state: "changing" });
  expect(await f.files.read({ paths: ["a.md", "b.md"], contents: false }, true)).toMatchObject({ state: "ready", files: [{ path: "a.md", kind: "changing" }, { path: "b.md", kind: "text" }] });
  changes = false;
  expect(await f.files.read({ paths: ["a.md", "b.md"], contents: false }, true)).toMatchObject({ state: "ready", files: [{ kind: "text" }, { kind: "text" }] });
});
