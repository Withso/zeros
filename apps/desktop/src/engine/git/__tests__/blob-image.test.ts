import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readBlobImage } from "../blob-image";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd })).stdout.trim();

describe("readBlobImage", () => {
  let repo: string;
  beforeEach(async () => {
    repo = await mkdtemp(path.join(tmpdir(), "zeros-blob-image-"));
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.email", "t@t");
    await git(repo, "config", "user.name", "t");
  });
  afterEach(async () => { await rm(repo, { recursive: true, force: true }); });

  it("reads an image as Git stored it, byte for byte, by its blob id", async () => {
    const old = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xc3, 0x28]);
    await writeFile(path.join(repo, "logo.png"), old);
    await git(repo, "add", "logo.png");
    await git(repo, "commit", "-qm", "logo");
    const blob = await git(repo, "rev-parse", "HEAD:logo.png");
    await writeFile(path.join(repo, "logo.png"), Buffer.from([1, 2, 3]));
    expect(await readBlobImage(repo, "logo.png", blob.slice(0, 9))).toEqual({
      kind: "image", path: "logo.png", bytes: old.length, dataUrl: `data:image/png;base64,${old.toString("base64")}`, blobId: blob,
    });
    expect(await readBlobImage(repo, "logo.png", "0123456789abcdef")).toEqual({
      kind: "error", path: "logo.png", bytes: 0, error: "This version isn't stored in Git.",
    });
  });

  it("refuses a non-image, a path outside the workspace, a remote secret and a malformed id", async () => {
    await expect(readBlobImage(repo, "readme.txt", "abcdef1")).rejects.toThrow("Only an image");
    await expect(readBlobImage(repo, "../logo.png", "abcdef1")).rejects.toThrow("Only an image");
    await expect(readBlobImage(repo, ".ssh/id.png", "abcdef1", { remote: true })).rejects.toThrow("secret");
    await expect(readBlobImage(repo, "logo.png", "--output=x")).rejects.toThrow("Invalid Git object");
  });
});
