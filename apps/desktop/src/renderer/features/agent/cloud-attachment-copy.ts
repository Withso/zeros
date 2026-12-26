import {
  contextAttachmentPath,
  safeAttachmentFilename,
  validateAttachmentFile,
} from "@zeros/protocol/attachment-policy";
import { FILE_MEDIA_CHUNK_BYTES } from "@zeros/protocol/file-media";
import { cloudWorkspaceKey } from "@/renderer/platform/bridge/cloud-workspace-key";
import {
  createWorkspaceMediaReader,
  readWorkspaceFile,
  type ReadFileResult,
} from "@/renderer/platform/files";
import { fileReadErrorText } from "@/renderer/shared/lib/file-read-error";
import { readAgentAttachmentFile } from "./attachment-file-reader";
import type { ComposerAttachment } from "./composer-attachments";

type Owner = NonNullable<ComposerAttachment["owner"]>;

/** The cloud workspace that holds an attachment's bytes, or null when the
 * owner is not a cloud workspace this renderer can address. */
export function cloudAttachmentSourceKey(owner: Owner): string | null {
  const match = /^cloud:([^:]+):([^:]+)$/.exec(owner.runtime);
  if (!match) return null;
  try {
    return cloudWorkspaceKey({ organizationId: match[1], workspaceId: match[2] });
  } catch {
    return null;
  }
}

function base64Bytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function unreadable(result: ReadFileResult | null): Error {
  if (result?.kind === "too-large") return new Error("The file is too large to copy between workspaces.");
  if (result?.kind === "binary") return new Error("This file type can't be copied between workspaces.");
  return new Error(fileReadErrorText(result?.error) ?? "The file is no longer in its workspace.");
}

/** Read a copied attachment's bytes from its source cloud workspace through the
 * ordinary file read. Clipboard metadata is untrusted: only a context
 * attachment record path is read, never another file in that workspace. */
export async function readCloudAttachmentFile(
  attachment: ComposerAttachment,
  signal: AbortSignal,
): Promise<File> {
  const cwd = attachment.owner ? cloudAttachmentSourceKey(attachment.owner) : null;
  if (!cwd) throw new Error("The attachment's workspace is unavailable.");
  const validation = validateAttachmentFile(attachment);
  if (!validation.ok) throw new Error(validation.reason ?? "This file can't be attached.");
  const diskPath =
    attachment.diskPath ??
    contextAttachmentPath(
      attachment.contextAttachmentId ?? attachment.id,
      safeAttachmentFilename(attachment.name),
    );
  let readPath = diskPath;
  const result = await readAgentAttachmentFile(
    { cwd, diskPath, attachmentId: attachment.contextAttachmentId },
    (root, path) => {
      readPath = path;
      return readWorkspaceFile(root, path, { includeVideo: true, streamMedia: true });
    },
  );
  signal.throwIfAborted();
  let parts: BlobPart[];
  if (result?.media) {
    const read = createWorkspaceMediaReader(cwd);
    parts = [];
    for (let offset = 0; offset < result.bytes; offset += FILE_MEDIA_CHUNK_BYTES) {
      const length = Math.min(FILE_MEDIA_CHUNK_BYTES, result.bytes - offset);
      const chunk = await read({ path: readPath, version: result.media.version, offset, length });
      signal.throwIfAborted();
      if (chunk.bytes !== length) throw new Error("The file changed while it was copied.");
      parts.push(base64Bytes(chunk.base64));
    }
  } else if (result?.kind === "text" && typeof result.content === "string") {
    parts = [result.content];
  } else if (result?.dataUrl) {
    parts = [base64Bytes(result.dataUrl.slice(result.dataUrl.indexOf(",") + 1))];
  } else {
    throw unreadable(result);
  }
  return new File(parts, attachment.name, { type: attachment.mimeType });
}
