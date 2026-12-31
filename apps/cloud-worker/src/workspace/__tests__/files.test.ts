import { chmod, lstat, mkdir, readFile, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { CommandRunner } from "../commands";
import { FileService } from "../files";
import { repositoryFixture } from "./repository-fixture";

it("reads and atomically writes native or relative paths with Local's result shapes", async () => {
  const { scope, root } = await repositoryFixture();
  const files = new FileService(scope);
  await chmod(join(root, "readme.txt"), 0o755);
  expect(await files.handle("file.read", { workspaceId: scope.workspace.id, path: "readme.txt" })).toEqual({ kind: "text", path: "readme.txt", bytes: 8, content: "initial\n" });
  expect(await files.handle("file.write", { workspaceId: scope.workspace.id, path: join(root, "readme.txt"), content: "edited\n" })).toEqual({ kind: "success", path: "readme.txt", bytes: 7 });
  expect((await lstat(join(root, "readme.txt"))).mode & 0o777).toBe(0o755);
  expect(await readFile(join(root, "readme.txt"), "utf8")).toBe("edited\n");
  expect(await files.handle("file.write", { path: "new/nested.txt", content: "created" })).toMatchObject({ kind: "success" });
  expect(await files.handle("file.read", { path: "new/nested.txt" })).toMatchObject({ content: "created" });
});

it("writes over a file only while it still holds the text the client expects", async () => {
  const { scope, root } = await repositoryFixture();
  const files = new FileService(scope);
  expect(await files.handle("file.write", { path: "readme.txt", content: "accepted\n", expectedContent: "initial\n" }))
    .toEqual({ kind: "success", path: "readme.txt", bytes: 9 });
  await writeFile(join(root, "readme.txt"), "someone else\n");
  expect(await files.handle("file.write", { path: "readme.txt", content: "stale accept\n", expectedContent: "accepted\n" }))
    .toEqual({ kind: "error", path: "readme.txt", bytes: 0, error: "The file changed. Refresh it before saving; your draft is still available." });
  expect(await readFile(join(root, "readme.txt"), "utf8")).toBe("someone else\n");
  expect(await files.handle("file.write", { path: "missing.txt", content: "new", expectedContent: "old" }))
    .toMatchObject({ kind: "error", error: "The file changed. Refresh it before saving; your draft is still available." });
  await expect(files.handle("file.write", { path: "readme.txt", content: "x", expectedContent: 7 }))
    .rejects.toMatchObject({ code: "VALIDATION_FAILED" });
});

it("rejects foreign identities, traversal and symlinks escaping the checkout", async () => {
  const { scope, root, directory } = await repositoryFixture();
  const files = new FileService(scope);
  await writeFile(join(directory, "outside.txt"), "outside fixture");
  await symlink(join(directory, "outside.txt"), join(root, "link.txt"));
  await symlink(directory, join(root, "link-dir"));
  for (const path of ["../outside.txt", join(directory, "outside.txt"), "link.txt", "link-dir/outside.txt", ".git/config", "bad\0path"]) {
    expect(await files.handle("file.read", { path })).toMatchObject({ kind: "error" });
    expect(await files.handle("file.write", { path, content: "replacement" })).toMatchObject({ kind: "error" });
  }
  expect(await readFile(join(directory, "outside.txt"), "utf8")).toBe("outside fixture");
  await expect(files.handle("file.tree", { workspaceId: "foreign" })).rejects.toMatchObject({ code: "WORKSPACE_NOT_FOUND" });
  await expect(files.handle("fs.listDir", { path: directory })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
});

it("follows an internal read symlink and confines directory listings", async () => {
  const { scope, root, directory } = await repositoryFixture();
  const files = new FileService(scope);
  await symlink("readme.txt", join(root, "internal.txt"));
  await mkdir(join(root, "src")); await mkdir(join(root, ".hidden"));
  await symlink(directory, join(root, "outside"));
  expect(await files.handle("file.read", { path: "internal.txt" })).toMatchObject({ kind: "text", content: "initial\n" });
  expect(await files.handle("fs.listDir", {})).toEqual({ path: root, parent: null, entries: [{ name: "src", path: join(root, "src") }] });
  expect(await files.handle("fs.listDir", { path: join(root, "src") })).toMatchObject({ path: join(root, "src"), parent: root });
});

it("bounds text, image and binary reads and oversized writes", async () => {
  const { scope, root } = await repositoryFixture(); const files = new FileService(scope);
  await writeFile(join(root, "binary.dat"), Buffer.from([65, 0, 66]));
  await writeFile(join(root, "image.png"), Buffer.from([137, 80, 78, 71]));
  await writeFile(join(root, "large.txt"), "x".repeat(2_000_001));
  expect(await files.handle("file.read", { path: "binary.dat" })).toEqual({ kind: "binary", path: "binary.dat", bytes: 3 });
  expect(await files.handle("file.read", { path: "image.png" })).toEqual({ kind: "image", path: "image.png", bytes: 4, dataUrl: "data:image/png;base64,iVBORw==" });
  expect(await files.handle("file.read", { path: "large.txt" })).toEqual({ kind: "too-large", path: "large.txt", bytes: 2_000_001 });
  expect(await files.handle("file.write", { path: "readme.txt", content: "x".repeat(2_000_001) })).toMatchObject({ kind: "too-large" });
  expect(await readFile(join(root, "readme.txt"), "utf8")).toBe("initial\n");
});

it("streams any file without a preview for download, bounded", async () => {
  const { scope, root } = await repositoryFixture(); const files = new FileService(scope);
  const bytes = Buffer.from([80, 75, 3, 4, 0, 0, 1, 2]);
  await writeFile(join(root, "build.zip"), bytes);
  await writeFile(join(root, "server.log"), "x".repeat(2_000_001));
  const result = await files.handle("file.read", { path: "build.zip", streamMedia: true }) as { media: { version: string } };
  expect(result).toMatchObject({ kind: "binary", bytes: bytes.length,
    media: { mimeType: "application/octet-stream", version: expect.any(String) } });
  expect(await files.handle("file.readRange", { path: "build.zip", version: result.media.version, offset: 0, length: bytes.length }))
    .toEqual({ base64: bytes.toString("base64"), bytes: bytes.length });
  expect(await files.handle("file.read", { path: "server.log", streamMedia: true }))
    .toMatchObject({ kind: "too-large", media: { mimeType: "application/octet-stream" } });
  expect(await files.handle("file.read", { path: "build.zip" })).toEqual({ kind: "binary", path: "build.zip", bytes: bytes.length });
});

it("streams PDF documents without decoding their contents as source text", async () => {
  const { scope, root } = await repositoryFixture(); const files = new FileService(scope);
  const bytes = Buffer.from("%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF");
  await writeFile(join(root, "report.PDF"), bytes);
  const result = await files.handle("file.read", { path: "report.PDF", streamMedia: true }) as { media: { version: string } };
  expect(result).toMatchObject({ kind: "binary", bytes: bytes.length,
    media: { mimeType: "application/pdf", version: expect.any(String) } });
  expect(await files.handle("file.readRange", { path: "report.PDF", version: result.media.version, offset: 0, length: bytes.length }))
    .toEqual({ base64: bytes.toString("base64"), bytes: bytes.length });
});

it("opts into video previews with Local's MIME, original bytes and media cap", async () => {
  const { scope, root } = await repositoryFixture(); const files = new FileService(scope);
  const bytes = Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]);
  for (const [extension, mime] of [["MP4", "video/mp4"], ["webm", "video/webm"], ["mov", "video/quicktime"], ["m4v", "video/mp4"], ["ogv", "video/ogg"], ["mkv", "video/x-matroska"]]) {
    const path = `clip.${extension}`;
    await writeFile(join(root, path), bytes);
    expect(await files.handle("file.read", { path })).toMatchObject({ kind: "binary" });
    expect(await files.handle("file.read", { path, includeVideo: true })).toEqual({
      kind: "video", path, bytes: bytes.length, dataUrl: `data:${mime};base64,${bytes.toString("base64")}`,
    });
  }
  await writeFile(join(root, "large.mp4"), "");
  await truncate(join(root, "large.mp4"), 5 * 1024 * 1024 + 1);
  expect(await files.handle("file.read", { path: "large.mp4", includeVideo: true })).toEqual({
    kind: "too-large", path: "large.mp4", bytes: 5 * 1024 * 1024 + 1,
  });
});

