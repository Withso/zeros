import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { DesignFrameDraft, type DesignFrameEdit, type DesignFrameResult, type DesignPlace } from "@zeros/design-runtime/agent-change";
import type { DesignConflict } from "@zeros/design-runtime/agent-seen";
import { designFrameLayers } from "@zeros/design-runtime/agent-look";
import { designMeasuredBoxes } from "@zeros/design-runtime/agent-measure";
import { DESIGN_TOOL_ERRORS, DESIGN_TOOL_LIMITS, formatDesignAddress, type designChangeAnswerSchema, type DesignToolErrorCode, type DesignToolInput } from "@zeros/design-runtime/agent-tools";
import type { z } from "zod";
import { changeDesignAgentFrame, changeDesignAgentItem, createDesignAgentFrame, designAgentItem, type DesignAgentOrigin, type DesignAgentWork } from "./agent-canvas";
import { designAgentFrameRow, designAgentItemRow, drawDesignAgentFrame, inDesignAgentFolder, readDesignAgentFrame } from "./agent-frame";
import { lookAtDesign, lookAtDesignFrames } from "./agent-look";
import { DesignAgentMemory, designLineValues } from "./agent-memory";
import { designAgentFolders, DesignAgentToolError, designAgentTarget, readDesignAgentAddress, type DesignAgentFolder, type DesignAgentPlace, type DesignAgentTarget } from "./agent-target";
import { assertDesignCheckoutReadable } from "./checkout-status";
import { forgetDesignComponentRender } from "./component-last-good";
import { designComponentRegistry } from "./component-registry";
import { designDocumentIdForFrame, forgetWorkspaceDesignApiFrames, getWorkspaceDesignApi } from "./design-api";
import { designDirectoryNameFor, withDesignDirectoryNameLease, withoutDesignDirectoryNameLease } from "./directory-registry";
import type { CanvasDocument, DesignFrameRestorePoint } from "./document-model";
import { readCanvas, writeCanvas } from "./document-storage";
import { initializeDesignDocumentUnlocked } from "./document-transactions";
import { withDesignDocumentWrite } from "./document-write-lock";
import { designComponentPlacements, designFrameOrder, designFrameRestorePoint } from "./frame-lifecycle";
import { readDirectoryDesignLayout, type DesignStorageChange } from "./metadata";
import { captureDesignCatalogPoint, type DesignCatalogRestorePoint } from "./page-history";
import { designFramePage } from "./pages";
import { MAX_DESIGN_TEXT_BYTES } from "./render-budget";
import { captureCatalogDesignHistory, catalogDesignHistoryEntry, MAX_DESIGN_HISTORY_BYTES, transferDesignHistoryBytes, type WorkspaceDesignHistoryEntry } from "./workspace-history";
import { withDesignWriteAuthority } from "./write-authority";

type Change = DesignToolInput<"design_change">;
type Create = NonNullable<Change["create"]>[number];
type Edit = NonNullable<Change["edits"]>[number];
type Answer = z.infer<typeof designChangeAnswerSchema>;
type Skipped = Answer["skipped"][number];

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

/** One entry of the input, by its place in it. */
interface Item {
  item: string;
  target: DesignAgentTarget;
  /** What a new frame copies, or where a layer moves to. */
  other?: DesignAgentTarget;
}
interface CreateItem extends Item { create: Create; size?: DesignAgentOrigin["size"] }
interface EditItem extends Item {
  edit: Edit;
  /** The file a frame moves to. */
  to?: string;
}

/** How much of what someone else wrote one skipped item shows. */
const SHOWN_CONFLICTS = 10, SHOWN_CHARS = 500;
/** Edits hold up everything else in this process, so they take turns with it. */
const TURN_MS = 20;

/** What `design_change` does with frames, their layers and what else stands on
 * the canvas. All of it is one write and one step in the person's Undo. */
