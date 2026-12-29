import { existsSync } from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { DesignFrameResult } from "@zeros/design-runtime/agent-change";
import { designFrameLayers, designLayerName } from "@zeros/design-runtime/agent-look";
import { DesignFrameSight, type DesignConflict } from "@zeros/design-runtime/agent-seen";
import { formatDesignAddress } from "@zeros/design-runtime/agent-tools";
import { rebaseDesignHtmlReferences } from "@zeros/design-web";
import { portableDesignName } from "@zeros/protocol/design-path";
import { designAgentItem, designAgentItemName } from "./agent-canvas";
import { designAgentFrameRow, designAgentItemRow, readDesignAgentFrame } from "./agent-frame";
import { designLineValues, type DesignAgentDone, type DesignAgentMemory } from "./agent-memory";
import { changedSince, designAgentAnswer, designPageItems, rememberDesignAgentChange, saveDesignAgentChange, SHOWN_CONFLICTS, type DesignAgentChange, type DesignAgentConversation, type DesignAgentTouch } from "./agent-save";
import { DesignAgentToolError, type DesignAgentFolder } from "./agent-target";
import { takeBackDesignFrameChange } from "./agent-undo-frame";
import { designComponentRegistry } from "./component-registry";
import type { CanvasDocument, CanvasPage, DesignFrameChange, DesignFrameRestorePoint } from "./document-model";
import { readCanvas } from "./document-storage";
import { initializeDesignDocumentUnlocked } from "./document-transactions";
import { assertDesignPageHasRoom } from "./frame-limits";
import { designComponentPlacementCount, designComponentPlacements, designFrameRestorePoint, putFramesBack, sameDesignFrameRestorePoint } from "./frame-lifecycle";
import { captureDesignCatalogPoint } from "./page-history";
import { designPageFrameFiles } from "./pages";
import { MAX_DESIGN_TEXT_BYTES } from "./render-budget";

type Point = DesignFrameRestorePoint & { metadata: NonNullable<DesignFrameRestorePoint["metadata"]> };
type Conflict = DesignConflict & { file: string };

/** One frame of the change: what it is to be, or nothing when it goes. */
interface FrameBack { frame: DesignFrameChange; result: DesignFrameResult; point?: Point }

interface Work {
  folder: DesignAgentFolder;
  canvas: CanvasDocument;
  /** Every frame's file by its id: a frame can have moved since. */
  files: ReadonlyMap<string | undefined, string>;
  conflicts: Conflict[];
  /** Frames whose text does not fit together, though no layer says why. */
  unclear: string[];
  /** What the conversation knows once it has read of its conflicts. */
  tell: ((shown: ReadonlySet<DesignConflict>) => void)[];
  memory: DesignAgentMemory;
}

const INVERSE = { created: "removed", removed: "created", changed: "changed", moved: "moved" } as const;

/** Takes back what one change did and nothing else, or writes nothing. It is a
 * change of its own, and taking that back does the first one again. */
