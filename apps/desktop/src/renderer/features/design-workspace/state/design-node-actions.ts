import type { DesignOperation } from "@zeros/design-core";
import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";
import { designFrameRuntime } from "../../../platform/bridge/design-frame-runtime";
import type { DesignCanvasFrameWire } from "../../../platform/git";
import { designLayerTopLevelSelectionIds } from "../design-layer-tree";
import { designLayoutConstraint } from "../design-layout-values";
import type { DesignGroupedEdit } from "./design-edit-groups";
import { designFrameViews, designPresentedFrame, isPreparedDesignFrame, type DesignFrameView } from "./design-frame-view";
import { DesignComponentPartWriteError, isDesignComponentPartNodeId } from "./design-component-parts";
import { useDesignRuntimeStore } from "./design-runtime-store";
import { designLayersAfter, designPressIsLooking, selectDesignFrame, selectDesignNodes, type DesignCommandLayers } from "./design-selection";
import { applyDesignEditCached, designHistoryRunning, designSelectsWhatItMade, designWorkspaceSnapshotCache, holdDesignHistory, runDesignMeasuredCommand, settledDesignFrame, waitAsDesignCommand } from "./design-workspace-cache";
import { captureDesignPageOwner, designSelectionUnchangedSince, designWorkspaceView, isCurrentDesignPageOwner, useDesignWorkspaceUiStore } from "./design-workspace-ui";

interface NodeCommandLane {
  pending: number;
  latest: number;
  deleting?: Set<string>;
  copy?: { intent: number; frame: string; selectionEvent: number | undefined; nodeIds: string[]; owner: ReturnType<typeof captureDesignPageOwner> };
}
const commands = new Map<string, NodeCommandLane>();
let sequence = 0;

/** The last duplicate per workspace: its copies and where their originals
 * stood, so duplicating a moved copy again repeats that move (Figma). */
const duplicates = new Map<string, {
  frame: string;
  owner: ReturnType<typeof captureDesignPageOwner>;
  copies: readonly string[];
  sourcesAt: readonly ({ x: number; y: number } | null)[];
}>();

/** A free layer's next copy steps by the offset its copy moved from the
 * original, keeping the edges it is pinned to; an unmoved or in-flow copy
 * duplicates in place. */
export function designRepeatedDuplicatePlacement(
  sourceAt: { x: number; y: number } | null,
  copy: DesignRuntimeNodeDetails | undefined,
): Record<string, string> | null {
  if (!sourceAt || !copy?.layout || copy.styles.position !== "absolute") return null;
  const dx = Math.round(copy.layout.x - sourceAt.x), dy = Math.round(copy.layout.y - sourceAt.y);
  if (!dx && !dy) return null;
  // Positioned insets compute to used pixels even where authored `auto`.
  const pixels = (value: string | undefined) => /px$/.test(value ?? "") ? Number.parseFloat(value!) : Number.NaN;
  const styles: Record<string, string> = {};
  for (const [axis, delta, start, end] of [["x", dx, "left", "right"], ["y", dy, "top", "bottom"]] as const) {
    const constraint = designLayoutConstraint(copy, axis);
    const from = pixels(copy.styles[start]), to = pixels(copy.styles[end]);
    // A stretched copy moves both its edges; an end-pinned one only its far
    // edge, so its size and its pin both hold.
    if (constraint === "stretch" || constraint === "end") {
      if (!Number.isFinite(to) || (constraint === "stretch" && !Number.isFinite(from))) return null;
      if (constraint === "stretch") styles[start] = `${Math.round(from + delta)}px`;
      styles[end] = `${Math.round(to - delta)}px`;
    } else {
      if (!Number.isFinite(from)) return null;
      Object.assign(styles, { [start]: `${Math.round(from + delta)}px`, [end]: "auto" });
    }
  }
  return styles;
}

/** A deletion a person is asked to confirm: what it would delete and
 * everything that must still stand for Delete to mean that. */
export interface DesignPendingDeletion {
  owner: ReturnType<typeof captureDesignPageOwner>;
  frame: string;
  selectionEvent: number | undefined;
  /** All that is selected, each with the source of its frame. */
  selected: string;
}

function selectedSources(workspaceId: string): string {
  const frames = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames ?? [];
  return JSON.stringify(designWorkspaceView(workspaceId).selectedTargets
    .map(({ frame, nodeId }) => [frame, nodeId ?? null, frames.find(({ file }) => file === frame)?.sourceVersion ?? null]));
}

