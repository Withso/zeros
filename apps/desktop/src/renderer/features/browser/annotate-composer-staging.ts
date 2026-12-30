// Notes reach the chat the way a picked element always has: one image pill
// per element screenshot or region picture and one text pill with the words,
// each element's details and each region's elements
// (element-composer-staging.ts). Nothing is sent; the user reviews
// the composer and sends it.

import { validateAttachmentFile } from "@zeros/protocol/attachment-policy";

import { deliverFilesToChat } from "../agent/composer-file-attachment-delivery";
import { filesPerMessage } from "../remote-hosts/adds-to-chat";
import {
  buildElementDetailsText,
  elementDetailsFileName,
  elementScreenshotFile,
  imageFileFromDataUrl,
} from "./element-composer-staging";
import { annotatePageLine, htmlPageLabel, parseHtmlPage } from "./annotate-html-page";
import {
  WEB_PAGES,
  annotatePromptText,
  elementItemAsSelection,
  noteItemsInOrder,
  type AnnotateItem,
  type AnnotateRegionElement,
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

type RegionItem = Extract<AnnotateItem, { kind: "region" }>;

/** What staging needs to know about a region's picture. */
export interface AnnotateRegionPicture {
  /** `data:image/…`, drawings included. */
  dataUrl?: string;
  /** The user drew on it. */
  drawn: boolean;
}

function regionElementLine(element: AnnotateRegionElement, index: number, withText: boolean): string {
  const heading = element.componentName
    ? `${element.componentName} (<${element.tag}>)`
    : `<${element.tag}>`;
  return (
    `    ${index + 1}. ${heading}\n       selector: ${element.selector}` +
    (withText && element.text ? `\n       text: ${element.text}` : "") +
    (element.hasShadowRoot ? "\n       note: inside shadow-DOM" : "")
  );
}

/** One region for the agent (A14): where it is, its picture, and the
 * elements under it, so the code can be found. */
export function regionBlock(
  item: RegionItem,
  url: string,
  picture: { fileName: string | null; drawn: boolean },
): string {
  const lines = [
    `Region ${Math.round(item.rect.width)} × ${Math.round(item.rect.height)} ` +
      `at ${Math.round(item.rect.x)}, ${Math.round(item.rect.y)} (page px)`,
    `  ${annotatePageLine(url, item.href)}`,
    picture.fileName
      ? `  picture: ${picture.fileName}${picture.drawn ? " (red marks are the user’s drawings)" : ""}`
      : "  picture: not available",
  ];
  const elements = item.elements ?? [];
  if (elements.length > 0) {
    lines.push("  elements under it:");
    const withText = parseHtmlPage(url) !== null;
    elements.forEach((element, index) => lines.push(regionElementLine(element, index, withText)));
  }
  return lines.join("\n");
}

function noteDetails(
  note: AnnotateNoteForChat,
  heading: string | null,
  elements: SelectedElement[],
  regions: string[],
): string {
  const prompt = annotatePromptText(note.segments, note.items);
  const lead = heading ? `${heading}\n${prompt}` : prompt;
  const parts: string[] = [];
  parts.push(
    elements.length > 0
      ? buildElementDetailsText(elements, lead, note.pageUrl)
      : lead,
  );
  parts.push(...regions);
  return parts.join("\n\n");
}

/** Every file for these notes: pictures in pill order (element screenshots
 * and region pictures), then one text file. A single note keeps the shape a
 * single pick always had. */
export function buildAnnotateComposerFiles(
  notes: readonly AnnotateNoteForChat[],
  screenshotOf: (itemId: string) => string | undefined,
  regionPictureOf: (itemId: string) => AnnotateRegionPicture | undefined = () => undefined,
  from = WEB_PAGES.from,
  /** How many of them fit beside the text, which always goes. */
  pictures = Infinity,
): File[] {
  const images: File[] = [];
  const sections: string[] = [];
  let imageIndex = 0;
  const allElements: SelectedElement[] = [];
  let regionCount = 0;
  notes.forEach((note, index) => {
    const elements: SelectedElement[] = [];
    const regions: string[] = [];
    for (const item of noteItemsInOrder(note.segments, note.items)) {
      if (item.kind === "element") {
        const element = elementItemAsSelection(item, images.length < pictures ? screenshotOf(item.id) : undefined);
        const image = elementScreenshotFile(element, imageIndex);
        imageIndex += 1;
        if (image) images.push(image);
        elements.push(element);
        continue;
      }
      const picture = images.length < pictures ? regionPictureOf(item.id) : undefined;
      const image = imageFileFromDataUrl(picture?.dataUrl, "region", imageIndex);
      imageIndex += 1;
      if (image) images.push(image);
      regions.push(
        regionBlock(item, note.pageUrl, {
          fileName: image?.name ?? null,
          drawn: picture?.drawn === true,
        }),
      );
    }
    allElements.push(...elements);
    regionCount += regions.length;
    const page = parseHtmlPage(note.pageUrl);
    const heading =
      notes.length === 1
        ? null
        : `Note ${note.number ?? index + 1} · ${page ? htmlPageLabel(page) : note.pageUrl}`;
    sections.push(noteDetails(note, heading, elements, regions));
  });
  const text =
    notes.length === 1
      ? sections[0]
      : `${notes.length} notes from ${from}\n\n${sections.join("\n\n")}`;
  const name =
    notes.length === 1 && allElements.length > 0 && regionCount === 0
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
  regionPictureOf,
  from,
}: {
  notes: readonly AnnotateNoteForChat[];
  activeChatId: string | null;
  screenshotOf: (itemId: string) => string | undefined;
  regionPictureOf?: (itemId: string) => AnnotateRegionPicture | undefined;
  /** Where the pages are that they belong to. */
  from?: string;
}): StageAnnotateNotesResult {
  if (notes.length === 0) return { ok: false, reason: "no-notes" };
  if (!activeChatId) return { ok: false, reason: "no-active-chat" };
  const files = buildAnnotateComposerFiles(notes, screenshotOf, regionPictureOf, from, filesPerMessage(activeChatId) - 1);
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
