import { validateAttachmentFile } from "@zeros/protocol/attachment-policy";
import type { ComposerAttachment } from "../composer-attachments";
import { prepareAttachmentSource } from "../attachment-sources";

/** Clipboard/transcript text follows the same path-delivery policy as imports.
 * Keep the supplied string out of persistent composer state. */
export function textFileAttachment(
  name: string,
  text: string,
  id = `att-${crypto.randomUUID()}`,
): ComposerAttachment {
  const sourceFile = new Blob([text], { type: "text/plain" });
  const validation = validateAttachmentFile({
    name,
    mimeType: sourceFile.type,
    size: sourceFile.size,
  });
  const attachment: ComposerAttachment = {
    id,
    name,
    mimeType: sourceFile.type,
    kind: "text",
    delivery: "reference",
    size: sourceFile.size,
    data: "",
    validation,
    ...(validation.ok ? { sourceFile } : {}),
  };
  if (validation.ok) void prepareAttachmentSource(attachment).catch(() => {});
  return attachment;
}

export interface FilesToAttachmentsOpts {
  agentName: string | null | undefined;
  agentSupportsImage: boolean | undefined;
  modelId: string | null | undefined;
  portableSources?: boolean;
}

const PASTED_IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/tiff": "tiff",
  "image/svg+xml": "svg",
};

/** Selection creates metadata and starts source recovery without awaiting I/O.
 * Staging copies into the owning workspace; send awaits its confirmed path. */
export async function filesToAttachments(
  files: FileList | File[] | null | undefined,
  opts: FilesToAttachmentsOpts,
): Promise<ComposerAttachment[]> {
  return Array.from(files ?? []).map((file) => {
    const kind = file.type.startsWith("image/") ? "image" : "file";
    const extension = PASTED_IMAGE_EXTENSIONS[file.type];
    const name = file.name.trim() ? file.name :
      kind === "image" ? `pasted-image${extension ? `.${extension}` : ""}` : "attachment";
    const validation = validateAttachmentFile({
      name,
      mimeType: file.type,
      size: file.size,
    });
    const attachment: ComposerAttachment = {
      id: `att-${crypto.randomUUID()}`,
      name,
      mimeType: file.type || "application/octet-stream",
      kind,
      delivery: "reference",
      ...(opts.portableSources ? { sourcePortable: true } : {}),
      data: "",
      size: file.size,
      validation,
      ...(validation.ok ? { sourceFile: file } : {}),
    };
    if (validation.ok) void prepareAttachmentSource(attachment).catch(() => {});
    return attachment;
  });
}