export async function changeDesign(input: Change, place: DesignAgentPlace, conversation: DesignAgentConversation, signal?: AbortSignal): Promise<Pick<Answer, "change" | "turn" | "touched" | "skipped">> {
  const memory = place.memory ?? new DesignAgentMemory();
  place = { ...place, memory };
  const folders = await designAgentFolders(place);
  if (!folders.length) throw new DesignAgentToolError("no_design_folder");
  const skipped: Skipped[] = [];
  const read = <Entry, Result>(list: "create" | "edits", entries: readonly Entry[] = [], item: (entry: Entry) => Result) =>
    entries.flatMap((entry, index) => {
      try {
        return [{ item: `${list}[${index}]`, ...item(entry) }];
      } catch (error) {
        skipped.push(refused(`${list}[${index}]`, error));
        return [];
      }
    });
  const creates: CreateItem[] = read("create", input.create, create => ({ create, target: newFrame(create.target), other: create.from === undefined ? undefined : target(create.from) }));
  const edits: EditItem[] = read("edits", input.edits, edit => {
    const at = target(edit.target);
    if (!edit.move || onCanvas(at)) return { edit, target: at };
    if (at.id !== undefined) return { edit, target: at, other: target(edit.move.to) };
    const { file, ...other } = destination(edit.move.to, at);
    return { edit, target: at, other: { ...other, file }, to: file };
  });
  const folder = (creates[0] ?? edits[0])?.target;
  if (!folder) throw nothingLanded(skipped);
  const inFolder = ({ item, target, other = target }: Item) => {
    const same = target.address === folder.address && other.address === folder.address;
    if (!same) skipped.push({ item, code: "invalid", message: "One change stays in one Design folder. Send this on its own." });
    return same;
  };
  const items = { creates: creates.filter(inFolder), edits: edits.filter(inFolder) };
  const { root } = folder.checkout;
  if (readDirectoryDesignLayout(root, folder.directory)?.canvasVersion !== 2) {
    await alone(() => initializeDesignDocumentUnlocked(root));
    throw new DesignAgentToolError("look_first", folder.address, "This Design folder had an older format. Its frames are in page folders now.",
      { look: await lookAtDesign({ target: folder.address, depth: 3 }, place, signal) });
  }
  const added = new Set(items.creates.map(({ target }) => target.file));
  await lookFirst(items.edits.filter(({ target }) => !added.has(target.file)), place, memory, signal);
  for (const create of items.creates)
    if (create.other?.id !== undefined && !(create.create.box?.width && create.create.box.height)) create.size = await drawnSize(create.other, signal);
  try {
    return await alone(() => write(folder, items, skipped, conversation, memory));
  } finally {
    memory.trim();
  }

  /** Nothing else writes to this checkout meanwhile. */
  function alone<Result>(run: () => Promise<Result>): Promise<Result> {
    const assertCurrent = () => { signal?.throwIfAborted(); conversation.assertCurrent(); };
    assertCurrent();
    return withDesignDirectoryNameLease(root, folder!.directory, () => withDesignWriteAuthority(assertCurrent, async () =>
      withDesignDocumentWrite(root, async () => {
        await assertDesignCheckoutReadable(root).catch(() => { throw new DesignAgentToolError("git_conflict", folder!.address); });
        return run();
      }, { anyDirectory: true })));
  }

  function target(address: string): DesignAgentTarget {
    const read = readDesignAgentAddress(address, place);
    const found = designAgentTarget(read, folders);
    if (!found.file || (found.file.endsWith("/") && found.id === undefined)) throw new DesignAgentToolError("invalid", formatDesignAddress(read), "Name a frame, one of its layers or a note.");
    return found;
  }

  function destination(address: string, { file }: DesignAgentTarget): DesignAgentTarget {
    const read = readDesignAgentAddress(address, place);
    const found = designAgentTarget(read, folders);
    if (!found.file || found.id !== undefined) throw new DesignAgentToolError("invalid", formatDesignAddress(read), "A frame moves to a page folder or to a new file name.");
    return found.file.endsWith("/") ? { ...found, file: `${found.file}${path.posix.basename(file)}` } : found;
  }

  function newFrame(address: string): DesignAgentTarget {
    const read = readDesignAgentAddress(address, place);
    if (read.id !== undefined || read.path.endsWith("/")) throw new DesignAgentToolError("invalid", undefined, "Name the new frame's file, such as landing/home.html in a Design folder.");
    if (!folders.some(({ address }) => read.path.startsWith(address)))
      throw new DesignAgentToolError("invalid", undefined, `This is in no Design folder. There is ${folders.map(({ address }) => address).join(", ")}.`);
    return designAgentTarget(read, folders);
  }
}