export async function takeBackDesignChange(change: DesignAgentChange, conversation: DesignAgentConversation, memory: DesignAgentMemory): Promise<Pick<DesignAgentDone, "change" | "answer">> {
  const { folder, folder: { checkout: { root } } } = change;
  await initializeDesignDocumentUnlocked(root);
  const canvas = await readCanvas(root);
  const came = captureDesignCatalogPoint(root, canvas);
  const files = new Map(Object.entries(canvas.frame_info).map(([file, { id }]) => [id, file]));
  const work: Work = { folder, canvas, files, conflicts: [], unclear: [], tell: [], memory };
  const frames: FrameBack[] = [];
  for (const frame of change.frames) {
    await nextTurn();
    const back = await frameBack(work, frame);
    if (back) frames.push(back);
  }
  const items = new Set(change.items.filter(item => itemBack(work, item)).map(({ folder, id }) => `${folder}#${id}`));
  if (work.conflicts.length) {
    const shown = work.conflicts.slice(0, SHOWN_CONFLICTS);
    for (const tell of work.tell) tell(new Set(shown));
    throw changedSince(folder, shown, "Someone changed the same thing after this change, so nothing was taken back.");
  }
  if (work.unclear.length) throw new DesignAgentToolError("changed", `${folder.address}${work.unclear[0]}`, "Someone wrote into the same part of this frame after this change, so nothing was taken back.");
  if (!frames.length && !items.size) throw new DesignAgentToolError("changed", undefined, "Nothing of this change is left to take back.");
  await assertUnused(folder, canvas, frames);
  placeFrames(work, frames, change.pages);
  const names = new Map(frames.map(({ result: { to, after } }) => [to, new Map(after === null ? [] : designFrameLayers(after).map(({ key, element }) => [key, designLayerName(element)]))]));
  const touched = change.touched.flatMap(touch => (touch.file.endsWith("/") ? (items.has(`${touch.file}#${touch.layer}`) ? [itemTouch(canvas, touch)] : []) : frameTouch(canvas, frames, names, touch)));
  const draft = { folder, came, canvas, frames: frames.map(({ result }) => result), touched };
  const done = await saveDesignAgentChange(draft, conversation);
  rememberDesignAgentChange(draft, memory);
  const news = (address: string, before: Parameters<typeof designLineValues>[0], after: Parameters<typeof designLineValues>[0]) => {
    const [was, now] = [designLineValues(before), designLineValues(after)];
    memory.wrote(folder, address, after, [...new Set([...was.keys(), ...now.keys()])].filter(property => was.get(property) !== now.get(property)));
  };
  for (const { result: { file, to, before, after } } of frames) if (before !== null && after !== null) news(to, designAgentFrameRow(came.canvas, file), designAgentFrameRow(canvas, to));
  for (const { folder: page, id } of change.items) {
    const [before, after] = [came.canvas, canvas].map(canvas => designAgentItem(canvas, page, id)?.item);
    if (after) news(formatDesignAddress({ path: page, id }), before ? designAgentItemRow(before) : {}, designAgentItemRow(after));
    else memory.forget(folder, formatDesignAddress({ path: page, id }));
  }
  return { change: done, answer: designAgentAnswer(done, conversation, []) };
}

/** Whether everything that a change made is still exactly as it left it. */
export async function isDesignChangeLeft({ folder, folder: { checkout: { root } }, frames, items }: DesignAgentChange): Promise<boolean> {
  if (!frames.length && !items.length) return false;
  const canvas = await readCanvas(root);
  const there = new Set(Object.values(canvas.frame_info).map(({ id }) => id));
  for (const { before, after } of frames) {
    if (!after) {
      if (there.has(before!.metadata!.id)) return false;
      continue;
    }
    const source = canvas.frames[after.file] && await readDesignAgentFrame(folder, after.file).catch(() => undefined);
    if (source === undefined || !sameDesignFrameRestorePoint(designFrameRestorePoint(canvas, after.file, source), after)) return false;
  }
  return items.every(({ page, id, after }) => isDeepStrictEqual(designPageItems(canvas.pages!.find(({ id }) => id === page)).find(item => item.id === id) ?? null, after));
}

/** Nothing when the frame is already as it was before the change. */
async function frameBack({ folder, canvas, files, conflicts, unclear, tell, memory }: Work, frame: DesignFrameChange): Promise<FrameBack | undefined> {
  const was = frame.before as Point | null, made = frame.after as Point | null;
  const file = files.get((made ?? was)!.metadata.id);
  if (!made) return file === undefined ? { frame, result: { file: was!.file, to: was!.file, before: null, after: was!.source }, point: was! } : undefined;
  const source = file === undefined ? undefined : await readDesignAgentFrame(folder, file).catch(() => undefined);
  if (file === undefined || source === undefined) {
    if (was) conflicts.push({ file: made.file, property: "frame", current: null });
    return undefined;
  }
  const own = valuesOf(made), old = was && valuesOf(was);
  const current = valuesOf({ file, source, geometry: canvas.frames[file]!, metadata: canvas.frame_info[file]! });
  const around: Conflict[] = [], values = { ...current };
  for (const property of Object.keys(own) as (keyof typeof own)[]) {
    if (own[property] === old?.[property] || current[property] === old?.[property]) continue;
    if (current[property] === own[property]) Object.assign(values, old && { [property]: old[property] });
    else around.push({ file, property, current: property === "place" ? `${folder.address}${file}` : String(current[property]) });
  }
  let inside: DesignConflict[] = [], after: string | null = null;
  if (!was) inside = new DesignFrameSight(made.source).conflicts(source, undefined, { remove: true });
  else if (source === made.source && file === made.file) after = was.source;
  else {
    const from = ({ file: from, source }: Point) => rebaseDesignHtmlReferences(source, from, file, { strict: true });
    const back = takeBackDesignFrameChange(from(was), from(made), source);
    if ("source" in back) after = rebaseDesignHtmlReferences(back.source, file, values.place, { strict: true });
    else if (back.conflicts.length) inside = back.conflicts;
    else {
      unclear.push(file);
      return undefined;
    }
  }
  if (around.length || inside.length) {
    const named = inside.map(conflict => ({ ...conflict, file }));
    conflicts.push(...around, ...named);
    tell.push(shown => {
      memory.wrote(folder, file, designAgentFrameRow(canvas, file), around.filter(conflict => shown.has(conflict)).map(({ property }) => property));
      memory.frame(folder, file)?.told(source, named.filter(conflict => shown.has(conflict)));
    });
    return undefined;
  }
  if (!was) return { frame, result: { file, to: file, before: source, after: null } };
  if (after === source && isDeepStrictEqual(values, current)) return undefined;
  if (Buffer.byteLength(after!) > MAX_DESIGN_TEXT_BYTES) throw new DesignAgentToolError("invalid", `${folder.address}${file}`, "This would make the frame larger than 2 MB.");
  const { place: to, name: title, x, y, width: w, height: h, z } = values;
  return { frame, result: { file, to, before: source, after }, point: { ...was, file: to, source: after!, geometry: { x, y, w, h, z }, metadata: { ...canvas.frame_info[file]!, title } } };
}

