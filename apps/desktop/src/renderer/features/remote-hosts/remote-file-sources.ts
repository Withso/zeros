import type { RemoteWorkspaceTarget } from "@zeros/protocol/remote-host";
import type { FileSource, MessageFile } from "../../../../shared/remote-attachment-contract";
import type { RemoteAttachments } from "../../platform/bridge/remote-attachments";

/** What files here were made from: an issue, so that another one can take its place, a terminal, or words of a chat. And what
 * the box calls those. A message keeps neither. Main keeps both with the file, for the box after the app's start. */
const keys = new Map<string, string>(), labels = new Map<string, string>(), asked = new Map<string, Promise<void>>();
export const nameSource = (key: string, label: string): void => { labels.set(key, label); };
export const madeFrom = (attachmentId: string, key: string): void => { keys.set(attachmentId, key); };
export function sourceOf(attachmentId: string): FileSource | undefined {
  const key = keys.get(attachmentId);
  return key === undefined ? undefined : { key, label: labels.get(key) ?? "" };
}

/** Before the box shows files that this window hasn't had. Each is asked for once, and whoever asks meanwhile waits too. */
export async function recallSources(attachments: Pick<RemoteAttachments, "madeFrom"> | undefined, target: RemoteWorkspaceTarget | null, files: readonly MessageFile[]): Promise<void> {
  if (!target || !attachments) return;
  const recall = async (attachmentId: string) => {
    const source = await attachments.madeFrom(target, attachmentId);
    if (!source || keys.has(attachmentId)) return;
    madeFrom(attachmentId, source.key);
    if (source.label && !labels.has(source.key)) nameSource(source.key, source.label);
  };
  await Promise.all(files.map(({ attachmentId }) => {
    if (keys.has(attachmentId)) return;
    const asking = asked.get(attachmentId) ?? recall(attachmentId);
    asked.set(attachmentId, asking);
    return asking;
  }));
}

/** As after the app's end. */
export function forgetSources(): void { for (const held of [keys, labels, asked]) held.clear(); }