const places = ({ target, other }: Item) => (other ? [target, other] : [target]);
/** A note, section, link card or live page. */
const onCanvas = ({ file }: DesignAgentTarget) => file.endsWith("/");
const addressOf = ({ file, id }: DesignAgentTarget) => formatDesignAddress({ path: file, id });

/** What an edit makes of the line that a look has about its target. A note goes
 * with all its words. */
const lineOf = (edit: Edit): Map<string, string | undefined> => (edit.remove ? new Map([["name", undefined], ["text", undefined]]) : designLineValues(edit));

/** What an edit does inside a frame, without what it does to the frame itself. */
function insideOf({ edit: { target: _target, box: _box, move, name, ...rest }, target, other }: EditItem): DesignFrameEdit {
  if (target.id === undefined) return rest;
  return { ...rest, ...(name === undefined ? {} : { name }), ...(move ? { move: { to: { file: other!.file, layer: other!.id }, at: move.at } } : {}) };
}

/** Nobody changes what this conversation has not seen. The refusal shows it. */
async function lookFirst(edits: readonly EditItem[], place: DesignAgentPlace, memory: DesignAgentMemory, signal?: AbortSignal): Promise<void> {
  const unseen = new Map<string, DesignAgentTarget>(), lines = new Map<string, DesignAgentTarget>();
  for (const item of edits) {
    const { target, other, to } = item, line = lineOf(item.edit);
    const knowsLine = !line.size || memory.knows(target, addressOf(target), line.keys());
    const asWhole = target.id === undefined && !Object.keys(insideOf(item)).length;
    const add = (map: typeof lines, target: DesignAgentTarget) => map.set(`${target.address}${addressOf(target)}`, target);
    if (onCanvas(target)) {
      if (!knowsLine) add(unseen, target);
      continue;
    }
    for (const place of other && to === undefined ? [target, other] : [target])
      if (!memory.frame(place, place.file) && !(asWhole && knowsLine)) add(asWhole ? lines : unseen, { ...place, id: undefined });
  }
  const looks = lines.size ? [await lookAtDesignFrames([...lines.values()][0]!, [...lines.values()].map(({ file }) => file))] : [];
  for (const address of unseen.keys()) {
    try {
      looks.push(await lookAtDesign({ target: address, depth: 3 }, place, signal));
    } catch (error) {
      // One that is not there is that item's own trouble.
      if (!(error instanceof DesignAgentToolError)) throw error;
    }
  }
  const look = looks.filter(Boolean).join("\n\n");
  if (look) throw new DesignAgentToolError("look_first", [...lines.keys(), ...unseen.keys()][0], undefined, { look });
}

/** How large a layer is drawn, so a frame made from it fits it. */
async function drawnSize(layer: DesignAgentTarget, signal?: AbortSignal): Promise<DesignAgentOrigin["size"]> {
  try {
    return await inDesignAgentFolder(layer, async ({ canvas }) => {
      const source = await readDesignAgentFrame(layer, layer.file);
      const id = designFrameLayers(source).find(({ key }) => key === layer.id)?.renderId;
      const drawn = id === undefined ? null : await drawDesignAgentFrame(layer, layer.file, source, canvas, {}, signal);
      const box = drawn && designMeasuredBoxes(drawn).get(id!);
      return box?.width && box.height ? { width: Math.ceil(box.width), height: Math.ceil(box.height) } : undefined;
    });
  } catch (error) {
    // The frame then has the usual size, and what is wrong with the layer comes out later.
    if (signal?.aborted) throw error;
    return undefined;
  }
}

