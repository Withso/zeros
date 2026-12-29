
import fs from "node:fs";
import path from "node:path";
import { isSensitiveWorkspacePath } from "@zeros/protocol/workspace-paths";
import { FILE_DOWNLOAD_MIME_TYPE, MAX_FILE_MEDIA_BYTES, fileMediaType, fileMediaVersion, type FileMediaDescriptor } from "@zeros/protocol/file-media";
import { isUtf8Text, readText } from "@zeros/protocol/text-encoding";
import { readWorkspaceMediaMetadata } from "./file-media";
import { openBoundedFileSync, readBoundedBufferDescriptorSync } from "./bounded-read-sync";

export const MAX_TEXT_BYTES = 2_000_000;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
// Legacy video payloads must opt in and fit the existing media budget below the bridge limit.
const VIDEO_MIME: Record<string, string> = {
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm",
  ".mov": "video/quicktime", ".ogv": "video/ogg", ".mkv": "video/x-matroska",
};

export const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
};

export type ReadFileKind = "text" | "image" | "video" | "binary" | "too-large" | "error";

export interface ReadFileResult {
  kind: ReadFileKind;
  path: string;
  bytes: number;
  content?: string;
  /** Absent for UTF-8 text; see `readText`. */
  encoding?: string;
  dataUrl?: string;
  media?: FileMediaDescriptor;
  error?: string;
  /** The native reader could not establish authority for the workspace root. */
  code?: "WORKSPACE_ROOT_UNAVAILABLE";
  /** Advisory Design classification for the viewer; write authorization is enforced separately, and Local source repair remains available. */
  designPath?: boolean;
  /** The blob a read by blob id returned, so a caller can tell an older runtime's ordinary read apart. */
  blobId?: string;
}

function fail(rel: string, message: string): ReadFileResult {
  return { kind: "error", path: rel, bytes: 0, error: message };
}

// The remote guard also covers direct reads; hiding ignored files from the tree does not prevent a read by path.
export function isSensitiveRepoPath(relPath: string): boolean {
  return isSensitiveWorkspacePath(relPath, path.posix.normalize);
}

/** Both arguments must be resolved absolute paths. */
export function isInside(target: string, root: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

export function readWorkspaceFile(
  cwd: string,
  relPath: string,
  opts?: { remote?: boolean; canonicalRoot?: string; includeVideo?: boolean; streamMedia?: boolean; encoding?: string },
): ReadFileResult {
  const remote = opts?.remote === true;
  const rel = relPath;
  if (!cwd) return fail(rel, "no workspace folder is open");
  if (!rel) return fail(rel, "missing path");

  const root = path.resolve(cwd);
  const target = path.resolve(cwd, rel);

  if (!isInside(target, root)) {
    return fail(rel, "refusing to read outside the workspace");
  }

  // Deny normalized remote secret paths before checking existence.
  const SECRET_REFUSAL =
    "refusing to read a secret/credential file over a remote connection";
  if (remote && isSensitiveRepoPath(path.relative(root, target))) {
    return fail(rel, SECRET_REFUSAL);
  }

  const ext = path.extname(target).toLowerCase();
  const imageMime = IMAGE_MIME[ext];
  const videoMime = opts?.includeVideo === true ? VIDEO_MIME[ext] : undefined;
  const document = fileMediaType(rel)?.kind === "document";

  let fd: number;
  let size: number;
  let stat: fs.Stats;
  try {
    const realRoot = opts?.canonicalRoot ?? fs.realpathSync(root);
    if (opts?.streamMedia && (imageMime || videoMime || document)) {
      return readWorkspaceMediaMetadata(cwd, rel, remote, realRoot);
    }
    const realTarget = fs.realpathSync(target);
    if (!isInside(realTarget, realRoot)) return fail(rel, "refusing to follow a symlink outside the workspace");
    if (remote && isSensitiveRepoPath(path.relative(realRoot, realTarget))) return fail(rel, SECRET_REFUSAL);
    fd = openBoundedFileSync(realTarget);
    stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      fs.closeSync(fd);
      return fail(rel, stat.isDirectory() ? "this is a folder, not a file" : "not a regular file");
    }
    size = stat.size;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return fail(rel, code === "ENOENT" ? "file no longer exists on disk" : `cannot safely read file (${code ?? "unknown error"})`);
  }

  // A file with no preview, or whose text isn't its bytes, still streams, bounded, for download.
  const download = (result: ReadFileResult): ReadFileResult =>
    opts?.streamMedia && size <= MAX_FILE_MEDIA_BYTES
      ? { ...result, media: { mimeType: FILE_DOWNLOAD_MIME_TYPE, version: fileMediaVersion(stat) } }
      : result;
  try {
    if (document) return { kind: "binary", path: rel, bytes: size };
    if (imageMime || videoMime) {
      if (size > MAX_IMAGE_BYTES)
        return { kind: "too-large", path: rel, bytes: size };
      const buf = readBoundedBufferDescriptorSync(fd, MAX_IMAGE_BYTES);
      return {
        kind: videoMime ? "video" : "image",
        path: rel,
        bytes: size,
        dataUrl: `data:${videoMime ?? imageMime};base64,${buf.toString("base64")}`,
      };
    }

    if (size > MAX_TEXT_BYTES)
      return download({ kind: "too-large", path: rel, bytes: size });

    const buf = readBoundedBufferDescriptorSync(fd, MAX_TEXT_BYTES);
    const text = readText(buf, opts?.encoding);
    if (!text) return download({ kind: "binary", path: rel, bytes: size });

    const result: ReadFileResult = { kind: "text", path: rel, bytes: size, ...text };
    return isUtf8Text(result) ? result : download(result);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return fail(rel, `cannot read file (${code ?? "unknown error"})`);
  } finally { fs.closeSync(fd); }
}
