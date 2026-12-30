import { canOpenPathLocally } from "@/renderer/platform/app";
import { openWorkspaceMedia, type FileMediaLease } from "@/renderer/platform/file-media";
import { readWorkspaceFile, type ReadFileResult } from "@/renderer/platform/files";
import { isNativeRuntime, nativeInvoke } from "@/renderer/platform/runtime";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "@/renderer/platform/bridge/cloud-workspace-key";
import { isUtf8Text } from "@zeros/protocol/text-encoding";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { cloudWorkspaceDocument } from "@/renderer/state/cloud-workspace-catalog";
import { downloadWithProgress } from "./file-download-progress";

/** A failure whose own words help the person; every other one gets the general sentence. */
class DownloadRefusal extends Error {}

function fileName(path: string): string {
  return path.split("/").pop() || path;
}

/** Downloads stream from the workspace's own runtime, so they need the app. */
export function canDownloadWorkspaceFile(cwd: string | null | undefined): cwd is string {
  return !!cwd && isNativeRuntime();
}

/** Only a Local file opens in this Mac's default app. */
export function canOpenWorkspaceFile(cwd: string | null | undefined): cwd is string {
  return !!cwd && !isCloudWorkspace(cwd) && canOpenPathLocally(cwd);
}

/** A read that found no file at this path. */
export function isFileGone(result: ReadFileResult | null | undefined): boolean {
  return result?.kind === "error" && result.error === "file no longer exists on disk";
}

/** Save the file's current bytes, read fresh at click time. False when the
 *  streamed save is cancelled or fails. */
export async function downloadWorkspaceFile(cwd: string, path: string): Promise<boolean> {
  const result = await readWorkspaceFile(cwd, path, { includeVideo: true, streamMedia: true });
  if (result?.media) {
    return (await saveWorkspaceMedia({ cwd, path, bytes: result.bytes, media: result.media })) !== null;
  }
  if (result?.kind === "text" && typeof result.content === "string" && isUtf8Text(result)) {
    const url = URL.createObjectURL(new Blob([result.content], { type: "text/plain" }));
    try {
      const link = document.createElement("a");
      link.href = url;
      link.download = fileName(path);
      link.hidden = true;
      document.body.append(link);
      link.click();
      link.remove();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 0);
    }
    return true;
  }
  if (result?.kind === "too-large") throw new DownloadRefusal("This file is too large to download.");
  if (isFileGone(result)) throw new DownloadRefusal("This file no longer exists.");
  // An older cloud runtime streams only previewable media, and shows � for bytes that aren't UTF-8.
  throw new Error("This file can't be downloaded.");
}

type MediaSource = Parameters<typeof openWorkspaceMedia>[0];

function showDownloadError(cwd: string, error: unknown, name?: string) {
  if (error instanceof Error && "code" in error && error.code === "downloadLimit") {
    toast.error(error.message);
    return;
  }
  const target = parseCloudWorkspaceKey(cwd);
  const message = error instanceof DownloadRefusal ? error.message
    : target && cloudWorkspaceDocument(target)?.status === "stopped"
      ? "This cloud workspace is sleeping. Continue it to download this file."
      : "Couldn't download this file.";
  if (target && name) toast.error(message, { description: name });
  else toast.error(message);
}

export async function saveWorkspaceMedia(
  source: MediaSource,
  name = fileName(source.path),
  assertCurrent?: () => void,
): Promise<string | null> {
  let lease: FileMediaLease | undefined;
  try {
    // Closing this source must never interrupt playback or another save of the same file.
    lease = await openWorkspaceMedia(source);
    assertCurrent?.();
    return isCloudWorkspace(source.cwd)
      ? await downloadWithProgress(lease, name, source.bytes)
      : await lease.download(name);
  } catch (error) {
    if (assertCurrent && error instanceof Error && error.name === "AbortError") return null;
    showDownloadError(source.cwd, error, name);
    return null;
  } finally {
    lease?.release();
  }
}

/** Download for a button or menu item without waking a sleeping cloud machine. */
export async function saveWorkspaceFile(cwd: string, path: string): Promise<void> {
  try {
    await downloadWorkspaceFile(cwd, path);
  } catch (error) {
    showDownloadError(cwd, error);
  }
}

/** Open a Local workspace file with its default app. Main refuses anything
 *  that can run code. */
export function openWorkspaceFile(cwd: string, path: string): Promise<void> {
  return nativeInvoke<void>("open_item_default", { root: { kind: "local", folder: cwd }, path });
}
