// A changed image in Changes: its old and new pictures instead of "Binary file
// changed". Git names both sides' blobs in every patch's `index` line, whatever
// the comparison, so the runtime reads each side by id; a working-tree side Git
// has not stored is the file on disk.
import { readWorkspaceBlobImage, readWorkspaceFile, type ReadFileResult } from "@/renderer/platform/files";
import { fileReadErrorText } from "@/renderer/shared/lib/file-read-error";
import { bytesToBase64 } from "../../workspace-media-bytes";
import type { WorkspaceFileDiffQuery } from "../../workspace-file-data-cache";
import type { ChangedFile } from "./changes-parse";

/** An SVG has a text diff, and a preview beside it. */
const IMAGE_PATH = /\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i;

export function isChangesImage(path: string): boolean {
  return IMAGE_PATH.test(path);
}

/** An SVG's picture from its source. */
export function svgPicture(source: string): ChangesImageSide {
  const bytes = new TextEncoder().encode(source);
  return { src: `data:image/svg+xml;charset=utf-8;base64,${bytesToBase64(bytes)}`, bytes: bytes.length };
}

export type ChangesImageSide = { src: string; bytes: number } | { unavailable: string };

export interface ChangesImages {
  before?: ChangesImageSide;
  after?: ChangesImageSide;
}

/** Both sides' blob ids from a patch's `index` line; null for an absent side (an added or deleted file). */
export function patchBlobIds(patch: string): { before: string | null; after: string | null } | null {
  const match = /^index ([0-9a-f]{7,64})\.\.([0-9a-f]{7,64})/m.exec(patch);
  if (!match) return null;
  const side = (id: string) => (/^0+$/.test(id) ? null : id);
  return { before: side(match[1]!), after: side(match[2]!) };
}

/** Comparisons whose new side is the working tree, where Git hashes a file without storing it. */
export function newSideIsWorktree(query: WorkspaceFileDiffQuery): boolean {
  return !query.diffScope || query.diffScope === "all" || query.diffScope === "uncommitted" || query.diffScope === "unstaged";
}

function side(result: ReadFileResult | null): ChangesImageSide {
  if (result?.kind === "image" && result.dataUrl) return { src: result.dataUrl, bytes: result.bytes };
  if (result?.kind === "too-large") return { unavailable: "This image is too large to show." };
  return { unavailable: fileReadErrorText(result?.error) ?? "This image couldn't be read." };
}

/** A blob read from a runtime that understood it: an older one ignores the id and reads the current file. */
async function blobSide(cwd: string, path: string, blob: string): Promise<ReadFileResult> {
  const result = await readWorkspaceBlobImage(cwd, path, blob);
  if (result.kind === "error" || result.kind === "too-large" || result.blobId?.startsWith(blob)) return result;
  return { kind: "error", path, bytes: 0, error: "Update Zeros on this workspace to see earlier versions." };
}

export async function loadChangesImages(
  cwd: string,
  file: ChangedFile,
  query: WorkspaceFileDiffQuery,
  patch: string,
): Promise<ChangesImages> {
  if (file.status === "untracked") return { after: side(await readWorkspaceFile(cwd, file.path)) };
  const ids = patchBlobIds(patch);
  if (!ids) throw new Error("This image's versions are unavailable.");
  const before = ids.before
    ? blobSide(cwd, file.oldPath ?? file.path, ids.before).then(side)
    : undefined;
  const after = ids.after
    ? blobSide(cwd, file.path, ids.after).then(async (result) =>
        result.kind === "error" && newSideIsWorktree(query) ? side(await readWorkspaceFile(cwd, file.path)) : side(result),
      )
    : undefined;
  const [old, current] = await Promise.all([before, after]);
  return { ...(old ? { before: old } : {}), ...(current ? { after: current } : {}) };
}
