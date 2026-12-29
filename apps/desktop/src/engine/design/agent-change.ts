import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { DesignFrameDraft, type DesignFrameEdit } from "@zeros/design-runtime/agent-change";
import { designFrameLayers } from "@zeros/design-runtime/agent-look";
import { designMeasuredBoxes } from "@zeros/design-runtime/agent-measure";
import { DESIGN_TOOL_ERRORS, DESIGN_TOOL_LIMITS, formatDesignAddress, type designChangeAnswerSchema, type DesignToolErrorCode, type DesignToolInput } from "@zeros/design-runtime/agent-tools";
import type { z } from "zod";
import { showDesignAgentChange } from "./agent-answer";
import { changeDesignAgentFrame, changeDesignAgentItem, createDesignAgentFrame, designAgentItem, type DesignAgentOrigin, type DesignAgentWork } from "./agent-canvas";
import { designAgentFrameRow, designAgentItemRow, drawDesignAgentFrame, inDesignAgentFolder, readableDesignAgentCanvas, readDesignAgentFrame } from "./agent-frame";
import { lookAtDesign, lookAtDesignFrames } from "./agent-look";
import { DesignAgentMemory, designLineValues, type DesignAgentDone } from "./agent-memory";
import { changedSince, designAgentAnswer, rememberDesignAgentChange, saveDesignAgentChange, SHOWN_CONFLICTS, type DesignAgentAnswer, type DesignAgentChange, type DesignAgentConversation } from "./agent-save";
import { designAgentFolders, DesignAgentToolError, designAgentTarget, readDesignAgentAddress, type DesignAgentFolder, type DesignAgentPlace, type DesignAgentTarget } from "./agent-target";
import { isDesignChangeLeft, takeBackDesignChange } from "./agent-undo";
import { assertDesignCheckoutReadable } from "./checkout-status";
import { designComponentRegistry } from "./component-registry";
import { withDesignDirectoryNameLease } from "./directory-registry";
import type { CanvasDocument } from "./document-model";
import { readCanvas, readSharedCanvasContext } from "./document-storage";
import { initializeDesignDocumentUnlocked } from "./document-transactions";
import { withDesignDocumentWrite } from "./document-write-lock";
import { designComponentPlacements } from "./frame-lifecycle";
import { readDirectoryDesignLayout } from "./metadata";
import { captureDesignCatalogPoint } from "./page-history";
import { MAX_DESIGN_TEXT_BYTES } from "./render-budget";
import { withDesignWriteAuthority } from "./write-authority";

type Change = DesignToolInput<"design_change">;
type Create = NonNullable<Change["create"]>[number];
type Edit = NonNullable<Change["edits"]>[number];
type Skipped = DesignAgentAnswer["skipped"][number];
type Landed = Pick<DesignAgentDone, "change" | "answer">;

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

/** Edits hold up everything else in this process, so they take turns with it. */
const TURN_MS = 20;

/** What `design_change` answers, and its pictures as base64. */
export async function changeDesign(input: Change, place: DesignAgentPlace, conversation: DesignAgentConversation, signal?: AbortSignal): Promise<{ answer: z.infer<typeof designChangeAnswerSchema>; pngs: string[] }> {
  const { change, answer, repeated } = await land(input, place, conversation, signal);
  const { answer: view, pngs } = await showDesignAgentChange(change, input.picture, signal);
  return { answer: { ...answer, ...(repeated ? { repeated } : {}), ...view }, pngs };
}

/** Changes frames, their layers and what else stands on the canvas. All of it
 * is one write and one step in the person's Undo. */
