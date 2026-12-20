import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, fstatSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import * as gitExec from "../../git/git-exec";
import * as bounded from "../../files/bounded-read-sync";
import { readCopyManifest } from "../copy-manifest";

const allowed = () => true;
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function checkout() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-copy-")));
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
  const root = join(dir, "repo");
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd: root, env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "-q", "-b", "main");
  const put = (path: string, data: string | Buffer = path) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
    return file;
  };
  return { root, put, git };
}

it("inventories working bytes, new Design source and binary assets deterministically without touching the index", async () => {
  const { root, put, git } = checkout();
  put("tracked", "committed");
  put("deleted");
  git("add", ".");
  git("commit", "-qm", "base");
  put("tracked", "staged");
  git("add", "tracked");
  put("tracked", "edited");
  rmSync(join(root, "deleted"));
  const page = "Design/pages/hero/index.html";
  put(page, "<main>draft</main>");
  const binary = Buffer.from([0, 255, 7]);
  put("Design/assets/icon.png", binary);
  put("Design/meta/design.toml", "");
  chmodSync(put("run", "echo hi"), 0o755);
  const index = readFileSync(join(root, ".git", "index"));
  const manifest = await readCopyManifest(root, allowed);
  expect(manifest.files).toEqual([
    { path: "Design/assets/icon.png", bytes: 3, executable: false, sha256: sha(binary) },
    { path: "Design/meta/design.toml", bytes: 0, executable: false, sha256: sha("") },
    { path: page, bytes: 18, executable: false, sha256: sha("<main>draft</main>") },
    { path: "run", bytes: 7, executable: process.platform !== "win32", sha256: sha("echo hi") },
    { path: "tracked", bytes: 6, executable: false, sha256: sha("edited") },
  ]);
  expect(manifest.totalBytes).toBe(34);
  expect(manifest.excluded).toContainEqual({ path: "deleted", reason: "deleted" });
  expect(manifest.sourceRevision).toMatch(/^[a-f0-9]{64}$/);
  expect(await readCopyManifest(root, allowed)).toEqual(manifest);
  expect(readFileSync(join(root, ".git", "index"))).toEqual(index);
  expect(JSON.stringify(manifest)).not.toContain(root);
  put("tracked", "change");
  expect((await readCopyManifest(root, allowed)).sourceRevision).not.toBe(manifest.sourceRevision);
});

it("omits ignored work, private settings and credentials even when tracked or disguised as ordinary source", async () => {
  const { root, put, git } = checkout();
  put(".gitignore", "scratch.txt\n");
  put("scratch.txt");
  put(".env.example", "PORT=8080");
  const hidden = [".env.local", ".zeros/settings.toml", ".zeros/settings.local.toml", ".mcp.json",
    ".context/notes", ".ssh/id_ed25519", "nested/credentials.json", "a.key"];
  for (const file of hidden) put(file);
  git("add", "-f", "--", ...hidden);
  const token = "ghp_" + "A".repeat(36);
  put("notes.md", "a".repeat(65530) + " " + token);
  put("config.txt", "-----BEGIN " + "PRIVATE KEY-----");
  const manifest = await readCopyManifest(root, allowed);
  expect(manifest.files.map(file => file.path)).toEqual([".env.example", ".gitignore"]);
  expect(manifest.excluded.map(file => file.path)).toEqual(expect.arrayContaining([...hidden, "notes.md", "config.txt", "scratch.txt"]));
  expect(JSON.stringify(manifest)).not.toContain(token);
  expect(manifest.files.every(file => !file.path.startsWith(".git/"))).toBe(true);
});

it.skipIf(process.platform === "win32")("never opens a link, a tracked path through a link, a hard link or a FIFO", async () => {
  const { root, put, git } = checkout();
  put("parent/item");
  put("pipe");
  git("add", ".");
  renameSync(join(root, "parent"), join(root, "..", "outside"));
  symlinkSync("../outside", join(root, "parent"));
  symlinkSync("../outside/item", join(root, "alias"));
  linkSync(join(root, "..", "outside/item"), join(root, "hard"));
  rmSync(join(root, "pipe"));
  execFileSync("mkfifo", [join(root, "pipe")]);
  const manifest = await readCopyManifest(root, allowed);
  expect(manifest.files).toEqual([]);
  expect(manifest.excluded).toEqual(expect.arrayContaining([
    { path: "parent/item", reason: "symlink" }, { path: "alias", reason: "symlink" },
    { path: "hard", reason: "hardlink" }, { path: "pipe", reason: "special" },
  ]));
});

it.each([{ fileBytes: 2 }, { totalBytes: 4 }, { totalFiles: 1 }])("refuses overflow without a partial manifest for %j", async limits => {
  const { root, put } = checkout();
  put("one", "123"); put("two", "45");
  await expect(readCopyManifest(root, allowed, limits)).rejects.toMatchObject({ code: "too_large" });
});

it.skipIf(process.platform === "win32").each(["CON.txt", "out.", "git~1", "AUX", "repo~1.txt"])("blocks the nonportable filename %s", async name => {
  const { root, put } = checkout();
  put(name);
  await expect(readCopyManifest(root, allowed)).rejects.toMatchObject({ code: "nonportable" });
});

it.skipIf(process.platform !== "linux")("rejects traversal spellings and collisions including parent folders", async () => {
  const { root, put } = checkout();
  const unsafe = put("..\\outside");
  await expect(readCopyManifest(root, allowed)).rejects.toMatchObject({ code: "nonportable" });
  rmSync(unsafe);
  put("src/one");
  put("SRC/two");
  await expect(readCopyManifest(root, allowed)).rejects.toMatchObject({ code: "collision" });
});

