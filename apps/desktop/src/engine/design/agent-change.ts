import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { DesignFrameDraft, type DesignFrameEdit, type DesignPlace } from "@zeros/design-runtime/agent-change";
import type { DesignConflict } from "@zeros/design-runtime/agent-seen";
import { designFrameLayers } from "@zeros/design-runtime/agent-look";
import { designMeasuredBoxes } from "@zeros/design-runtime/agent-measure";
import { DESIGN_TOOL_ERRORS, DESIGN_TOOL_LIMITS, formatDesignAddress, type designChangeAnswerSchema, type DesignToolErrorCode, type DesignToolInput } from "@zeros/design-runtime/agent-tools";
import type { z } from "zod";
import { createDesignAgentFrame, type DesignAgentOrigin } from "./agent-canvas";
import { drawDesignAgentFrame, inDesignAgentFolder, readDesignAgentFrame } from "./agent-frame";
import { lookAtDesign } from "./agent-look";
import { DesignAgentMemory } from "./agent-memory";
import { designAgentFolders, DesignAgentToolError, designAgentTarget, readDesignAgentAddress, type DesignAgentFolder, type DesignAgentPlace, type DesignAgentTarget } from "./agent-target";
import { assertDesignCheckoutReadable } from "./checkout-status";
import { designComponentRegistry } from "./component-registry";
import { designDocumentIdForFrame, getWorkspaceDesignApi } from "./design-api";
import { designDirectoryNameFor, withDesignDirectoryNameLease, withoutDesignDirectoryNameLease } from "./directory-registry";
import type { CanvasDocument, DesignFrameChange } from "./document-model";
import { readCanvas, writeCanvas } from "./document-storage";
import { initializeDesignDocumentUnlocked } from "./document-transactions";
import { withDesignDocumentWrite } from "./document-write-lock";
import { designFrameRestorePoint } from "./frame-lifecycle";
import { readDirectoryDesignLayout } from "./metadata";
import { captureDesignCatalogPoint } from "./page-history";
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
interface EditItem extends Item { edit: Edit }

/** How much of what someone else wrote one skipped item shows. */
const SHOWN_CONFLICTS = 10, SHOWN_CHARS = 500;
/** Edits hold up everything else in this process, so they take turns with it. */
const TURN_MS = 20;

/** What `design_change` does with new frames and with layers of others. All of
 * it is one write and one step in the person's Undo. */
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
  const edits: EditItem[] = read("edits", input.edits, edit => ({ edit, target: target(edit.target), other: edit.move && target(edit.move.to) }));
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
  await lookFirst(items.edits.flatMap(places).filter(({ file }) => !added.has(file)), place, memory, signal);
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
    if (!found.file || found.file.endsWith("/")) throw new DesignAgentToolError("invalid", formatDesignAddress(read), "Name a frame or one of its layers.");
    return found;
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

