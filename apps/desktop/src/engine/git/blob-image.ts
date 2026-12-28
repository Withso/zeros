// An image as Git stored it, for one side of a Changes comparison.
import path from "node:path";
import { IMAGE_MIME, MAX_IMAGE_BYTES, isInside, isSensitiveRepoPath, type ReadFileResult } from "../files/read-file";
import { GitError } from "./errors";
import { runFile, runGitRead } from "./git-exec";
import { lfsContent } from "./lfs-files";

const NOT_STORED = "This version isn't stored in Git.";

export async function readBlobImage(
  cwd: string,
  rel: string,
  blob: unknown,
  opts: { remote?: boolean } = {},
): Promise<ReadFileResult> {
  const root = path.resolve(cwd);
  const mime = IMAGE_MIME[path.extname(rel).toLowerCase()];
  if (!rel || !isInside(path.resolve(root, rel), root) || !mime)
    throw new GitError({ code: "VALIDATION_FAILED", message: "Only an image in this workspace can be read from Git." });
  if (opts.remote && isSensitiveRepoPath(path.relative(root, path.resolve(root, rel))))
    throw new GitError({ code: "VALIDATION_FAILED", message: "refusing to read a secret/credential file over a remote connection" });
  if (typeof blob !== "string" || !/^[0-9a-f]{7,64}$/.test(blob))
    throw new GitError({ code: "VALIDATION_FAILED", message: "Invalid Git object." });
  let oid: string, size: number;
  try {
    const object = `${blob}^{blob}`;
    [oid, size] = await Promise.all([
      runGitRead(root, ["rev-parse", "--verify", "--quiet", object]).then(({ stdout }) => stdout.trim()),
      runGitRead(root, ["cat-file", "-s", object]).then(({ stdout }) => Number(stdout.trim())),
    ]);
  } catch {
    return { kind: "error", path: rel, bytes: 0, error: NOT_STORED };
  }
  if (!/^[0-9a-f]{40,64}$/.test(oid) || !Number.isSafeInteger(size)) return { kind: "error", path: rel, bytes: 0, error: NOT_STORED };
  if (size > MAX_IMAGE_BYTES) return { kind: "too-large", path: rel, bytes: size };
  const { bytes: stored = Buffer.alloc(0) } = await runFile("git", ["-C", root, "cat-file", "blob", oid], {
    binary: true,
    maxBufferBytes: MAX_IMAGE_BYTES + 1,
    timeoutMs: 30_000,
  });
  const real = await lfsContent(root, stored, MAX_IMAGE_BYTES), bytes = real instanceof Buffer ? real : stored;
  return { kind: "image", path: rel, bytes: bytes.length, dataUrl: `data:${mime};base64,${bytes.toString("base64")}`, blobId: oid };
}
