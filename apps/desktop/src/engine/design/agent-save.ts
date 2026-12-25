import { randomBytes } from "node:crypto";
import { rmdir } from "node:fs/promises";
import path from "node:path";
import type { DesignFrameResult, DesignPlace, DesignTouch } from "@zeros/design-runtime/agent-change";
import type { DesignConflict } from "@zeros/design-runtime/agent-seen";
import { formatDesignAddress, type designChangeAnswerSchema } from "@zeros/design-runtime/agent-tools";
import type { z } from "zod";
import { designAgentFrameRow } from "./agent-frame";
import type { DesignAgentMemory } from "./agent-memory";
import { DesignAgentToolError, type DesignAgentFolder } from "./agent-target";
import { forgetDesignComponentRender } from "./component-last-good";
import { designDocumentIdForFrame, forgetWorkspaceDesignApiFrames, getWorkspaceDesignApi } from "./design-api";
import { designDirectoryNameFor, withoutDesignDirectoryNameLease } from "./directory-registry";
import type { CanvasDocument, CanvasPage, DesignFrameChange, DesignFrameRestorePoint } from "./document-model";
import { writeCanvas } from "./document-storage";
import { designFrameOrder, designFrameRestorePoint } from "./frame-lifecycle";
import type { DesignStorageChange } from "./metadata";
import { captureDesignCatalogPoint, type DesignCatalogRestorePoint } from "./page-history";
import { designFramePage } from "./pages";
import { captureCatalogDesignHistory, catalogDesignHistoryEntry, MAX_DESIGN_HISTORY_BYTES, transferDesignHistoryBytes, type WorkspaceDesignHistoryEntry } from "./workspace-history";

/** What an answer says of the write itself. */
export type DesignAgentAnswer = Pick<z.infer<typeof designChangeAnswerSchema>, "change" | "turn" | "touched" | "skipped">;

/** The conversation a change belongs to. */
export interface DesignAgentConversation {
  /** The agent's turn. A person can take back all of its changes. */
  turn: string;
  /** Throws once this conversation may no longer write. */
  assertCurrent(): void;
  /** Adds one step to the person's Undo. */
  record(root: string, entry: WorkspaceDesignHistoryEntry): void;
  /** Tells the open canvases of this checkout. */
  changed?(root: string): void;
}

/** A frame, a layer in it, or something on a page by the page's folder and its
 * id, and what happened to it. */
export type DesignAgentTouch = DesignTouch & { name: string };

/** One entry of a page's own list, or a page itself, before and after. */
interface Listed<Entry> { index: number; before: Entry | null; after: Entry | null }

/** What one change did, by frame, page and item, so that it can be taken back
 * while others go on with their work. */
export interface DesignAgentChange {
  id: string;
  folder: DesignAgentFolder;
  touched: readonly DesignAgentTouch[];
  frames: readonly DesignFrameChange[];
  items: readonly (Listed<Record<string, unknown>> & { page: string; folder: string; id: string })[];
  pages: readonly Listed<CanvasPage>[];
}

/** A Design folder with a change in it that is not written yet. */
export interface DesignAgentDraft {
  folder: DesignAgentFolder;
  /** The canvas as it was read, and with the change. */
  came: DesignCatalogRestorePoint;
  canvas: CanvasDocument;
  frames: readonly DesignFrameResult[];
  touched: readonly DesignAgentTouch[];
}