async function write(folder: DesignAgentFolder, { creates, edits }: { creates: readonly CreateItem[]; edits: readonly EditItem[] }, skipped: Skipped[], conversation: DesignAgentConversation, memory: DesignAgentMemory) {
  const { checkout: { root }, address } = folder;
  await initializeDesignDocumentUnlocked(root);
  const canvas = await readCanvas(root);
  const came = captureDesignCatalogPoint(root, canvas);
  const before = new Map<string, string>();
  for (const { file } of [...creates, ...edits].flatMap(places))
    if (canvas.frames[file] && !before.has(file)) {
      const source = await readDesignAgentFrame(folder, file).catch(() => undefined);
      if (source !== undefined) before.set(file, source);
    }
  const components = new Map(designComponentRegistry(canvas).files);
  const draft = new DesignFrameDraft(before, components);
  const work: DesignAgentWork = { folder, canvas, draft, components, users: await usersOfRemoved(root, canvas, components, edits), items: new Map() };
  /** What the answer tells of others' work. Known only once there is an answer. */
  const told: (() => void)[] = [];
  /** What this conversation wrote on the canvas. */
  const wrote: (() => void)[] = [];
  /** The files of new frames, and whether they landed. */
  const made = new Map<string, boolean>();
  const assertThere = (file: string) => {
    if (made.has(file) || before.has(file)) {
      if (made.get(file) !== false) return;
    } else if (!edits.some(({ to }) => to === file)) throw new DesignAgentToolError("not_found", undefined, notOnCanvas(folder, file));
    throw new DesignAgentToolError("needs_skipped");
  };
  let turn = performance.now();
  const each = async <Entry extends Item>(items: readonly Entry[], land: (item: Entry) => void) => {
    for (const item of items) {
      if (performance.now() - turn > TURN_MS) {
        await nextTurn();
        turn = performance.now();
      }
      try {
        land(item);
      } catch (error) {
        skipped.push(refused(item.item, error));
      }
    }
  };
  await each(creates, ({ create, target: { file }, other, size }) => {
    const known = made.get(file);
    made.set(file, known ?? false);
    if (other) assertThere(other.file);
    createDesignAgentFrame(work, create, file, other && { file: other.file, layer: other.id, size });
    made.set(file, true);
  });
  await each(edits, item => {
    const { edit, target, to } = item;
    if (onCanvas(target)) return changeItem(edit, target);
    if (edit.box && target.id !== undefined) throw new DesignAgentToolError("invalid", undefined, "A layer has no box of its own. Use styles.");
    const file = draft.fileBefore(target.file);
    assertThere(file);
    const inside = insideOf(item);
    if (inside.move) {
      inside.move.to.file = draft.fileBefore(inside.move.to.file);
      assertThere(inside.move.to.file);
    }
    const source = before.get(file);
    // Nobody else can have changed a frame that this change makes.
    const sight = source === undefined || !Object.keys(inside).length ? undefined : memory.saw(folder, file, source);
    const within = sight?.conflicts(source!, target.id, inside).slice(0, SHOWN_CONFLICTS) ?? [];
    const line = designAgentFrameRow(came.canvas, file);
    const around = source === undefined || target.id !== undefined || edit.remove ? [] : memory.changed(folder, file, line, lineOf(edit));
    if (within.length || around.length) {
      told.push(() => {
        sight?.told(source!, within);
        memory.wrote(folder, file, line, around.map(({ property }) => property));
      });
      for (const html of [edit.html, edit.insert?.html]) if (html) draft.skip(file, html);
      throw changedSince([...around, ...within].map(conflict => shown(`${address}${file}`, conflict)));
    }
    if (target.id !== undefined) return draft.edit({ file, layer: target.id }, inside);
    changeDesignAgentFrame(work, file, edit, to);
    if (!edit.remove) wrote.push(() => memory.wrote(folder, draft.fileNow(file), designAgentFrameRow(canvas, draft.fileNow(file)), lineOf(edit).keys()));
  });

  function changeItem(edit: Edit, target: DesignAgentTarget): void {
    const { file, id } = target, at = addressOf(target);
    const known = designAgentItem(came.canvas, file, id!);
    const line = known && designAgentItemRow(known.item);
    const changed = line ? memory.changed(folder, at, line, lineOf(edit)) : [];
    if (changed.length) {
      told.push(() => memory.wrote(folder, at, line!, changed.map(({ property }) => property)));
      throw changedSince(changed.map(conflict => shown(`${address}${file}`, { ...conflict, layer: id })));
    }
    changeDesignAgentItem(work, file, id!, edit);
    const now = designAgentItem(canvas, file, id!);
    wrote.push(() => (now ? memory.wrote(folder, at, designAgentItemRow(now.item), lineOf(edit).keys()) : memory.forget(folder, at)));
  }

  if (skipped.length && [...creates, ...edits].every(({ item }) => skipped.some(entry => entry.item === item))) {
    for (const tell of told) tell();
    throw nothingLanded(skipped);
  }
  const touched = draft.touched();
  const changed = draft.changed();
  for (const { to, after } of changed)
    if (after !== null && Buffer.byteLength(after) > MAX_DESIGN_TEXT_BYTES) throw new DesignAgentToolError("invalid", `${address}${to}`, "This would make the frame larger than 2 MB.");
  if (changed.length || work.items.size) await save(work, came, changed, conversation);
  for (const tell of told) tell();
  for (const { file, before, after } of changed) if (before === null || after === null) memory.forget(folder, file);
  memory.moved(folder, changed.filter(({ file, to, before, after }) => file !== to && before !== null && after !== null));
  for (const { to, before, after } of changed) {
    if (after === null) continue;
    if (before !== null) memory.frame(folder, to)?.landed(before, after, touched.flatMap(({ kind, file, layer }) => (kind === "moved" && file === to && layer !== undefined ? [layer] : [])));
    else {
      memory.saw(folder, to, after);
      memory.listed(folder, to, designAgentFrameRow(canvas, to), true);
    }
  }
  for (const remember of wrote) remember();
  const label = ({ file, layer }: DesignPlace) => formatDesignAddress({ path: `${address}${file}`, id: layer });
  return {
    change: `change-${randomBytes(6).toString("hex")}`,
    turn: conversation.turn,
    touched: [...touched.map(({ was, kind, name, ...place }) => ({
      target: label(place), ...(was ? { was: label(was) } : {}), name: name ?? canvas.frame_info[place.file]?.title ?? place.file, kind })),
    ...[...work.items.values()].map(({ folder, id, name, kind }) => ({ target: label({ file: folder, layer: id }), name, kind }))],
    skipped: inOrder(skipped),
  };
}

