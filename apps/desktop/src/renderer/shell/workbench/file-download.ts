import { canOpenPathLocally } from "@/renderer/platform/app";
import { openWorkspaceMedia } from "@/renderer/platform/file-media";
import { readWorkspaceFile } from "@/renderer/platform/files";
import { isNativeRuntime, nativeInvoke } from "@/renderer/platform/runtime";
import { isCloudWorkspace } from "@/renderer/platform/bridge/cloud-workspace-key";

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

/** Save the file's current bytes, read fresh at click time. False when the
 *  person cancels the save dialog. */
export async function downloadWorkspaceFile(cwd: string, path: string): Promise<boolean> {
  const result = await readWorkspaceFile(cwd, path, { includeVideo: true, streamMedia: true });
  if (result?.media) {
    const lease = await openWorkspaceMedia({ cwd, path, bytes: result.bytes, media: result.media });
    try {
      return (await lease.download(fileName(path))) !== null;
    } finally {
      lease.release();
    }
  }
  if (result?.kind === "text" && typeof result.content === "string") {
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
  // An older cloud runtime streams only previewable media.
  throw new Error(result?.kind === "too-large" ? "This file is too large to download." : "This file can't be downloaded.");
}

/** Open a Local workspace file with its default app. Main refuses anything
 *  that can run code. */
export function openWorkspaceFile(cwd: string, path: string): Promise<void> {
  return nativeInvoke<void>("open_item_default", { root: { kind: "local", folder: cwd }, path });
}
