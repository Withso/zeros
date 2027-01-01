import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { upsertRepoByRoot } from "../db/projects";
import { driveFolders } from "../drive/folders";
import { openDriveStore } from "../drive/store";
import { setStateRootForTesting } from "../git/state";

const run = promisify(execFile);
const alias = (path: string) => "(POSIX file " + JSON.stringify(path) + " as alias)";
const finder = (action: string) =>
  run("osascript", ["-e", 'tell application "Finder" to ' + action], { timeout: 40000 });
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const text = (path: string) => readFileSync(path, "utf8");
const wait = { timeout: 25000, interval: 100 };

describe.runIf(process.platform === "darwin")("Drive with Finder", () => {
  let root: string, repo: string, checkout: string, folder: string, drive: string;
  let stop: (() => Promise<void>) | undefined;
  const store = () => openDriveStore()!;
  const sync = () => driveFolders()!;
  // Bun's driver answers null for a missing row, Node's undefined.
  const file = (name: string) => store().byPath(drive, name) ?? undefined;
  const open = () => sync().open(null, repo, { end: true });

  beforeEach(async () => {
    root = mkdtempSync(join(homedir(), "zeros-finder-"));
    setStateRootForTesting(join(root, "data"));
    mkdirSync(join(root, "data/.appdata"), { recursive: true });
    repo = join(root, "checkout");
    checkout = join(repo, ".context/drive");
    mkdirSync(checkout, { recursive: true });
    await run("git", ["init", "-q"], { cwd: repo });
    upsertRepoByRoot({ repoRoot: repo, originUrl: "https://github.com/org/notes" });
    writeFileSync(join(checkout, "keep.md"), "original");
    stop = sync().start();
    await open();
    drive = text(join(checkout, ".zeros-drive")).trim();
    folder = sync().finder(drive).root;
    expect(text(join(folder, "keep.md"))).toBe("original");
  });
  afterEach(async () => {
    await stop?.();
    stop = undefined;
    vi.unstubAllEnvs();
    setStateRootForTesting(null);
    rmSync(root, { recursive: true, force: true });
  });

  it("picks up an atomic Foundation save through the watcher", async () => {
    const path = JSON.stringify(join(folder, "keep.md"));
    await run("osascript", [
      "-l",
      "JavaScript",
      "-e",
      `ObjC.import('Foundation'); $('edited').writeToFileAtomicallyEncodingError($(${path}), true, 4, null)`,
    ]);
    await expect.poll(() => store().historyCount(file("keep.md")!.file_id), wait).toBe(2);
    await open();
    expect(text(join(checkout, "keep.md"))).toBe("edited");
  }, 60000);

  it("keeps Finder's spelling across ordinary, case-only and accented renames", async () => {
    let from = "keep.md";
    for (const name of ["Note.md", "NOTE.md", "Café über.md"]) {
      const before = file(from)!;
      await finder("set name of " + alias(join(folder, from)) + " to " + JSON.stringify(name));
      await expect.poll(() => file(name)?.path, wait).toBe(name);
      if (name === "NOTE.md") expect(file(name)?.file_id).toBe(before.file_id);
      else await expect.poll(() => file(from), wait).toBeUndefined();
      await open();
      for (const dir of [folder, checkout]) {
        const names = readdirSync(dir).map((n) => n.normalize("NFC"));
        expect(names).toContain(name);
        expect(names).not.toContain(from);
        expect(text(join(dir, name))).toBe("original");
      }
      from = name;
    }
  }, 150000);

  it("takes a copied folder and an old, quarantined picture without changing the originals", async () => {
    const photo = join(root, "photo.png"),
      set = join(root, "set");
    writeFileSync(photo, randomBytes(300_000));
    mkdirSync(join(set, "deep"), { recursive: true });
    writeFileSync(join(set, "deep/two.txt"), "two");
    await run("touch", ["-t", "202001010101", photo]);
    await run("xattr", ["-w", "com.apple.quarantine", "0083;65000000;Safari;", photo]);
    await finder("duplicate {" + alias(photo) + ", " + alias(set) + "} to " + alias(folder));
    await expect.poll(() => file("photo.png") && file("set/deep/two.txt"), wait).toBeDefined();
    await open();
    expect(text(join(checkout, "set/deep/two.txt"))).toBe("two");
    expect(hash(await store().read(file("photo.png")!.id))).toBe(hash(readFileSync(photo)));
  }, 90000);

  it("imports one complete movie across volumes and leaves an oversized one only in Finder", async () => {
    const image = join(root, "movies.dmg"),
      volume = join(root, "mounted");
    await run("hdiutil", ["create", "-quiet", "-size", "400m", "-fs", "HFS+", "-volname", "Movies", image]);
    await run("hdiutil", ["attach", "-quiet", "-nobrowse", "-mountpoint", volume, image]);
    try {
      const movie = join(volume, "movie.mov"),
        large = join(volume, "large.mov");
      writeFileSync(movie, randomBytes(90_000_000));
      writeFileSync(large, randomBytes(120_000_000));
      await finder("duplicate {" + alias(movie) + ", " + alias(large) + "} to " + alias(folder));
      await expect.poll(() => file("movie.mov")?.bytes, { timeout: 40000 }).toBe(90_000_000);
      await sync().poll();
      const entry = file("movie.mov")!;
      expect(store().historyCount(entry.file_id)).toBe(1);
      const expected = hash(readFileSync(movie));
      expect(hash(await store().read(entry.id))).toBe(expected);
      expect(hash(readFileSync(join(folder, "movie.mov")))).toBe(expected);
      expect(file("large.mov")).toBeUndefined();
      expect(statSync(join(folder, "large.mov")).size).toBe(120_000_000);
      await open();
      expect(existsSync(join(checkout, "large.mov"))).toBe(false);
    } finally {
      await run("hdiutil", ["detach", "-quiet", "-force", volume]);
    }
  }, 180000);

  it("puts a trashed file in the bin and restores its original contents", async () => {
    const original = file("keep.md")!;
    await finder("delete " + alias(join(folder, "keep.md")));
    await expect
      .poll(
        () =>
          store()
            .list(drive, true)
            .map((f) => f.file_id),
        wait,
      )
      .toEqual([original.file_id]);
    await open();
    expect(existsSync(join(checkout, "keep.md"))).toBe(false);
    await store().restore(drive, original.id, { who: "person" }, randomUUID());
    await sync().poll();
    await open();
    expect(text(join(checkout, "keep.md"))).toBe("original");
    expect(text(join(folder, "keep.md"))).toBe("original");
  }, 90000);

  // Node can't clone a file on a Mac, so nothing tells there of its deletion. The app runs on Bun.
  it.runIf(process.versions.bun)("notices a file that somebody removes without the Trash", async () => {
    const original = file("keep.md")!;
    await new Promise((done) => setTimeout(done, 1500));
    rmSync(join(folder, "keep.md"));
    await expect.poll(() => store().list(drive, true).map((f) => f.file_id), wait).toEqual([original.file_id]);
  }, 60000);

  it("recovers the entire folder after Finder moves it to the Trash", async () => {
    await finder("delete " + alias(folder));
    await sync().poll();
    await open();
    expect(text(join(folder, "keep.md"))).toBe("original");
    expect(text(join(checkout, "keep.md"))).toBe("original");
    expect(store().list(drive, true)).toEqual([]);
  }, 60000);

  it("imports an edit made while Zeros was closed", async () => {
    await stop!();
    writeFileSync(join(folder, "keep.md"), "while closed");
    stop = sync().start();
    await expect.poll(() => store().historyCount(file("keep.md")!.file_id), wait).toBe(2);
    await open();
    expect(text(join(checkout, "keep.md"))).toBe("while closed");
  }, 60000);
});
