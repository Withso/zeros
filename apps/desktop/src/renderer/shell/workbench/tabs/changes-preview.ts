import type { ChangedFile } from "./changes-parse";

const PREVIEW_FILE = /\.(md|markdown|mdx|svg)$/i;
const MAX_CHOICES = 512;
/** A card's Preview/Diff choice for this session, per comparison and file. */
const choices = new Map<string, boolean>();

/** A Markdown or SVG card can show its new version rendered. A deleted file has no
 *  new version and a conflicted one shows its blocks, so both keep the diff. */
export function canPreviewChange(file: ChangedFile): boolean {
  return (
    PREVIEW_FILE.test(file.path) &&
    !file.binary &&
    file.status !== "deleted" &&
    file.status !== "conflicted"
  );
}

export function isSvgChange(path: string): boolean {
  return /\.svg$/i.test(path);
}

export function isNewChange(file: ChangedFile): boolean {
  return file.status === "added" || file.status === "untracked" || file.isNewFile === true;
}

/** A new file opens rendered; a modified one opens on its diff. */
export function changePreviewShown(ownerKey: string, file: ChangedFile): boolean {
  if (!canPreviewChange(file)) return false;
  return (
    choices.get(JSON.stringify([ownerKey, file.path])) ?? isNewChange(file)
  );
}

export function setChangePreview(ownerKey: string, path: string, preview: boolean): void {
  const key = JSON.stringify([ownerKey, path]);
  choices.delete(key);
  choices.set(key, preview);
  while (choices.size > MAX_CHOICES) choices.delete(choices.keys().next().value!);
}

export function resetChangePreviewForTests(): void {
  choices.clear();
}