/** Writes everything or nothing, and gives the person one step to take it back. */
export async function saveDesignAgentChange({ folder, came, canvas, frames: changed, touched }: DesignAgentDraft, conversation: DesignAgentConversation): Promise<DesignAgentChange> {
  const { checkout: { root }, directory } = folder;
  const change = { id: `change-${randomBytes(6).toString("hex")}`, folder, touched };
  const items = touched.filter(({ file }) => file.endsWith("/"));
  if (!changed.length && !items.length) return { ...change, frames: [], items: [], pages: [] };
  // The person's Undo is for the folder that is open. An agent may work in another one.
  const open = withoutDesignDirectoryNameLease(() => designDirectoryNameFor(root)) === directory;
  const api = open ? getWorkspaceDesignApi(root) : undefined;
  const steps = await captureCatalogDesignHistory(api ? changed.flatMap(({ file, before }) => (before === null ? [] : [file])) : [], file => api!.captureLocalHistory(designDocumentIdForFrame(file)));
  const texts = new Map<string, Pick<DesignStorageChange, "before" | "after">>();
  const text = (file: string, side: Partial<Pick<DesignStorageChange, "before" | "after">>) => texts.set(file, { before: null, after: null, ...texts.get(file), ...side });
  for (const { file, to, before, after } of changed) {
    if (before !== null) text(file, { before });
    if (after !== null) text(to, { after });
  }
  const sources = [...texts].flatMap(([file, { before, after }]) => (before === after ? [] : [{ file: `${directory}/${file}`, before, after }]));
  await writeCanvas(root, canvas, [...sources], { rollbackOnFailure: true });
  // Only the write gives a new frame its place in its page.
  const frames = changed.map(({ file, to, before, after }): DesignFrameChange => ({
    before: before === null ? null : restorePoint(came.canvas, file, before), after: after === null ? null : restorePoint(canvas, to, after) }));
  const pages = listed(came.canvas.pages!, canvas.pages!);
  // A folder that someone else keeps a file in stays.
  for (const { before, after } of pages) if (before && !after) await rmdir(path.join(root, directory, before.folder!)).catch(() => {});
  const gone = changed.flatMap(({ file, to, before, after }) => (before !== null && (after === null || file !== to) ? [file] : []));
  for (const file of gone) forgetDesignComponentRender(root, file);
  forgetWorkspaceDesignApiFrames(root, gone);
  if (open) {
    const shown = changed.find(({ before }) => before === null) ?? changed.find(({ after }) => after !== null) ?? changed[0];
    // Pages and notes are part of the whole canvas, so their step holds all of that.
    if (items.length || pages.length) {
      const page = shown?.after != null ? designFramePage(canvas, shown.to) : canvas.pages!.find(({ folder }) => `${folder}/` === items[0]?.file);
      conversation.record(root, catalogDesignHistoryEntry({ before: came, after: captureDesignCatalogPoint(root, canvas), sources }, page?.id, steps.checkpoints, steps.complete, shown ? undefined : items[0]!.layer));
    } else {
      const entry: WorkspaceDesignHistoryEntry = { kind: "transfer", changes: byFile(frames), beforeHistory: steps.checkpoints, afterHistory: [], frame: shown!.to, bytes: 0 };
      entry.bytes = steps.complete ? transferDesignHistoryBytes(entry) : MAX_DESIGN_HISTORY_BYTES + 1;
      conversation.record(root, entry);
    }
  }
  conversation.changed?.(root);
  return { ...change, frames, pages, items: items.map(({ file, layer }) => itemChange(came.canvas, canvas, file, layer!)) };
}

/** The conversation knows what it wrote itself. */
export function rememberDesignAgentChange({ folder, canvas, frames, touched }: DesignAgentDraft, memory: DesignAgentMemory): void {
  const news = touched.flatMap(({ file, layer, was }) => {
    const source = was && was.file !== file && frames.find(({ file }) => file === was.file)?.before;
    const found = source && was.layer !== undefined && layer !== undefined && memory.frame(folder, was.file)?.newsOf(source, was.layer);
    return found ? [{ file, layer, found }] : [];
  });
  for (const { file, before, after } of frames) if (before === null || after === null) memory.forget(folder, file);
  memory.moved(folder, frames.filter(({ file, to, before, after }) => file !== to && before !== null && after !== null));
  for (const { to, before, after } of frames) {
    if (after === null) continue;
    if (before !== null) memory.frame(folder, to)?.landed(before, after, touched.flatMap(({ kind, file, layer }) => (kind === "moved" && file === to && layer !== undefined ? [layer] : [])));
    else {
      memory.saw(folder, to, after);
      memory.listed(folder, to, designAgentFrameRow(canvas, to), true);
    }
    for (const { layer, found } of news.filter(({ file }) => file === to)) memory.frame(folder, to)?.took(after, layer, found);
  }
}

