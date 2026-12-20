import type { ChangedFile } from "./changes-parse";

const MARKDOWN_FILE = /\.(md|markdown|mdx)$/i;
const MAX_CHOICES = 512;
/** A card's Preview/Diff choice for this session, per comparison and file. */
const choices = new Map<string, boolean>();

/** A Markdown card can show its new version rendered. A deleted file has no
 *  new version and a conflicted one shows its blocks, so both keep the diff. */
export function canPreviewChangedMarkdown(file: ChangedFile): boolean {
  return (
    MARKDOWN_FILE.test(file.path) &&
    !file.binary &&
    file.status !== "deleted" &&
    file.status !== "conflicted"
  );
}

/** New Markdown opens rendered; a modified file opens on its diff. */
export function changedMarkdownPreviewShown(ownerKey: string, file: ChangedFile): boolean {
  if (!canPreviewChangedMarkdown(file)) return false;
  return (
    choices.get(JSON.stringify([ownerKey, file.path])) ??
    (file.status === "added" || file.status === "untracked" || file.isNewFile === true)
  );
}

export function setChangedMarkdownPreview(ownerKey: string, path: string, preview: boolean): void {
  const key = JSON.stringify([ownerKey, path]);
  choices.delete(key);
  choices.set(key, preview);
  while (choices.size > MAX_CHOICES) choices.delete(choices.keys().next().value!);
}

export function resetChangedMarkdownPreviewForTests(): void {
  choices.clear();
}