/** Which frames place the components whose main frame is to go. */
async function usersOfRemoved(root: string, canvas: CanvasDocument, components: ReadonlyMap<string, string>, edits: readonly EditItem[]): Promise<Map<string, string[]>> {
  const going = new Set(edits.flatMap(({ edit, target }) => (edit.remove && target.id === undefined ? [target.file] : [])));
  for (const { target, to } of edits) if (to !== undefined && going.has(to)) going.add(target.file);
  const mains = new Map([...components].filter(([, main]) => going.has(main)));
  const placements = await designComponentPlacements(root, canvas, mains);
  return new Map([...mains].map(([name, main]) => [main, [...placements.get(name)!.keys()]]));
}

/** Writes everything or nothing, and gives the person one step to take it back. */
async function save({ folder: { checkout: { root }, directory }, canvas, items }: DesignAgentWork, came: DesignCatalogRestorePoint, changed: readonly DesignFrameResult[], conversation: DesignAgentConversation): Promise<void> {
  // The person's Undo is for the folder that is open. An agent may work in another one.
  const open = withoutDesignDirectoryNameLease(() => designDirectoryNameFor(root)) === directory;
  const api = open ? getWorkspaceDesignApi(root) : undefined;
  const steps = await captureCatalogDesignHistory(api ? changed.flatMap(({ file, before }) => (before === null ? [] : [file])) : [], file => api!.captureLocalHistory(designDocumentIdForFrame(file)));
  const files = byFile(changed);
  const sources = [...files].flatMap(([file, { old, next }]): DesignStorageChange[] => {
    const before = old?.before ?? null, after = next?.after ?? null;
    return before === after ? [] : [{ file: `${directory}/${file}`, before, after }];
  });
  await writeCanvas(root, canvas, [...sources], { rollbackOnFailure: true });
  const gone = changed.flatMap(({ file, to, before, after }) => (before !== null && (after === null || file !== to) ? [file] : []));
  for (const file of gone) forgetDesignComponentRender(root, file);
  forgetWorkspaceDesignApiFrames(root, gone);
  if (open) {
    const [item] = items.values();
    const shown = changed.find(({ before }) => before === null) ?? changed.find(({ after }) => after !== null) ?? changed[0];
    // Pages and notes are part of the whole canvas, so their step holds all of that.
    if (item || canvas.pages!.length > came.canvas.pages!.length) {
      const page = shown?.after != null ? designFramePage(canvas, shown.to) : canvas.pages!.find(({ folder }) => `${folder}/` === item?.folder);
      conversation.record(root, catalogDesignHistoryEntry({ before: came, after: captureDesignCatalogPoint(root, canvas), sources }, page?.id, steps.checkpoints, steps.complete, shown ? undefined : item?.id));
    } else {
      const entry: WorkspaceDesignHistoryEntry = { kind: "transfer", changes: [...files.values()].map(({ old, next }) => ({ before: old ? restorePoint(came.canvas, old, "file") : null, after: next ? restorePoint(canvas, next, "to") : null })), beforeHistory: steps.checkpoints, afterHistory: [], frame: shown!.to, bytes: 0 };
      entry.bytes = steps.complete ? transferDesignHistoryBytes(entry) : MAX_DESIGN_HISTORY_BYTES + 1;
      conversation.record(root, entry);
    }
  }
  conversation.changed?.(root);
}