const valuesOf = ({ file, geometry: { x, y, w, h, z }, metadata: { title } }: Point) => ({ place: file, name: title, x, y, width: w, height: h, z });

/** Puts one note or other item back into its page's list. False when it is
 * already as it was. */
function itemBack({ folder, canvas, conflicts, tell, memory }: Work, { page: pageId, folder: file, id, index, before, after }: DesignAgentChange["items"][number]): boolean {
  const page = canvas.pages!.find(({ id }) => id === pageId);
  const items = designPageItems(page), at = items.findIndex(item => item.id === id), current = items[at];
  const conflict = (property: string, value: unknown) => {
    const found = { file, layer: id, property: property === "title" ? "name" : property, current: value === undefined ? null : String(value) };
    conflicts.push(found);
    tell.push(shown => {
      const item = shown.has(found) && designAgentItem(canvas, file, id);
      if (item) memory.wrote(folder, formatDesignAddress({ path: file, id }), designAgentItemRow(item.item), [found.property]);
    });
    return false;
  };
  if (!page) return conflict("page", undefined);
  if (!after) {
    if (current) return false;
    page.items = [...items.slice(0, index), before!, ...items.slice(index)];
    if (!designAgentItem(canvas, file, id)) throw new DesignAgentToolError("invalid", undefined, `Its page has no room for ${folder.address}${file}#${id} any more.`);
    return true;
  }
  if (!current) return before ? conflict("item", undefined) : false;
  const next = { ...current };
  let clean = true;
  for (const property of new Set([...Object.keys(before ?? {}), ...Object.keys(after), ...Object.keys(current)])) {
    const old = before?.[property];
    if (isDeepStrictEqual(after[property], old) || (before && isDeepStrictEqual(current[property], old))) continue;
    if (!isDeepStrictEqual(current[property], after[property])) clean = conflict(property, current[property]);
    else if (old === undefined) delete next[property];
    else next[property] = old;
  }
  if (!clean || (before && isDeepStrictEqual(next, current))) return false;
  const left = items.flatMap((item, position) => (position !== at ? [item] : before ? [next] : []));
  if (left.length) page.items = left;
  else delete page.items;
  return true;
}

const same = (a: string, b: string) => portableDesignName(a) === portableDesignName(b);

