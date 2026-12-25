import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { DesignFrameDraft, type DesignFrameEdit, type DesignPlace } from "@zeros/design-runtime/agent-change";
import type { DesignConflict } from "@zeros/design-runtime/agent-seen";
import { DESIGN_TOOL_ERRORS, formatDesignAddress, type designChangeAnswerSchema, type DesignToolErrorCode, type DesignToolInput } from "@zeros/design-runtime/agent-tools";
import type { z } from "zod";
import { readDesignAgentFrame } from "./agent-frame";
import { lookAtDesign } from "./agent-look";
import { DesignAgentMemory } from "./agent-memory";
import { designAgentFolders, DesignAgentToolError, designAgentTarget, readDesignAgentAddress, type DesignAgentFolder, type DesignAgentPlace, type DesignAgentTarget } from "./agent-target";
import { assertDesignCheckoutReadable } from "./checkout-status";
import { designComponentRegistry } from "./component-registry";
import { designDocumentIdForFrame, getWorkspaceDesignApi } from "./design-api";
import { designDirectoryNameFor, withDesignDirectoryNameLease, withoutDesignDirectoryNameLease } from "./directory-registry";
import type { DesignFrameChange } from "./document-model";
import { readCanvas, writeCanvas } from "./document-storage";
import { initializeDesignDocumentUnlocked } from "./document-transactions";
import { withDesignDocumentWrite } from "./document-write-lock";
import { designFrameRestorePoint } from "./frame-lifecycle";
import { readDirectoryDesignLayout } from "./metadata";
import { MAX_DESIGN_TEXT_BYTES } from "./render-budget";
import { captureCatalogDesignHistory, MAX_DESIGN_HISTORY_BYTES, transferDesignHistoryBytes, type WorkspaceDesignHistoryEntry } from "./workspace-history";
import { withDesignWriteAuthority } from "./write-authority";

type Change = DesignToolInput<"design_change">;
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
  edit: Edit;
  target: DesignAgentTarget;
  to?: DesignAgentTarget;
}

/** How much of what someone else wrote one skipped item shows. */
const SHOWN_CONFLICTS = 10, SHOWN_CHARS = 500;
/** Edits hold up everything else in this process, so they take turns with it. */
const TURN_MS = 20;

/** What `design_change` does with frames that are there already. All of it is
 * one write and one step in the person's Undo. */