/** Which frame each file had and has. One that moves can take the file of another. */
function byFile(changed: readonly DesignFrameResult[]): Map<string, { old?: DesignFrameResult; next?: DesignFrameResult }> {
  const files = new Map<string, { old?: DesignFrameResult; next?: DesignFrameResult }>();
  for (const result of changed) {
    if (result.before !== null) files.set(result.file, { ...files.get(result.file), old: result });
    if (result.after !== null) files.set(result.to, { ...files.get(result.to), next: result });
  }
  return files;
}

/** One that stays where it is keeps its place in the order by itself. */
function restorePoint(canvas: CanvasDocument, { file: from, to, before, after }: DesignFrameResult, side: "file" | "to"): DesignFrameRestorePoint {
  const file = side === "file" ? from : to, stays = from === to && before !== null && after !== null;
  return { ...designFrameRestorePoint(canvas, file, (side === "file" ? before : after)!), ...(stays ? {} : designFrameOrder(canvas, file)) };
}

const changedSince = (conflicts: ReturnType<typeof shown>[]) => new DesignAgentToolError("changed", undefined, undefined, { conflicts });
const notOnCanvas = ({ checkout: { root }, directory }: DesignAgentFolder, file: string) =>
  existsSync(path.join(root, directory, file)) ? "This file is not a frame on the canvas. Edit the file itself." : undefined;

function refused(item: string, error: unknown): Skipped {
  if (!(error instanceof DesignAgentToolError)) throw error;
  const { code, message, more: { conflicts } } = error;
  return { item, code, message, ...(conflicts ? { conflicts } : {}) };
}

/** Nothing was written, so the answer is a refusal. */
function nothingLanded(skipped: readonly Skipped[]): DesignAgentToolError {
  const [first, ...others] = inOrder(skipped);
  const { code, message, conflicts } = first ?? { code: "invalid" as DesignToolErrorCode, message: DESIGN_TOOL_ERRORS.invalid };
  return new DesignAgentToolError(code, undefined, message, others.length ? { skipped: inOrder(skipped) } : { conflicts });
}

const inOrder = (skipped: readonly Skipped[]) => {
  const place = ({ item }: Skipped) => Number(/\d+/.exec(item)![0]) + (item.startsWith("create") ? 0 : DESIGN_TOOL_LIMITS.creates);
  return [...skipped].sort((a, b) => place(a) - place(b));
};

const shown = (frame: string, { layer, property, current }: DesignConflict) => ({
  target: formatDesignAddress({ path: frame, id: layer }), property,
  current: current !== null && current.length > SHOWN_CHARS ? `${current.slice(0, SHOWN_CHARS - 1)}…` : current,
});