/** Gives the canvas its frames and pages back, in the order they had. */
function placeFrames({ folder: { checkout: { root }, directory, address }, canvas }: Work, frames: readonly FrameBack[], pages: DesignAgentChange["pages"]): void {
  const leaving = new Set(frames.flatMap(({ result: { file, to, before, after } }) => (before !== null && (after === null || file !== to) ? [file] : [])));
  for (const file of leaving) {
    delete canvas.frames[file];
    delete canvas.frame_info[file];
  }
  for (const { index, before } of pages) if (before && !canvas.pages!.some(({ folder }) => same(folder!, before.folder!))) canvas.pages!.splice(index, 0, { ...before, frames: [] });
  const components = designComponentRegistry(canvas).files;
  const coming = frames.flatMap(({ result: { file, to, before }, point }) => (point && (before === null || file !== to) ? [point] : []));
  for (const { file, metadata } of coming) {
    const { component } = metadata as { component?: string };
    const problem = !canvas.pages!.some(({ folder }) => folder === path.posix.dirname(file)) ? "Its page is gone."
      : Object.keys(canvas.frames).some(other => same(other, file)) || (!leaving.has(file) && existsSync(path.join(root, directory, file))) ? "Another file has its name now."
      : component !== undefined && components.has(component) ? `<zd-${component}> is another component now.` : undefined;
    if (problem) throw new DesignAgentToolError("changed", `${address}${file}`, `${problem} Nothing was taken back.`);
  }
  putFramesBack(canvas, coming);
  for (const { result: { file, to, before }, point } of frames) if (point && before !== null && file === to) {
    canvas.frames[file] = point.geometry;
    canvas.frame_info[file] = point.metadata;
  }
  const files = (page: CanvasPage) => designPageFrameFiles(canvas, page);
  for (const page of canvas.pages!) if (coming.some(({ file }) => path.posix.dirname(file) === page.folder)) {
    try {
      assertDesignPageHasRoom(page.title, files(page).length - 1);
    } catch (error) {
      throw new DesignAgentToolError("invalid", `${address}${page.folder}/`, (error as Error).message);
    }
  }
  for (const { after } of pages) {
    const page = after && canvas.pages!.find(({ id }) => id === after.id);
    // It stays when someone put something else on it.
    if (page && canvas.pages!.length > 1 && !designPageItems(page).length && !files(page).length) canvas.pages!.splice(canvas.pages!.indexOf(page), 1);
  }
}

/** A component that goes would leave holes where someone placed it since. */
async function assertUnused({ checkout: { root }, address }: DesignAgentFolder, canvas: CanvasDocument, frames: readonly FrameBack[]): Promise<void> {
  const going = new Set(frames.flatMap(({ result: { file, after } }) => (after === null ? [file] : [])));
  const mains = new Map([...designComponentRegistry(canvas).files].filter(([, file]) => going.has(file)));
  const placements = await designComponentPlacements(root, canvas, mains);
  const texts = new Map(frames.map(({ result: { file, after } }) => [file, after]));
  for (const [component, users] of placements) {
    const user = [...users.keys()].find(file => !texts.has(file) || (texts.get(file) !== null && designComponentPlacementCount(texts.get(file)!, component)));
    if (user !== undefined) throw new DesignAgentToolError("changed", `${address}${user}`, `<zd-${component}> is placed here now, so nothing was taken back.`);
  }
}

function itemTouch(canvas: CanvasDocument, { file, layer, name, kind }: DesignAgentTouch): DesignAgentTouch {
  const now = designAgentItem(canvas, file, layer!);
  return { file, layer, kind: INVERSE[kind], name: now ? designAgentItemName(now.item) : name };
}

/** What happened to something in the frames, seen from the other side. */
function frameTouch(canvas: CanvasDocument, frames: readonly FrameBack[], names: ReadonlyMap<string, ReadonlyMap<string, string>>, { file, layer, was, name, kind }: DesignAgentTouch): DesignAgentTouch[] {
  // One that the change took away is called by the file it had before.
  const from = frames.find(({ frame: { before, after } }) => (kind === "removed" ? before : after)?.file === file);
  const to = was ? frames.find(({ frame: { before } }) => before?.file === was.file) : from;
  if (!from && !to) return [];
  const now = { file: from?.result.file ?? file, layer };
  if (kind === "created") return [{ ...now, kind: "removed", name }];
  const back = { file: to?.result.to ?? was?.file ?? file, layer: (was ?? { layer }).layer };
  const called = back.layer === undefined ? canvas.frame_info[back.file]?.title : names.get(back.file)?.get(back.layer);
  if (called === undefined) return [];
  const moved = was && (now.file !== back.file || now.layer !== back.layer);
  return [{ ...back, kind: kind === "moved" && was && !moved ? "changed" : INVERSE[kind], name: called, ...(moved ? { was: now } : {}) }];
}