it("fails closed before enumeration and after a descriptor opens", async () => {
  const { root, put } = checkout();
  put("item", Buffer.alloc(150_000));
  await expect(readCopyManifest(root, () => false)).rejects.toMatchObject({ code: "unauthorized" });
  const opens = vi.spyOn(bounded, "openBoundedFileSync");
  onTestFinished(() => { opens.mockRestore(); });
  await expect(readCopyManifest(root, () => opens.mock.calls.length === 0)).rejects.toMatchObject({ code: "unauthorized" });
});

it.each(["overwrite", "replace", "insert"])("blocks a source change during the read (%s)", async action => {
  const { root, put } = checkout();
  const file = put("item", "before");
  const opens = vi.spyOn(bounded, "openBoundedFileSync");
  onTestFinished(() => { opens.mockRestore(); });
  let changed = false;
  await expect(readCopyManifest(root, () => {
    if (opens.mock.calls.length && !changed) {
      changed = true;
      if (action === "replace") renameSync(file, join(root, "..", "old"));
      put(action === "insert" ? "new" : "item", "edited");
    }
    return true;
  })).rejects.toMatchObject({ code: "changed" });
});

it("keeps ordinary types and contact text and refuses to expose a token in a filename", async () => {
  const { root, put } = checkout();
  put("user.ts", "interface Login { token: string; email: string } // sample@example.invalid");
  expect((await readCopyManifest(root, allowed)).files.map(file => file.path)).toEqual(["user.ts"]);
  put("ghp_" + "A".repeat(36), "ordinary");
  await expect(readCopyManifest(root, allowed)).rejects.toMatchObject({ code: "nonportable" });
});

it("reports private sync state and nested checkouts without descending into them", async () => {
  const { root, put, git } = checkout();
  put(".zeros-sync/root.json");
  put(".zeros-sync-project.json");
  put("inner/notes");
  git("init", "-q", "inner");
  const manifest = await readCopyManifest(root, allowed);
  expect(manifest.files).toEqual([]);
  expect(manifest.excluded).toEqual(expect.arrayContaining([
    { path: "inner", reason: "nested_checkout" },
    { path: ".zeros-sync/root.json", reason: "private" },
    { path: ".zeros-sync-project.json", reason: "private" },
  ]));
});

it("refuses an enclosing checkout, a relative source or a linked root", async () => {
  const { root, put } = checkout();
  put("folder/item");
  await expect(readCopyManifest(join(root, "folder"), allowed)).rejects.toMatchObject({ code: "invalid_checkout" });
  await expect(readCopyManifest(".", allowed)).rejects.toMatchObject({ code: "invalid_checkout" });
  const alias = join(root, "..", "alias");
  symlinkSync(root, alias, "junction");
  await expect(readCopyManifest(alias, allowed)).rejects.toMatchObject({ code: "invalid_checkout" });
});

it("rejects an earlier file changed while a later file is being read", async () => {
  const { root, put } = checkout();
  put("a", "first"); put("b", "second");
  const opens = vi.spyOn(bounded, "openBoundedFileSync");
  onTestFinished(() => { opens.mockRestore(); });
  let changed = false;
  await expect(readCopyManifest(root, () => {
    if (!changed && opens.mock.calls.length === 2) {
      changed = true;
      put("a", "later");
    }
    return true;
  })).rejects.toMatchObject({ code: "changed" });
});

it("never returns local login or device state and detects credential-shaped assignments in ordinary files", async () => {
  const { root, put } = checkout();
  put(".zeros-cli-dev/session.sealed");
  put(".zeros-dev/host.db");
  put("auth.json");
  put("local.conf", "password=" + "example");
  put("provider.txt", "API_KEY=" + "A".repeat(36));
  const manifest = await readCopyManifest(root, allowed);
  expect(manifest.files).toEqual([]);
  expect(manifest.excluded).toHaveLength(5);
});

it("supports a checkout with a gitfile and changes revision when the index alone changes", async () => {
  const { root, put, git } = checkout();
  const metadata = join(root, "..", "metadata");
  renameSync(join(root, ".git"), metadata);
  put(".git", "gitdir: ../metadata\n");
  put("work", "version");
  const before = await readCopyManifest(root, allowed);
  git("add", "work");
  const after = await readCopyManifest(root, allowed);
  expect(after.files).toEqual(before.files);
  expect(after.files.map(file => file.path)).toEqual(["work"]);
  expect(after.sourceRevision).not.toEqual(before.sourceRevision);
});

it("rechecks a grant between bounded reads and closes the descriptor on a lost grant", async () => {
  const { root, put } = checkout();
  put("large", Buffer.alloc(200_000));
  const opens = vi.spyOn(bounded, "openBoundedFileSync");
  onTestFinished(() => { opens.mockRestore(); });
  let checks = 0;
  await expect(readCopyManifest(root, () => !opens.mock.calls.length || ++checks < 3)).rejects.toMatchObject({ code: "unauthorized" });
  expect(checks).toBe(3);
  const fd = opens.mock.results[0]!.value;
  expect(() => fstatSync(fd)).toThrow(expect.objectContaining({ code: "EBADF" }));
});

it("checks working file identities again after the final Git listing", async () => {
  const { root, put } = checkout();
  put("a", "first");
  const original = gitExec.runFile;
  let listings = 0;
  const run = vi.spyOn(gitExec, "runFile").mockImplementation(async (...args) => {
    const reply = await original(...args);
    if (args[1].includes("--ignored") && ++listings === 2) put("a", "later");
    return reply;
  });
  onTestFinished(() => { run.mockRestore(); });
  await expect(readCopyManifest(root, allowed)).rejects.toMatchObject({ code: "changed" });
});