/** The current selection's deletion, captured when a person is asked. */
export function captureDesignPendingDeletion(workspaceId: string): DesignPendingDeletion | null {
  const selection = designWorkspaceView(workspaceId);
  const frame = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames.find(candidate => candidate.file === selection.selectedFrame);
  if (!frame || typeof frame.sourceVersion !== "string" || !selection.selectedTargets.some(({ nodeId }) => nodeId)) return null;
  return { owner: captureDesignPageOwner(workspaceId), frame: frame.file, selectionEvent: selection.selectionEvent, selected: selectedSources(workspaceId) };
}

/** A pending deletion a canvas showing `workspaceId` may confirm: asked in
 * that workspace, and still current there. */
export function designPendingDeletionFor(pending: DesignPendingDeletion, workspaceId: string | null | undefined): boolean {
  return !!workspaceId && pending.owner.workspaceId === workspaceId && designPendingDeletionCurrent(pending);
}

/** Whether the owner, frame, generations and selection a pending deletion
 * was asked about all still stand. */
export function designPendingDeletionCurrent(pending: DesignPendingDeletion): boolean {
  const { workspaceId } = pending.owner;
  const selection = designWorkspaceView(workspaceId);
  return isCurrentDesignPageOwner(pending.owner) && selection.selectedFrame === pending.frame &&
    selection.selectionEvent === pending.selectionEvent && selectedSources(workspaceId) === pending.selected;
}

interface DesignNodeActionInput {
  workspaceId: string;
  folder: string;
  action: "duplicate" | "delete";
  copy?: boolean;
  signal?: AbortSignal;
  /** Cut had to write the clipboard before it could submit this deletion. */
  cut?: DesignCommandLayers["view"];
  /** A confirmed deletion: it deletes exactly these layers, or nothing once
   * anything it was asked about changed. */
  expect?: DesignPendingDeletion;
  /** Layers of a frame, whatever is selected. The selection stays as it is. */
  layers?: { frame: string; nodeIds: readonly string[] };
}
interface DesignNodeActionDone { copies: readonly string[]; edit: DesignGroupedEdit }

/** Commands about layers until what they made is selected. Group and Auto
 * layout measure first, so every later command waits for them. Copies have
 * their names at once, so only those two wait for copies. */
const measuring = new Map<string, Promise<void>>(), copying = new Map<string, Promise<void>>();
function runs(which: Map<string, Promise<void>>, workspaceId: string, done: Promise<unknown>): void {
  const running = Promise.allSettled([done, which.get(workspaceId)]).then(() => {
    if (which.get(workspaceId) === running) which.delete(workspaceId);
  });
  which.set(workspaceId, running);
}
const made = new Map<string, readonly string[]>();
const madeKey = (workspaceId: string, frame: string, sourceVersion: string) => JSON.stringify([workspaceId, frame, sourceVersion]);
function noteMade(workspaceId: string, frame: string, nodeIds: readonly string[]): void {
  const sourceVersion = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames.find(({ file }) => file === frame)?.sourceVersion;
  if (made.size >= 64) made.delete(made.keys().next().value!);
  if (sourceVersion) made.set(madeKey(workspaceId, frame, sourceVersion), nodeIds);
}
/** The layers of a command that comes after everything that still runs, or
 * nothing to wait for. The next undo comes after it. */
function layersAfterEarlier(workspaceId: string, copies: boolean): Promise<DesignCommandLayers | null> | undefined {
  const earlier = [designHistoryRunning(workspaceId), measuring.get(workspaceId), copies ? copying.get(workspaceId) : undefined].filter((step) => step !== undefined);
  return earlier.length ? designLayersAfter(workspaceId, waitAsDesignCommand(workspaceId, Promise.all(earlier).then(() => {})),
    (frame, sourceVersion) => made.get(madeKey(workspaceId, frame, sourceVersion))) : undefined;
}

export async function applyDesignNodeAction(input: DesignNodeActionInput): Promise<DesignNodeActionDone | null> {
  const { workspaceId } = input, waiting = input.layers || input.cut ? undefined : layersAfterEarlier(workspaceId, false);
  const done = waiting ? waiting.then((layers) => !layers ? null
    : runDesignNodeAction(layers.left && layers.view.selectedFrame ? { ...input, layers: { frame: layers.view.selectedFrame, nodeIds: layers.view.selectedNodeIds } } : input))
    : runDesignNodeAction(input);
  if (waiting) {
    holdDesignHistory(workspaceId, done);
    // Only once it runs, its layers leave the selection or others take their place.
    runs(measuring, workspaceId, done);
  }
  if (input.action === "duplicate" && !input.layers) runs(copying, workspaceId, done);
  return done;
}

