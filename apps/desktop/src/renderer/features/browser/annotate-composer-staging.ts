// Notes reach the chat the way a picked element always has: one image pill
// per element screenshot and one text pill with the words and each element's
// details (element-composer-staging.ts). Nothing is sent; the user reviews
// the composer and sends it.

import { validateAttachmentFile } from "@zeros/protocol/attachment-policy";

import { deliverFilesToChat } from "../agent/composer-file-attachment-delivery";
import {
  buildElementDetailsText,
  elementDetailsFileName,
  elementScreenshotFile,
} from "./element-composer-staging";
import {
  annotatePromptText,
  elementItemAsSelection,
  noteItemsInOrder,
  type AnnotateItem,
  type AnnotateSegment,
} from "./annotate-model";
import type { SelectedElement } from "./use-iframe-webview";

export interface AnnotateNoteForChat {
  pageUrl: string;
  segments: readonly AnnotateSegment[];
  items: readonly AnnotateItem[];
  /** Pin number of a saved note. */
  number?: number;
}

export const ANNOTATE_NOTES_FILE = "annotate-notes.txt";

function regionBlock(item: Extract<AnnotateItem, { kind: "region" }>, url: string): string {
  return (
    `Region ${Math.round(item.rect.width)} × ${Math.round(item.rect.height)} ` +
    `at ${Math.round(item.rect.x)}, ${Math.round(item.rect.y)}\n  url: ${item.href || url}`
  );
}

function noteDetails(
  note: AnnotateNoteForChat,
  heading: string | null,
  elements: SelectedElement[],
): string {
  const items = noteItemsInOrder(note.segments, note.items);
  const prompt = annotatePromptText(note.segments, note.items);
  const lead = heading ? `${heading}\n${prompt}` : prompt;
  const regions = items.filter(
    (item): item is Extract<AnnotateItem, { kind: "region" }> => item.kind === "region",
  );
  const parts: string[] = [];
  parts.push(
    elements.length > 0
      ? buildElementDetailsText(elements, lead, note.pageUrl)
      : lead,
  );
  for (const region of regions) parts.push(regionBlock(region, note.pageUrl));
  return parts.join("\n\n");
}

/** Every file for these notes: screenshots in pill order, then one text file.
 * A single note keeps the shape a single pick always had. */
export function buildAnnotateComposerFiles(
  notes: readonly AnnotateNoteForChat[],
  screenshotOf: (itemId: string) => string | undefined,
): File[] {
  const images: File[] = [];
  const sections: string[] = [];
  let imageIndex = 0;
  const allElements: SelectedElement[] = [];
  notes.forEach((note, index) => {
    const elements = noteItemsInOrder(note.segments, note.items)
      .filter((item): item is Extract<AnnotateItem, { kind: "element" }> => item.kind === "element")
      .map((item) => elementItemAsSelection(item, screenshotOf(item.id)));
    for (const element of elements) {
      const image = elementScreenshotFile(element, imageIndex);
      imageIndex += 1;
      if (image) images.push(image);
    }
    allElements.push(...elements);
    const heading =
      notes.length === 1
        ? null
        : `Note ${note.number ?? index + 1} · ${note.pageUrl}`;
    sections.push(noteDetails(note, heading, elements));
  });
  const text =
    notes.length === 1
      ? sections[0]
      : `${notes.length} notes from the Browser\n\n${sections.join("\n\n")}`;
  const name =
    notes.length === 1 && allElements.length > 0
      ? elementDetailsFileName(allElements)
      : ANNOTATE_NOTES_FILE;
  return [...images, new File([text], name, { type: "text/plain" })];
}

export type StageAnnotateNotesResult =
  | { ok: true; chatId: string; files: File[] }
  | { ok: false; reason: "no-active-chat" | "no-notes" }
  | { ok: false; reason: "invalid-file"; fileName: string; detail: string };

/** Stage notes in the active chat's composer, leaving focus in the tab: the
 * card that confirms it offers to open the chat. */
export function stageAnnotateNotesInComposer({
  notes,
  activeChatId,
  screenshotOf,
}: {
  notes: readonly AnnotateNoteForChat[];
  activeChatId: string | null;
  screenshotOf: (itemId: string) => string | undefined;
}): StageAnnotateNotesResult {
  if (notes.length === 0) return { ok: false, reason: "no-notes" };
  if (!activeChatId) return { ok: false, reason: "no-active-chat" };
  const files = buildAnnotateComposerFiles(notes, screenshotOf);
  for (const file of files) {
    const validation = validateAttachmentFile({
      name: file.name,
      mimeType: file.type,
      size: file.size,
    });
    if (!validation.ok) {
      return {
        ok: false,
        reason: "invalid-file",
        fileName: file.name,
        detail: validation.reason ?? "This file can’t be attached.",
      };
    }
  }
  deliverFilesToChat(
    activeChatId,
    {
      id: `browser-annotate-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      files,
    },
    { focus: false },
  );
  return { ok: true, chatId: activeChatId, files };
}