const restorePoint = (canvas: CanvasDocument, file: string, source: string): DesignFrameRestorePoint =>
  ({ ...designFrameRestorePoint(canvas, file, source), ...designFrameOrder(canvas, file) });

/** What each file had and has. A frame that moves can take the file of another.
 * One that stays where it is keeps its place in the order by itself. */
function byFile(frames: readonly DesignFrameChange[]): DesignFrameChange[] {
  const files = new Map<string, DesignFrameChange>();
  const inPlace = ({ pageIndex: _page, frameIndex: _frame, ...point }: DesignFrameRestorePoint) => point;
  for (const { before, after } of frames) {
    const stays = before?.file === after?.file;
    if (before) files.set(before.file, { after: null, ...files.get(before.file), before: stays ? inPlace(before) : before });
    if (after) files.set(after.file, { before: null, ...files.get(after.file), after: stays ? inPlace(after) : after });
  }
  return [...files.values()];
}

/** The pages that only one of them has. */
function listed(before: readonly CanvasPage[], after: readonly CanvasPage[]): Listed<CanvasPage>[] {
  const only = (pages: readonly CanvasPage[], others: readonly CanvasPage[]) => pages.flatMap((page, index) => (others.some(({ id }) => id === page.id) ? [] : [{ page, index }]));
  return [...only(before, after).map(({ page, index }) => ({ index, before: page, after: null })), ...only(after, before).map(({ page, index }) => ({ index, before: null, after: page }))];
}

function itemChange(came: CanvasDocument, canvas: CanvasDocument, folder: string, id: string): DesignAgentChange["items"][number] {
  const page = canvas.pages!.find(page => `${page.folder}/` === folder)!;
  const [before, after] = [came, canvas].map(({ pages }) => {
    const items = designPageItems(pages!.find(({ id }) => id === page.id));
    const index = items.findIndex(item => item.id === id);
    return { index, item: items[index] ?? null };
  });
  return { page: page.id, folder, id, index: Math.max(before!.index, after!.index), before: before!.item, after: after!.item };
}

/** A page's notes and other items as its file has them. */
export const designPageItems = (page: CanvasPage | undefined): Record<string, unknown>[] => (Array.isArray(page?.items) ? page.items as Record<string, unknown>[] : []);

export const formatDesignAgentPlace = ({ address }: DesignAgentFolder, { file, layer }: DesignPlace) => formatDesignAddress({ path: `${address}${file}`, id: layer });

export function designAgentAnswer({ id, folder, touched }: DesignAgentChange, { turn }: DesignAgentConversation, skipped: DesignAgentAnswer["skipped"]): DesignAgentAnswer {
  return {
    change: id, turn, skipped,
    touched: touched.map(({ was, name, kind, ...place }) => ({ target: formatDesignAgentPlace(folder, place), ...(was ? { was: formatDesignAgentPlace(folder, was) } : {}), name, kind })),
  };
}

/** How much of what someone else wrote one refusal shows. */
export const SHOWN_CONFLICTS = 10;
const SHOWN_CHARS = 500;

/** Someone else changed these in `file` since. */
export function changedSince(folder: DesignAgentFolder, conflicts: readonly (DesignConflict & { file: string })[], message?: string): DesignAgentToolError {
  return new DesignAgentToolError("changed", undefined, message, { conflicts: conflicts.map(({ file, layer, property, current }) => ({
    target: formatDesignAgentPlace(folder, { file, layer }), property,
    current: current !== null && current.length > SHOWN_CHARS ? `${current.slice(0, SHOWN_CHARS - 1)}…` : current,
  })) });
}
