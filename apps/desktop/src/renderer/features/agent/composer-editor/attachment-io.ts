import { validateAttachmentFile } from "@zeros/protocol/attachment-policy";
import type { ComposerAttachment } from "../composer-attachments";
import { prepareAttachmentSource } from "../attachment-sources";
import { ATTACHMENT_LIMITS } from "../../../../../shared/remote-attachment-contract";
import { FILE_TOO_LARGE } from "../../../platform/bridge/remote-attachments";

/** One for another computer has the id it gets there, and no copy of it is kept here for a later start. */
function forComputer(attachment: ComposerAttachment): ComposerAttachment {
  attachment.contextAttachmentId = attachment.id.slice(-36);
  if (attachment.size > ATTACHMENT_LIMITS.fileBytes) attachment.validation = { ok: false, reason: FILE_TOO_LARGE };
  return attachment;
}

/** Clipboard/transcript text follows the same path-delivery policy as imports.
 * Keep the supplied string out of persistent composer state. */
export function textFileAttachment(
  name: string,
  text: string,
  id = `att-${crypto.randomUUID()}`,
  computer = false,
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
  if (computer) return forComputer(attachment);
  if (validation.ok) void prepareAttachmentSource(attachment).catch(() => {});
  return attachment;
}

export interface FilesToAttachmentsOpts {
  agentName: string | null | undefined;
  agentSupportsImage: boolean | undefined;
  modelId: string | null | undefined;
  portableSources?: boolean;
  /** They go to another computer. */
  computer?: boolean;
  /** Clipboard files: an unnamed bitmap gets a paste-time name. */
  pasted?: boolean;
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

// Chromium names every clipboard bitmap "image.png"; it is not the user's name.
const CLIPBOARD_IMAGE_NAME = /^image(?:\.[a-z0-9]+)?$/i;

let lastPasteStamp = "";
let pastesThisSecond = 0;

/** "Pasted image 14.31.22.png", then "Pasted image 14.31.22 (2).png" for
 * another paste in the same second, so chips in one message stay distinct. */
export function pastedAttachmentName(
  kind: "image" | "text",
  extension: string | undefined,
  now: Date = new Date(),
): string {
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join(".");
  const stamp = `${kind} ${time}`;
  pastesThisSecond = stamp === lastPasteStamp ? pastesThisSecond + 1 : 1;
  lastPasteStamp = stamp;
  const counter = pastesThisSecond > 1 ? ` (${pastesThisSecond})` : "";
  return `Pasted ${stamp}${counter}${extension ? `.${extension}` : ""}`;
}

function attachmentName(file: File, kind: "image" | "file", pasted: boolean | undefined): string {
  const extension = PASTED_IMAGE_EXTENSIONS[file.type];
  const name = file.name.trim();
  if (pasted && kind === "image" && (!name || CLIPBOARD_IMAGE_NAME.test(name))) {
    return pastedAttachmentName("image", extension);
  }
  if (name) return file.name;
  return kind === "image" ? `pasted-image${extension ? `.${extension}` : ""}` : "attachment";
}

/** Selection creates metadata and starts source recovery without awaiting I/O.
 * Staging copies into the owning workspace; send awaits its confirmed path. */
export async function filesToAttachments(
  files: FileList | File[] | null | undefined,
  opts: FilesToAttachmentsOpts,
): Promise<ComposerAttachment[]> {
  return Array.from(files ?? []).map((file) => {
    const kind = file.type.startsWith("image/") ? "image" : "file";
    const name = attachmentName(file, kind, opts.pasted);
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
    if (opts.computer) return forComputer(attachment);
    if (validation.ok) void prepareAttachmentSource(attachment).catch(() => {});
    return attachment;
  });
}