it("lists exact Git paths, including newline names, and lazily expands ignored entries", async () => {
  const { scope, root } = await repositoryFixture(); const files = new FileService(scope);
  await writeFile(join(root, "line\nbreak.txt"), "new\n");
  await writeFile(join(root, ".gitignore"), "ignored/\n");
  await mkdir(join(root, "ignored")); await writeFile(join(root, "ignored/file.txt"), "ignored\n");
  expect(await files.handle("file.tree", {})).toEqual({ files: [".gitignore", "line\nbreak.txt", "readme.txt"] });
  expect(await files.handle("file.ignored", {})).toEqual({ entries: ["ignored/"] });
  expect(await files.handle("file.ignored", { dir: "ignored" })).toEqual({ entries: ["ignored/file.txt"] });
  expect(await files.handle("file.tree", { includeIgnored: true, query: "file.txt", limit: 1 })).toEqual({ files: ["ignored/file.txt"] });
});

it("drops deleted and moved paths before ranking and lists restored files on refresh", async () => {
  const { scope, root, git } = await repositoryFixture();
  const files = new FileService(scope);
  const old = 'session "ä"\nold.txt', moved = "session new.txt";
  await writeFile(join(root, old), "move");
  await writeFile(join(root, ".gitignore"), "session.log\n");
  await git("add", ".");
  await git("commit", "-m", "add session");
  await writeFile(join(root, "session.log"), "ignored");
  await rm(join(root, "readme.txt"));
  await rename(join(root, old), join(root, moved));

  expect(await files.handle("file.tree", {})).toEqual({ files: [".gitignore", moved] });
  expect(await files.handle("file.tree", { query: "readme" })).toEqual({ files: [] });
  expect(await files.handle("file.tree", { query: "session", limit: 1 })).toEqual({ files: [moved] });
  const mentions = await files.handle("file.tree", { includeIgnored: true, query: "session" }) as { files: string[] };
  expect(mentions.files.sort()).toEqual([moved, "session.log"]);

  await git("restore", "readme.txt");
  expect(await files.handle("file.tree", { query: "readme" })).toEqual({ files: ["readme.txt"] });
  await git("add", "-A");
  await git("rm", "readme.txt");
  await git("mv", moved, "renamed.txt");
  expect(await files.handle("file.tree", {})).toEqual({ files: [".gitignore", "renamed.txt"] });
});

