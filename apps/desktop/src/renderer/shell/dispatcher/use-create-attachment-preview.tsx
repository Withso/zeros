import { useCallback, useEffect, useRef, useState } from "react";
import type { ComposerAttachment } from "../../features/agent/composer-attachments";
import { CreateAttachmentPreviewPanel } from "./create-attachment-preview-panel";

/** The file that Create shows beside its box. `draftKey`: what is being written, so another draft closes it. */
export function useCreateAttachmentPreview(active: boolean, draftKey: string | null) {
  const [preview, setPreview] = useState<{ draftKey: string; attachment: ComposerAttachment; returnFocus: HTMLElement | null } | null>(null);
  const previewRef = useRef(preview);
  previewRef.current = preview;
  useEffect(() => { setPreview(null); }, [active, draftKey]);
  const open = useCallback((attachment: ComposerAttachment) => {
    if (active && draftKey) setPreview({ draftKey, attachment, returnFocus: document.activeElement instanceof HTMLElement ? document.activeElement : null });
  }, [active, draftKey]);
  /** Closes it once its file is taken out of the box. */
  const changed = useCallback((attachments: readonly ComposerAttachment[]) => {
    const current = previewRef.current;
    if (current?.draftKey === draftKey && !attachments.some(attachment => attachment.id === current.attachment.id)) setPreview(null);
  }, [draftKey]);
  /** False: none was open. */
  const close = () => {
    if (preview?.draftKey !== draftKey) return false;
    if (preview.returnFocus?.isConnected) preview.returnFocus.focus();
    setPreview(null);
    return true;
  };
  const panel = active && preview?.draftKey === draftKey && (
    <CreateAttachmentPreviewPanel key={JSON.stringify([draftKey, preview.attachment.id])} attachment={preview.attachment} onClose={close} />
  );
  return { open, changed, close, panel };
}