/** A command that measures the selected layers before it is saved, as Group
 * and Auto layout do. Its key decides what it is about: a selection made
 * while it is measured and saved doesn't stop it. `follows` says whether what
 * it makes may still be selected, `selects` whether it was. */
export function runDesignLayersCommand(workspaceId: string, isCurrent: () => boolean,
  measure: (frame: DesignCanvasFrameWire, layers: DesignCommandLayers["view"]) => Promise<readonly string[] | undefined>): { done: Promise<void>; follows: () => boolean; selects: Promise<boolean> } {
  let since: DesignCommandLayers["view"] | null = designWorkspaceView(workspaceId), made: readonly string[] | undefined;
  const run = async (layers: DesignCommandLayers["view"]) => {
    const frame = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames.find(({ file }) => file === layers.selectedFrame);
    if (frame && layers.selectedNodeIds.length) await runDesignMeasuredCommand(workspaceId, frame, isCurrent, async (measured) => {
      made = await measure(measured, layers);
      if (made?.length) noteMade(workspaceId, measured.file, made);
    });
  };
  const waiting = layersAfterEarlier(workspaceId, true);
  const done = waiting ? waiting.then((layers) => {
    if (!layers) return;
    since = layers.left ? null : layers.view;
    return run(layers.view);
  }) : run(since);
  if (waiting) holdDesignHistory(workspaceId, done);
  runs(measuring, workspaceId, done);
  return { done, selects: done.then(() => !!made?.length && designWorkspaceView(workspaceId).selectedNodeIds.join() === made.join()), follows: () => isCurrent() && since !== null && !designPressIsLooking(workspaceId) && designSelectionUnchangedSince(workspaceId, since) };
}

/** A notice of our own save can leave the last confirmed frame on screen.
 * Check all the affected files before changing any. The usual, already
 * prepared case keeps its synchronous place in the edit queue. */
export function waitForDesignNodeFrames(workspaceId: string, frames: readonly DesignFrameView[], signal?: AbortSignal): Promise<boolean> | undefined {
  if (frames.every(isPreparedDesignFrame)) return;
  const owner = captureDesignPageOwner(workspaceId);
  const ready = Promise.all(frames.map(frame => settledDesignFrame(workspaceId, frame))).then(current => {
    if (signal?.aborted || !isCurrentDesignPageOwner(owner)) return false;
    if (current.some((frame, i) => !frame || frame.sourceVersion !== designPresentedFrame(frames[i])?.sourceVersion))
      throw new Error("The frame changed. Try again.");
    return true;
  });
  holdDesignHistory(workspaceId, ready);
  return ready;
}

/** Keyboard actions resolve semantic identity at the input boundary. React's
 * last painted frame may still be the source of a just-completed transfer. */
