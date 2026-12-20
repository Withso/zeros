// What a region holds besides its place in a note: the screenshot and the
// user's drawings on it. Memory only and bounded, like element screenshots
// (annotate-notes-store.ts): after a restart a region note keeps its pill,
// size and elements and goes to the chat without a picture.

import { create } from "zustand";

import { ANNOTATE_PICK_COLORS } from "../../../../shared/annotate-colors";
import { ANNOTATE_NOTE_ITEMS_MAX, type AnnotateRect } from "./annotate-model";
import {
  ANNOTATE_MARK_WIDTH,
  ANNOTATE_MARKS_MAX,
  markPath,
  snapshotTransform,
  type AnnotateMark,
} from "./annotate-region";

/** Drawings are red (A11), the seventh pick colour. The page overlay uses the
 * matching `annotate-7` token; the composited picture needs the value. */
export const ANNOTATE_DRAW_COLOR_INDEX = 6;
/** Regions kept with their pictures, across every note and tab: as many as
 * one full note can hold, oldest out first, so a region of one note can lose
 * its picture to regions added in others. At most
 * ANNOTATE_REGION_PICTURE_MAX each for the screenshot and for the picture
 * with drawings. */
export const ANNOTATE_REGION_MEDIA_MAX = ANNOTATE_NOTE_ITEMS_MAX;
/** The size main keeps a region screenshot under (CAPTURE_OUTPUT_BYTES_MAX). */
export const ANNOTATE_REGION_PICTURE_MAX = 2 * 1024 * 1024;

export interface AnnotateRegionMedia {
  /** `data:image/…` of the part of the region that was on screen. */
  snapshot?: string;
  /** That part, in region CSS px. */
  box?: AnnotateRect;
  marks: AnnotateMark[];
  /** A screenshot is being taken. */
  capturing: boolean;
}

interface RegionMediaState {
  byId: Record<string, AnnotateRegionMedia>;
}

const EMPTY_MARKS: AnnotateMark[] = [];

export const useRegionMediaStore = create<RegionMediaState>(() => ({ byId: {} }));

// Decoded screenshots, so the composited picture is drawn without waiting.
const images = new Map<string, HTMLImageElement>();
const composites = new Map<string, { marks: AnnotateMark[]; snapshot: string; url: string }>();

function bounded(byId: Record<string, AnnotateRegionMedia>): Record<string, AnnotateRegionMedia> {
  const ids = Object.keys(byId);
  if (ids.length <= ANNOTATE_REGION_MEDIA_MAX) return byId;
  const next = { ...byId };
  for (const id of ids.slice(0, ids.length - ANNOTATE_REGION_MEDIA_MAX)) {
    delete next[id];
    images.delete(id);
    composites.delete(id);
  }
  return next;
}

function update(id: string, change: (current: AnnotateRegionMedia) => AnnotateRegionMedia): void {
  useRegionMediaStore.setState((state) => {
    const current = state.byId[id] ?? { marks: EMPTY_MARKS, capturing: false };
    const next = change(current);
    if (next === current) return state;
    // Re-inserted last, so the most recently used survive the bound.
    const { [id]: _previous, ...rest } = state.byId;
    return { byId: bounded({ ...rest, [id]: next }) };
  });
}

export function regionMedia(id: string): AnnotateRegionMedia | undefined {
  return useRegionMediaStore.getState().byId[id];
}

export function useRegionMedia(id: string): AnnotateRegionMedia | undefined {
  return useRegionMediaStore((state) => state.byId[id]);
}

export function setRegionCapturing(id: string, capturing: boolean): void {
  update(id, (current) => (current.capturing === capturing ? current : { ...current, capturing }));
}

/** Keep a new screenshot. It counts as taken once it is decoded, so the
 * picture sent right after already carries it. */
export async function setRegionSnapshot(
  id: string,
  snapshot: string | undefined,
  box: AnnotateRect | undefined,
): Promise<void> {
  images.delete(id);
  composites.delete(id);
  if (snapshot && typeof Image !== "undefined") {
    const image = new Image();
    image.src = snapshot;
    images.set(id, image);
    try {
      await image.decode?.();
    } catch {
      /* An undecodable picture still shows as a broken thumbnail at worst. */
    }
  }
  // A region deleted while its screenshot was taken stays gone.
  if (!regionMedia(id)) {
    images.delete(id);
    return;
  }
  update(id, (current) => ({
    ...current,
    snapshot,
    box: snapshot ? box : undefined,
    capturing: false,
  }));
}