export async function changeDesign(input: Change, place: DesignAgentPlace, conversation: DesignAgentConversation, signal?: AbortSignal): Promise<Pick<Answer, "change" | "turn" | "touched" | "skipped">> {
  const memory = place.memory ?? new DesignAgentMemory();
  place = { ...place, memory };
  const folders = await designAgentFolders(place);
  if (!folders.length) throw new DesignAgentToolError("no_design_folder");
  const skipped: Skipped[] = [];
  const items = (input.edits ?? []).flatMap((edit, index) => {
    const item = `edits[${index}]`;
    try {
      return [{ item, edit, target: target(edit.target), ...(edit.move ? { to: target(edit.move.to) } : {}) }];
    } catch (error) {
      skipped.push(refused(item, error));
      return [];
    }
  });
  const folder = items[0]?.target;
  if (!folder) throw nothingLanded(skipped);
  const inFolder = items.filter(({ item, target, to }) => {
    const same = [target, to ?? target].every(({ address }) => address === folder.address);
    if (!same) skipped.push({ item, code: "invalid", message: "One change stays in one Design folder. Send this on its own." });
    return same;
  });
  const { root } = folder.checkout;
  if (readDirectoryDesignLayout(root, folder.directory)?.canvasVersion !== 2) {
    await alone(() => initializeDesignDocumentUnlocked(root));
    throw new DesignAgentToolError("look_first", folder.address, "This Design folder had an older format. Its frames are in page folders now.",
      { look: await lookAtDesign({ target: folder.address, depth: 3 }, place, signal) });
  }
  await lookFirst(inFolder, place, memory, signal);
  try {
    return await alone(() => write(folder, inFolder, skipped, conversation, memory));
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
}

/** Nobody changes what this conversation has not seen. */
async function lookFirst(items: readonly Item[], place: DesignAgentPlace, memory: DesignAgentMemory, signal?: AbortSignal): Promise<void> {
  const unseen = new Map<string, DesignAgentTarget>();
  for (const target of items.flatMap(({ target, to }) => (to ? [target, to] : [target])))
    if (!memory.frame(target, target.file)) unseen.set(`${target.address}${target.file}`, target);
  const looks: string[] = [];
  for (const [address, target] of unseen) {
    // One that is not there is that item's own trouble.
    if (!await readDesignAgentFrame(target, target.file).then(() => true, () => false)) continue;
    looks.push(await lookAtDesign({ target: address, depth: 3 }, place, signal));
  }
  if (looks.length) throw new DesignAgentToolError("look_first", [...unseen.keys()][0], undefined, { look: looks.join("\n\n") });
}

async function write(folder: DesignAgentFolder, items: readonly Item[], skipped: Skipped[], conversation: DesignAgentConversation, memory: DesignAgentMemory) {
  const { checkout: { root }, address } = folder;
  await initializeDesignDocumentUnlocked(root);
  const canvas = await readCanvas(root);
  const before = new Map<string, string>();
  for (const { file } of items.flatMap(({ target, to }) => (to ? [target, to] : [target])))
    if (canvas.frames[file] && !before.has(file)) {
      const source = await readDesignAgentFrame(folder, file).catch(() => undefined);
      if (source !== undefined) before.set(file, source);
    }
  const draft = new DesignFrameDraft(before, designComponentRegistry(canvas).files);
  /** What the answer tells of others' work. Known only once there is an answer. */
  const told: (() => void)[] = [];
  let turn = performance.now();
  for (const { item, edit, target, to } of items) {
    if (performance.now() - turn > TURN_MS) {
      await nextTurn();
      turn = performance.now();
    }
    const at: DesignPlace = { file: target.file, layer: target.id };
    const { box, target: _target, move, ...rest } = edit;
    const change: DesignFrameEdit = { ...rest, ...(move ? { move: { to: { file: to!.file, layer: to!.id }, at: move.at } } : {}) };
    try {
      if (box) throw new DesignAgentToolError("invalid", undefined, target.id === undefined ? "A frame's place cannot be changed yet." : "A layer has no box of its own. Use styles.");
      const source = before.get(target.file);
      if (source === undefined || (to && !before.has(to.file))) throw new DesignAgentToolError("not_found", undefined, notOnCanvas(folder, source === undefined ? target.file : to!.file));
      const sight = memory.saw(folder, target.file, source);
      const conflicts = sight.conflicts(source, target.id, change).slice(0, SHOWN_CONFLICTS);
      if (conflicts.length) {
        told.push(() => sight.told(source, conflicts));
        for (const html of [edit.html, edit.insert?.html]) if (html) draft.skip(target.file, html);
        throw new DesignAgentToolError("changed", undefined, undefined, { conflicts: conflicts.map(conflict => shown(`${address}${target.file}`, conflict)) });
      }
      draft.edit(at, change);
    } catch (error) {
      skipped.push(refused(item, error));
    }
  }
  if (skipped.length && items.every(({ item }) => skipped.some(entry => entry.item === item))) {
    for (const tell of told) tell();
    throw nothingLanded(skipped);
  }
  const touched = draft.touched();
  const files = [...before.keys()].filter(file => draft.source(file) !== before.get(file));
  for (const file of files)
    if (Buffer.byteLength(draft.source(file)) > MAX_DESIGN_TEXT_BYTES) throw new DesignAgentToolError("invalid", `${address}${file}`, "This would make the frame larger than 2 MB.");
  if (files.length) await save(folder, canvas, files, before, draft, conversation);
  for (const tell of told) tell();
  for (const file of files)
    memory.saw(folder, file, before.get(file)!).landed(before.get(file)!, draft.source(file),
      touched.flatMap(touch => (touch.kind === "moved" && touch.file === file ? [touch.layer!] : [])));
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
async function save({ checkout: { root }, directory }: DesignAgentFolder, canvas: Awaited<ReturnType<typeof readCanvas>>, files: readonly string[], before: ReadonlyMap<string, string>,
  draft: DesignFrameDraft, conversation: DesignAgentConversation): Promise<void> {
  // The person's Undo is for the folder that is open. An agent may work in another one.
  const open = withoutDesignDirectoryNameLease(() => designDirectoryNameFor(root)) === directory;
  const changes: DesignFrameChange[] = open ? files.map(file => ({ before: designFrameRestorePoint(canvas, file, before.get(file)!), after: designFrameRestorePoint(canvas, file, draft.source(file)) })) : [];
  const api = open ? getWorkspaceDesignApi(root) : undefined;
  const steps = await captureCatalogDesignHistory(api ? files : [], file => api!.captureLocalHistory(designDocumentIdForFrame(file)));
  await writeCanvas(root, canvas, files.map(file => ({ file: `${directory}/${file}`, before: before.get(file)!, after: draft.source(file) })), { rollbackOnFailure: true });
  if (open) {
    const entry: WorkspaceDesignHistoryEntry = { kind: "transfer", changes, beforeHistory: steps.checkpoints, afterHistory: [], frame: files[0]!, bytes: 0 };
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
  const place = ({ item }: Skipped) => Number(/\d+/.exec(item)![0]);
  return [...skipped].sort((a, b) => place(a) - place(b));
};

const shown = (frame: string, { layer, property, current }: DesignConflict) => ({
  target: formatDesignAddress({ path: frame, id: layer }), property,
  current: current !== null && current.length > SHOWN_CHARS ? `${current.slice(0, SHOWN_CHARS - 1)}…` : current,
});