const listing = (paths: string[]): CommandRunner => async (_, args) => ({
  stdout: args.includes("--deleted") ? "" : paths.join("\0"),
  code: 0,
});

it("ranks project files before cutting an inclusive Cloud search window", async () => {
  const { scope } = await repositoryFixture();
  const dependencies = Array.from({ length: 70 }, (_, i) => `node_modules/pkg${i}/Button.tsx`);
  const files = new FileService(scope, listing([...dependencies, "src/components/Button.tsx"]));
  const exact = await files.handle("file.tree", { includeIgnored: true, query: "button", limit: 64 }) as { files: string[] };
  expect(exact.files).toHaveLength(64);
  expect(exact.files[0]).toBe("src/components/Button.tsx");
  const fuzzy = await files.handle("file.tree", { includeIgnored: true, query: "bttn", limit: 1 });
  expect(fuzzy).toEqual({ files: ["src/components/Button.tsx"] });
});

it("returns metadata for 200 MB media and reads only the requested revision's range", async () => {
  const { scope, root } = await repositoryFixture(); const files = new FileService(scope);
  await writeFile(join(root, "large.mp4"), Buffer.from([0, 1, 2, 3]));
  await truncate(join(root, "large.mp4"), 200_000_000);
  const result = await files.handle("file.read", { path: "large.mp4", includeVideo: true, streamMedia: true }) as any;
  expect(result).toMatchObject({ kind: "video", bytes: 200_000_000, media: { mimeType: "video/mp4", version: expect.any(String) } });
  expect(result.dataUrl).toBeUndefined();
  expect(await files.handle("file.readRange", { path: "large.mp4", version: result.media.version, offset: 1, length: 2 }))
    .toEqual({ base64: "AQI=", bytes: 2 });
  expect(await files.handle("file.readRange", { path: "large.mp4", version: result.media.version, offset: 199_999_999, length: 8 }))
    .toEqual({ base64: "AA==", bytes: 1 });
  await expect(files.handle("file.readRange", { path: "large.mp4", version: result.media.version, offset: 0, length: 1024 * 1024 + 1 })).rejects.toThrow();
  await truncate(join(root, "large.mp4"), 200_000_001);
  await expect(files.handle("file.readRange", { path: "large.mp4", version: result.media.version, offset: 0, length: 4 })).rejects.toThrow();
  expect(await files.handle("file.read", { path: "large.mp4", includeVideo: true, streamMedia: true })).toMatchObject({ kind: "too-large" });
});