/** Nobody changes what this conversation has not seen. */
async function lookFirst(targets: readonly DesignAgentTarget[], place: DesignAgentPlace, memory: DesignAgentMemory, signal?: AbortSignal): Promise<void> {
  const unseen = new Map<string, DesignAgentTarget>();
  for (const target of targets)
    if (!memory.frame(target, target.file)) unseen.set(`${target.address}${target.file}`, target);
  const looks: string[] = [];
  for (const [address, target] of unseen) {
    // One that is not there is that item's own trouble.
    if (!await readDesignAgentFrame(target, target.file).then(() => true, () => false)) continue;
    looks.push(await lookAtDesign({ target: address, depth: 3 }, place, signal));
  }
  if (looks.length) throw new DesignAgentToolError("look_first", [...unseen.keys()][0], undefined, { look: looks.join("\n\n") });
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
  const before = new Map<string, string>();
  for (const { file } of [...creates, ...edits].flatMap(places))
    if (canvas.frames[file] && !before.has(file)) {
      const source = await readDesignAgentFrame(folder, file).catch(() => undefined);
      if (source !== undefined) before.set(file, source);
    }
  const components = new Map(designComponentRegistry(canvas).files);
  const draft = new DesignFrameDraft(before, components);
  /** What the answer tells of others' work. Known only once there is an answer. */
  const told: (() => void)[] = [];
  /** The files of new frames, and whether they landed. */
  const made = new Map<string, boolean>();
  const assertThere = (file: string) => {
    if (made.get(file) === false) throw new DesignAgentToolError("needs_skipped");
    if (!made.has(file) && !before.has(file)) throw new DesignAgentToolError("not_found", undefined, notOnCanvas(folder, file));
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
    createDesignAgentFrame({ folder, canvas, draft, components }, create, file, other && { file: other.file, layer: other.id, size });
    made.set(file, true);
  });
  await each(edits, ({ edit, target, other }) => {
    const { box, target: _target, move, ...rest } = edit;
    const change: DesignFrameEdit = { ...rest, ...(move ? { move: { to: { file: other!.file, layer: other!.id }, at: move.at } } : {}) };
    if (box) throw new DesignAgentToolError("invalid", undefined, target.id === undefined ? "A frame's place cannot be changed yet." : "A layer has no box of its own. Use styles.");
    for (const { file } of places({ item: "", target, other })) assertThere(file);
    const source = before.get(target.file);
    // Nobody else can have changed a frame that this change makes.
    const sight = source === undefined ? undefined : memory.saw(folder, target.file, source);
    const conflicts = sight?.conflicts(source!, target.id, change).slice(0, SHOWN_CONFLICTS);
    if (conflicts?.length) {
      told.push(() => sight!.told(source!, conflicts));
      for (const html of [edit.html, edit.insert?.html]) if (html) draft.skip(target.file, html);
      throw new DesignAgentToolError("changed", undefined, undefined, { conflicts: conflicts.map(conflict => shown(`${address}${target.file}`, conflict)) });
    }
    draft.edit({ file: target.file, layer: target.id }, change);
  });
  if (skipped.length && [...creates, ...edits].every(({ item }) => skipped.some(entry => entry.item === item))) {
    for (const tell of told) tell();
    throw nothingLanded(skipped);
  }
  const touched = draft.touched();
  const changed = draft.changed();
  for (const { file, after } of changed)
    if (Buffer.byteLength(after) > MAX_DESIGN_TEXT_BYTES) throw new DesignAgentToolError("invalid", `${address}${file}`, "This would make the frame larger than 2 MB.");
  if (changed.length) await save(folder, canvas, changed, conversation);
  for (const tell of told) tell();
  for (const { file, before, after } of changed) {
    if (before === null) memory.forget(folder, file);
    const sight = memory.saw(folder, file, before ?? after);
    if (before !== null) sight.landed(before, after, touched.flatMap(touch => (touch.kind === "moved" && touch.file === file ? [touch.layer!] : [])));
  }
  const label = ({ file, layer }: DesignPlace) => formatDesignAddress({ path: `${address}${file}`, id: layer });
  return {
    change: `change-${randomBytes(6).toString("hex")}`,
    turn: conversation.turn,
    touched: touched.map(({ was, kind, name, ...place }) => ({
      target: label(place), ...(was ? { was: label(was) } : {}), name: name ?? canvas.frame_info[place.file]?.title ?? place.file, kind })),
    skipped: inOrder(skipped),
  };
}

/** Writes every frame or none, and gives the person one step to take it back. */
async function save({ checkout: { root }, directory }: DesignAgentFolder, canvas: CanvasDocument, changed: ReturnType<DesignFrameDraft["changed"]>, conversation: DesignAgentConversation): Promise<void> {
  // The person's Undo is for the folder that is open. An agent may work in another one.
  const open = withoutDesignDirectoryNameLease(() => designDirectoryNameFor(root)) === directory;
  const known = await readCanvas(root);
  const added = canvas.pages!.length > known.pages!.length;
  const from = open && added ? captureDesignCatalogPoint(root, known) : undefined;
  const changes: DesignFrameChange[] = open && !added ? changed.map(({ file, before, after }) =>
    ({ before: before === null ? null : designFrameRestorePoint(canvas, file, before), after: designFrameRestorePoint(canvas, file, after) })) : [];
  const api = open ? getWorkspaceDesignApi(root) : undefined;
  const steps = await captureCatalogDesignHistory(api ? changed.flatMap(({ file, before }) => (before === null ? [] : [file])) : [], file => api!.captureLocalHistory(designDocumentIdForFrame(file)));
  const sources = changed.map(({ file, before, after }) => ({ file: `${directory}/${file}`, before, after }));
  await writeCanvas(root, canvas, [...sources], { rollbackOnFailure: true });
  const frame = (changed.find(({ before }) => before === null) ?? changed[0]!).file;
  // A page is part of the whole canvas, so its step holds all of that.
  if (from) conversation.record(root, catalogDesignHistoryEntry({ before: from, after: captureDesignCatalogPoint(root, canvas), sources }, designFramePage(canvas, frame).id, steps.checkpoints, steps.complete));
  else if (open) {
    const entry: WorkspaceDesignHistoryEntry = { kind: "transfer", changes, beforeHistory: steps.checkpoints, afterHistory: [], frame, bytes: 0 };
    entry.bytes = steps.complete ? transferDesignHistoryBytes(entry) : MAX_DESIGN_HISTORY_BYTES + 1;
    conversation.record(root, entry);
  }
  conversation.changed?.(root);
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

const shown = (frame: string, { layer, property, current }: DesignConflict) => ({
  target: formatDesignAddress({ path: frame, id: layer }), property,
  current: current !== null && current.length > SHOWN_CHARS ? `${current.slice(0, SHOWN_CHARS - 1)}…` : current,
});