async function runDesignNodeAction(input: DesignNodeActionInput): Promise<DesignNodeActionDone | null> {
  const { workspaceId, folder, action } = input;
  if (input.expect && !designPendingDeletionFor(input.expect, workspaceId)) return null;
  const view = input.cut ?? designWorkspaceView(workspaceId), { layers } = input;
  const selection = layers ? { ...view, selectedFrame: layers.frame, selectedNodeIds: layers.nodeIds } : view;
  // Before any preview: an instance's part is read only.
  if (selection.selectedNodeIds.some(isDesignComponentPartNodeId)) throw new DesignComponentPartWriteError();
  const shown = designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data)
    .find(candidate => candidate.file === selection.selectedFrame);
  const frame = designPresentedFrame(shown);
  if (!shown || !frame || !selection.selectedNodeIds.length || input.signal?.aborted) return null;
  const copyingAtPress = commands.get(workspaceId)?.copy;
  const owner = captureDesignPageOwner(workspaceId);
  // Keep the targets from the press. A later selection is never a substitute.
  const checking = waitForDesignNodeFrames(workspaceId, [shown], input.signal);
  if (checking && (!await checking || (input.expect && !designPendingDeletionCurrent(input.expect)))) return null;
  const followsSelection = !layers && designSelectionUnchangedSince(workspaceId, view);
  const lane: NodeCommandLane = commands.get(workspaceId) ?? { pending: 0, latest: 0 };
  // Duplicate may itself have been waiting on this read.
  const copy = lane.copy ?? copyingAtPress;
  const tree = useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[frame.file]?.snapshot?.tree ?? [];
  const pendingCopy = action === "delete" && !layers && !input.cut && copy?.frame === frame.file && copy.selectionEvent === selection.selectionEvent &&
    isCurrentDesignPageOwner(copy.owner) ? copy : undefined;
  const nodeIds = pendingCopy?.nodeIds ?? designLayerTopLevelSelectionIds(tree, selection.selectedNodeIds);
  if (!nodeIds.length) return null;
  // While the check runs the layer still looks selected. Two presses for
  // that same selection are one deletion, even after Duplicate.
  const deletion = action === "delete" ? JSON.stringify([frame.file, frame.sourceVersion, selection.selectedNodeIds]) : null;
  if (deletion && lane.deleting?.has(deletion)) return null;
  if (lane.pending >= 256 || (!commands.has(workspaceId) && commands.size >= 32))
    throw new Error("The pending edits are full. Let the current saves finish before adding more.");
  const intent = ++sequence;
  lane.latest = intent;
  if (deletion) (lane.deleting ??= new Set()).add(deletion);
  lane.pending++;
  commands.set(workspaceId, lane);
  const duplicateNodeIds = action === "duplicate" ? nodeIds.map(id => `${id.slice(0, 210)}-copy-${crypto.randomUUID()}`) : [];
  // Until selection follows the saved copy, Delete still belongs to the copy
  // intent. Never delete the original merely because persistence is pending.
  lane.copy = action === "duplicate" && !layers ? { intent, frame: frame.file, selectionEvent: selection.selectionEvent, nodeIds: duplicateNodeIds, owner } : undefined;
  const operations: DesignOperation[] = nodeIds.map((nodeId, index) => action === "duplicate"
    ? { operationId: crypto.randomUUID(), type: "node.duplicate", nodeId, duplicateNodeId: duplicateNodeIds[index]! }
    : { operationId: crypto.randomUUID(), type: "node.delete", nodeId });
  // Duplicating the copies just made, after moving them, repeats the move.
  const known = useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[frame.file]?.detailsByNode;
  const fresh = (nodeId: string) => known?.[nodeId]?.sourceVersion === frame.sourceVersion ? known[nodeId] : undefined;
  const last = duplicates.get(workspaceId);
  const repeating = action === "duplicate" && last?.frame === frame.file && isCurrentDesignPageOwner(last.owner) &&
    last.copies.length === nodeIds.length && last.copies.every((id, index) => id === nodeIds[index]);
  const placements = new Map<string, Record<string, string>>();
  if (repeating) nodeIds.forEach((nodeId, index) => {
    const styles = designRepeatedDuplicatePlacement(last.sourcesAt[index] ?? null, fresh(nodeId));
    if (styles) placements.set(duplicateNodeIds[index]!, styles);
  });
  for (const [nodeId, styles] of placements) operations.push({ operationId: crypto.randomUUID(), type: "node.set-styles", nodeId, styles,
    scope: "inline", responsiveContext: "base", stateContext: "default" });
  if (action === "duplicate" && !duplicates.has(workspaceId) && duplicates.size >= 32) duplicates.delete(duplicates.keys().next().value!);
  const duplicateHistory = action === "duplicate" ? { frame: frame.file, owner, copies: duplicateNodeIds,
    sourcesAt: nodeIds.map(nodeId => { const layout = fresh(nodeId)?.layout; return layout ? { x: layout.x, y: layout.y } : null; }) } : undefined;
  if (duplicateHistory) duplicates.set(workspaceId, duplicateHistory);
  // Retire deleted targets immediately. Another Delete cannot submit the same
  // vanished identity while persistence or runtime adoption is still pending.
  if (action === "delete" && followsSelection) useDesignWorkspaceUiStore.getState().setSelection(workspaceId, frame.file, null, undefined, { owner, removed: true, ...designSelectsWhatItMade(workspaceId) });
  const event = designWorkspaceView(workspaceId).selectionEvent;
  // A press that still looks for its layer is newer as well.
  const follows = () => followsSelection && lane.latest === intent && isCurrentDesignPageOwner(owner) && !designPressIsLooking(workspaceId) &&
    designWorkspaceView(workspaceId).selectionEvent === event && designWorkspaceView(workspaceId).selectedFrame === frame.file;
  const transactionId = `desktop:${crypto.randomUUID()}`;
  const runtime = designFrameRuntime(workspaceId, frame.file);
  const canPreview = runtime?.sourceVersion === frame.sourceVersion && runtime.isActive?.() !== false &&
    runtime.supports("commitStructure") && runtime.supports("previewStructure") && runtime.supports("clearPreviewStructure") && runtime.previewStructure;
  // Dispatch paint before reserving persistence, but never await it outside
  // the mutation lane. The exact port orders it before generation adoption.
  const preview = canPreview ? runtime.previewStructure!({ previewId: transactionId,
    operations: nodeIds.map((nodeId, index) => action === "duplicate" ? { type: "duplicate", nodeId, duplicateNodeId: duplicateNodeIds[index]! } : { type: "delete", nodeId }),
  }).catch(() => null) : null;
  // The copy paints at its repeated offset at once, not after the save.
  const placed = preview && placements.size ? preview.then(painted => painted && Promise.all([...placements].map(([nodeId, styles]) =>
    runtime!.previewStyles(nodeId, styles).catch(() => null)))) : null;
  try {
    // Reserve the existing ordered mutation lane before any Foundation read.
    // Repeated commands queue here instead of disappearing behind a busy flag.
    const versionIn = (snapshot: { frames: readonly { file: string; sourceVersion: string }[] } | undefined) =>
      snapshot?.frames.find((saved) => saved.file === frame.file)?.sourceVersion;
    const edit = {
      schemaVersion: 1 as const, transactionId, actor: { kind: "human" as const, id: "desktop" },
      intent: `${action === "delete" ? "Delete" : input.copy ? "Copy" : "Duplicate"} ${nodeIds.length} selected ${nodeIds.length === 1 ? "layer" : "layers"}`,
      createdAt: Date.now(), operations,
    };
    let before = frame.sourceVersion;
    const result = await applyDesignEditCached(workspaceId, frame, layers ? () => { before = versionIn(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data) ?? before; return edit; } : edit, undefined, {
      ...(canPreview ? { structurePreviewId: transactionId } : {}),
      // Deleted layers left the selection at once. An undo to the state that still has them selects them.
      ...(action === "delete" && !layers ? { selected: (pendingCopy ? nodeIds : selection.selectedNodeIds).map(nodeId => ({ frame: frame.file, nodeId })) } : {}),
    });
    if (action === "duplicate") noteMade(workspaceId, frame.file, duplicateNodeIds);
    const done = { copies: duplicateNodeIds, edit: { frame: frame.file, intent: edit.intent, before, after: versionIn(result.snapshot) ?? before } };
    if (!follows()) return done;
    const current = result.snapshot?.frames.find(candidate => candidate.file === frame.file) ?? frame;
    if (action === "duplicate") void selectDesignNodes({ workspaceId, folder, frame: current, nodeIds: duplicateNodeIds, owner, ...designSelectsWhatItMade(workspaceId) }).catch(() => {});
    // Nothing new is selected here: an undo that was pressed during the save still brings the layers back selected.
    else void selectDesignFrame(workspaceId, current, { owner, removed: true, explicit: false }).catch(() => {});
    return done;
  } catch (error) {
    if (action === "delete" && follows()) void selectDesignNodes({ workspaceId, folder, frame, nodeIds, owner }).catch(() => {});
    // A refused copy never existed: the next duplicate repeats from the
    // history before it, unless a newer duplicate already replaced it.
    if (duplicateHistory && duplicates.get(workspaceId) === duplicateHistory) {
      if (last) duplicates.set(workspaceId, last);
      else duplicates.delete(workspaceId);
    }
    throw error;
  } finally {
    // Named cleanup cannot remove a newer gesture's preview. The originating
    // port owns cleanup even if this frame is now mounted somewhere else.
    if (placed) void placed.then(() => Promise.all([...placements.keys()].map(nodeId => runtime!.clearPreviewStyles(nodeId)))).catch(() => {});
    if (preview) void preview.then(() => runtime?.clearPreviewStructure?.(transactionId)).catch(() => {});
    if (deletion) lane.deleting?.delete(deletion);
    lane.pending--;
    if (!lane.pending && commands.get(workspaceId) === lane) commands.delete(workspaceId);
  }
}