it("reads an image as Git stored it, byte for byte, by its blob id", async () => {
  const { scope, root, git } = await repositoryFixture();
  const files = new FileService(scope);
  const old = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xc3]);
  await writeFile(join(root, "logo.png"), old);
  await git("add", "logo.png"); await git("commit", "-m", "logo");
  const blob = (await git("rev-parse", "HEAD:logo.png")).trim();
  await writeFile(join(root, "logo.png"), Buffer.from([1, 2, 3]));
  expect(await files.handle("file.read", { path: "logo.png", blob: blob.slice(0, 9) }))
    .toEqual({ kind: "image", path: "logo.png", bytes: old.length, dataUrl: `data:image/png;base64,${old.toString("base64")}`, blobId: blob });
  expect(await files.handle("file.read", { path: "logo.png", blob: "0123456789abcdef" }))
    .toEqual({ kind: "error", path: "logo.png", bytes: 0, error: "This version isn't stored in Git." });
  await expect(files.handle("file.read", { path: "readme.txt", blob })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  await expect(files.handle("file.read", { path: "logo.png", blob: "--output=x" })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
});

it("aligns file sizes with the ranked listing, keeping zero, missing and unsafe paths distinct", async () => {
  const { scope, root, directory } = await repositoryFixture();
  await writeFile(join(root, "empty"), "");
  await writeFile(join(root, "two"), "é");
  await writeFile(join(directory, "other"), "outside");
  await symlink(join(directory, "other"), join(root, "link"));
  const files = new FileService(scope, listing(["two", "link", "empty", "readme.txt", "absent"]));
  expect(await files.handle("file.tree", { includeSizes: true })).toEqual({
    files: ["absent", "empty", "link", "readme.txt", "two"], sizes: [null, 0, null, 8, 2],
  });
  expect(await files.handle("file.tree", { includeSizes: true, query: "two", limit: 1 })).toEqual({ files: ["two"], sizes: [2] });
});

it("limits size lookups to a requested window without dropping the other paths", async () => {
  const { scope } = await repositoryFixture();
  const paths = [...Array.from({ length: 256 }, (_, i) => "a" + i), "readme.txt"];
  const files = new FileService(scope, listing(paths));
  const sorted = paths.sort();
  expect(await files.handle("file.tree", { includeSizes: true })).toEqual({ files: sorted, sizes: sorted.map(() => null) });
  expect(await files.handle("file.tree", { includeSizes: true, sizeOffset: 256 })).toEqual({
    files: sorted, sizes: sorted.map((_, index) => index === 256 ? 8 : null),
  });
});

it("sizes visible paths without listing or returning the full tree again", async () => {
  const { scope, root } = await repositoryFixture();
  await writeFile(join(root, "empty"), "");
  let listings = 0;
  const run = listing(["readme.txt", "empty"]);
  const files = new FileService(scope, (...args) => { listings++; return run(...args); });
  const visible = (sizePaths: string[]) => files.handle("file.tree", { includeSizes: true, sizePaths });
  const paths = ["readme.txt", "empty", "deleted"];
  expect(await visible(paths)).toEqual({ files: paths, sizes: [8, 0, null] });
  await expect(visible(Array(257).fill("empty"))).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  await expect(visible(["../outside"])).rejects.toThrow();
  expect(listings).toBe(0);
  expect(await files.handle("file.tree", { sizePaths: paths })).toEqual({ files: ["empty", "readme.txt"] });
});
