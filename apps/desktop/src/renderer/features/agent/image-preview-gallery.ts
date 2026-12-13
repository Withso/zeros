import type { AgentTextMessageAttachment } from "@zeros/protocol/agent-messages";
import { validMessageDesignFrame } from "./design-frame-pill";

/** One image the full-screen preview can show. A disk-backed transcript image
 *  is read only while it is the one on screen. */
export interface ImagePreviewItem {
  name: string;
  cwd?: string | null;
  diskPath?: string;
  attachmentId?: string;
  /** A source already in hand: a data, blob or legacy file URL. */
  src?: string;
}

/** Thumbnails a sent message shows before the rest collapse into "+N". */
export const SENT_IMAGE_THUMBNAILS = 4;

/** The ends hold, as in the attached-files viewer. */
export function stepPreviewIndex(index: number, delta: number, count: number): number {
  return Math.min(Math.max(index + delta, 0), Math.max(count - 1, 0));
}

type SentAttachment = Pick<
  AgentTextMessageAttachment,
  "kind" | "name" | "diskPath" | "attachmentId" | "thumbnailUri" | "designFrame"
>;

/** The images of one sent message, in the order they were composed. Design
 *  frames keep their own pill, and videos are files, so neither is listed. */
export function sentMessageImages(
  attachments: readonly SentAttachment[] | undefined,
  cwd: string | null | undefined,
): ImagePreviewItem[] {
  const images: ImagePreviewItem[] = [];
  for (const attachment of attachments ?? []) {
    if (attachment.kind !== "image" || validMessageDesignFrame(attachment.designFrame)) continue;
    if (!attachment.thumbnailUri && !(cwd && attachment.diskPath)) continue;
    images.push({
      name: attachment.name,
      cwd,
      diskPath: attachment.diskPath,
      attachmentId: attachment.attachmentId,
      src: attachment.thumbnailUri,
    });
  }
  return images;
}