async function land(input: Change, place: DesignAgentPlace, conversation: DesignAgentConversation, signal?: AbortSignal): Promise<Landed & { repeated?: true }> {
  const memory = place.memory ?? new DesignAgentMemory();
  place = { ...place, memory };
  const folders = await designAgentFolders(place);
  if (!folders.length) throw new DesignAgentToolError("no_design_folder");
  // The same again, while the design is still as its change left it, is an agent that lost the answer.
  const sent = createHash("sha256").update(JSON.stringify([input.create, input.edits, input.undo])).digest("hex");
  const there = ({ folder }: DesignAgentChange) => folders.find(({ checkout: { root }, directory }) => root === folder.checkout.root && directory === folder.directory);
  const { last } = memory;
  const lastFolder = last?.input === sent && there(last.change);
  if (last && lastFolder && await alone(lastFolder, () => isDesignChangeLeft(last.change))) return { ...last, repeated: true };
  if (input.undo !== undefined) {
    const change = memory.change(input.undo), folder = change && there(change);
    if (!change || !folder) throw new DesignAgentToolError("not_found", undefined, "This conversation has no such change, or not any more. Change the design with edits instead.");
    return done(folder, () => takeBackDesignChange({ ...change, folder }, conversation, memory));
  }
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
    await alone(folder, () => initializeDesignDocumentUnlocked(root));
    throw new DesignAgentToolError("look_first", folder.address, "This Design folder had an older format. Its frames are in page folders now.",
      { look: await lookAtDesign({ target: folder.address, depth: 3 }, place, signal) });
  }
  const added = new Set(items.creates.map(({ target }) => target.file));
  await lookFirst(items.edits.filter(({ target }) => !added.has(target.file)), place, memory, signal);
  for (const create of items.creates)
    if (create.other?.id !== undefined && !(create.create.box?.width && create.create.box.height)) create.size = await drawnSize(create.other, signal);
  return done(folder, () => write(folder, items, skipped, conversation, memory));

  async function done(folder: DesignAgentFolder, run: () => Promise<Landed>): Promise<Landed> {
    try {
      const landed = await alone(folder, run);
      memory.did({ ...landed, input: sent });
      return landed;
    } finally {
      memory.trim();
    }
  }

  /** Nothing else writes to this checkout meanwhile. */
  function alone<Result>({ checkout: { root }, directory, address }: DesignAgentFolder, run: () => Promise<Result>): Promise<Result> {
    const assertCurrent = () => { signal?.throwIfAborted(); conversation.assertCurrent(); };
    assertCurrent();
    return withDesignDirectoryNameLease(root, directory, () => withDesignWriteAuthority(assertCurrent, async () =>
      withDesignDocumentWrite(root, async () => {
        await assertDesignCheckoutReadable(root).catch(() => { throw new DesignAgentToolError("git_conflict", address); });
        await readableDesignAgentCanvas(address, readSharedCanvasContext(root));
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
      throw changedSince(folder, [...around, ...within].map(conflict => ({ ...conflict, file })));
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
      throw changedSince(folder, changed.map(conflict => ({ ...conflict, file, layer: id })));
    }
    changeDesignAgentItem(work, file, id!, edit);
    const now = designAgentItem(canvas, file, id!);
    wrote.push(() => (now ? memory.wrote(folder, at, designAgentItemRow(now.item), lineOf(edit).keys()) : memory.forget(folder, at)));
  }

  if (skipped.length && [...creates, ...edits].every(({ item }) => skipped.some(entry => entry.item === item))) {
    for (const tell of told) tell();
    throw nothingLanded(skipped);
  }
  const touched = [...draft.touched().map(touch => ({ ...touch, name: touch.name ?? canvas.frame_info[touch.file]?.title ?? touch.file })),
    ...[...work.items.values()].map(({ folder, id, name, kind }) => ({ file: folder, layer: id, name, kind }))];
  const frames = draft.changed();
  for (const { to, after } of frames)
    if (after !== null && Buffer.byteLength(after) > MAX_DESIGN_TEXT_BYTES) throw new DesignAgentToolError("invalid", `${address}${to}`, "This would make the frame larger than 2 MB.");
  const done = { folder, came, canvas, frames, touched };
  const change = await saveDesignAgentChange(done, conversation);
  for (const tell of told) tell();
  rememberDesignAgentChange(done, memory);
  for (const remember of wrote) remember();
  return { change, answer: designAgentAnswer(change, conversation, inOrder(skipped)) };
}

/** Which frames place the components whose main frame is to go. */
async function usersOfRemoved(root: string, canvas: CanvasDocument, components: ReadonlyMap<string, string>, edits: readonly EditItem[]): Promise<Map<string, string[]>> {
  const going = new Set(edits.flatMap(({ edit, target }) => (edit.remove && target.id === undefined ? [target.file] : [])));
  for (const { target, to } of edits) if (to !== undefined && going.has(to)) going.add(target.file);
  const mains = new Map([...components].filter(([, main]) => going.has(main)));
  const placements = await designComponentPlacements(root, canvas, mains);
  return new Map([...mains].map(([name, main]) => [main, [...placements.get(name)!.keys()]]));
}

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