export function addRegionMark(id: string, mark: AnnotateMark): void {
  update(id, (current) => {
    if (current.marks.length >= ANNOTATE_MARKS_MAX) return current;
    return { ...current, marks: [...current.marks, mark] };
  });
}

/** Take back the region's last mark; false when it has none. */
export function undoRegionMark(id: string): boolean {
  const current = regionMedia(id);
  if (!current || current.marks.length === 0) return false;
  update(id, (value) => ({ ...value, marks: value.marks.slice(0, -1) }));
  return true;
}

export function forgetRegionMedia(id: string): void {
  images.delete(id);
  composites.delete(id);
  useRegionMediaStore.setState((state) => {
    if (!state.byId[id]) return state;
    const { [id]: _removed, ...rest } = state.byId;
    return { byId: rest };
  });
}

const PICTURE_JPEG_QUALITIES = [0.85, 0.7, 0.5] as const;

/** Draw marks over a decoded screenshot; null where no canvas is available
 * or the picture can't fit ANNOTATE_REGION_PICTURE_MAX. */
export function composeRegionPicture(
  image: CanvasImageSource & { naturalWidth: number; naturalHeight: number },
  box: AnnotateRect,
  marks: readonly AnnotateMark[],
  mimeType: string,
): string | null {
  const transform = snapshotTransform(box, { width: image.naturalWidth, height: image.naturalHeight });
  if (!transform || typeof document === "undefined" || typeof Path2D === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.drawImage(image, 0, 0);
  // Canvas cannot read CSS tokens; this is the value of the annotate-7 token.
  context.strokeStyle = ANNOTATE_PICK_COLORS[ANNOTATE_DRAW_COLOR_INDEX];
  context.lineWidth = ANNOTATE_MARK_WIDTH;
  context.lineCap = "round";
  context.lineJoin = "round";
  context.setTransform(
    transform.scaleX,
    0,
    0,
    transform.scaleY,
    transform.offsetX,
    transform.offsetY,
  );
  for (const mark of marks) context.stroke(new Path2D(markPath(mark)));
  try {
    const url =
      mimeType === "image/jpeg"
        ? canvas.toDataURL("image/jpeg", 0.9)
        : canvas.toDataURL("image/png");
    // Main keeps a screenshot under its output budget; a busy page's
    // re-encoded PNG can pass it, so that one goes as a smaller JPEG. None
    // that fits: the caller sends the screenshot alone.
    if (url.length <= ANNOTATE_REGION_PICTURE_MAX) return url;
    for (const quality of PICTURE_JPEG_QUALITIES) {
      const jpeg = canvas.toDataURL("image/jpeg", quality);
      if (jpeg.length <= ANNOTATE_REGION_PICTURE_MAX) return jpeg;
    }
    return null;
  } catch {
    return null;
  }
}

/** The picture a region sends (A14): its screenshot with the drawings on it.
 * Without drawings, or where they cannot be drawn, the screenshot alone. */
export function annotateRegionPicture(id: string): string | undefined {
  const media = regionMedia(id);
  const snapshot = media?.snapshot;
  if (!media || !snapshot) return undefined;
  if (media.marks.length === 0 || !media.box) return snapshot;
  const cached = composites.get(id);
  if (cached && cached.marks === media.marks && cached.snapshot === snapshot) return cached.url;
  const image = images.get(id);
  if (!image || !image.complete || image.naturalWidth === 0) return snapshot;
  const mime = snapshot.startsWith("data:image/jpeg") ? "image/jpeg" : "image/png";
  const url = composeRegionPicture(image, media.box, media.marks, mime);
  if (!url) return snapshot;
  composites.set(id, { marks: media.marks, snapshot, url });
  return url;
}

/** Test reset. */
export function resetRegionMediaForTesting(): void {
  images.clear();
  composites.clear();
  useRegionMediaStore.setState({ byId: {} }, true);
}
