import { DESIGN_FRAMES_MOVE_LIMIT } from "@zeros/protocol/design-relocation";
import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";

import type { DesignFrameGeometryWire } from "../../../platform/git";
import { toast } from "../../../shared/ui/primitives";
import { designFrameResizeRootStyles } from "../design-auto-layout-values";
import { designFramesAfter, type DesignFramesChange, type DesignPlacedFrame } from "../design-frames-arrange";
import { errorMessage } from "../design-workspace-error";
import { frameGeometry, paintDesignFrameGeometryPreview } from "../design-workspace-overlays";
import { designWithoutBoundStyles } from "./design-component-bindings";
import { designGroupedPlace, rememberDesignEditGroup, type DesignGroupedEdit } from "./design-edit-groups";
import { knownDesignFrameRoot, readDesignFrameRoots } from "./design-frame-roots";
import { designFrameViews, isPreparedDesignFrame } from "./design-frame-view";
import { applyDesignEditCached, designWorkspaceSnapshotCache, designHistoryRunning, holdDesignHistory, moveDesignFramesCached } from "./design-workspace-cache";
import { captureDesignPageOwner, isCurrentDesignPageOwner } from "./design-workspace-ui";

/** Where changes that are still being saved leave their frames: the next one
 * starts there. `entering` is the last one that still opens frames. */
interface Saving { count: number; readonly frames: Map<string, DesignFrameGeometryWire>; entering?: Promise<unknown> }
const saving = new Map<string, Saving>();

function placedFrames(workspaceId: string, files: readonly string[]): DesignPlacedFrame[] {
  const views = designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data), ahead = saving.get(workspaceId)?.frames;
  return files.flatMap((file) => {
    const frame = views.find((view) => view.file === file);
    return frame ? [{ file, geometry: ahead?.get(file) ?? frameGeometry(frame) }] : [];
  });
}

const paint = (workspaceId: string, frames: readonly DesignPlacedFrame[]) => {
  for (const { file, geometry } of frames) paintDesignFrameGeometryPreview(workspaceId, file, geometry);
};

/** Shows a change that is still in the hand, or without one what is there. */
export function previewDesignFramesChange(workspaceId: string, files: readonly string[], change: DesignFramesChange | null): void {
  const frames = placedFrames(workspaceId, files), after = change ? designFramesAfter(frames, change) : [];
  paint(workspaceId, frames.map((frame) => after.find(({ file }) => file === frame.file) ?? frame));
}

const resized = (from: DesignFrameGeometryWire, to: DesignFrameGeometryWire) => from.w !== to.w || from.h !== to.h;

/** The root of a frame with a size of its own doesn't follow the frame, so its
 * new size is written with the frame's. */
function ownResize(workspaceId: string, file: string, from: DesignFrameGeometryWire, to: DesignFrameGeometryWire, root: DesignRuntimeNodeDetails | null): Promise<DesignGroupedEdit> | null {
  const sized = root && designFrameResizeRootStyles(root, from, to);
  if (!sized) return null;
  const frame = designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data).find((view) => view.file === file);
  if (!frame || !isPreparedDesignFrame(frame)) return Promise.reject(new Error("One of the frames is still loading."));
  const styles = designWithoutBoundStyles(workspaceId, frame, root.oid, sized);
  if (!styles) return null;
  const intent = "Resize several frames";
  let before = frame.sourceVersion;
  return applyDesignEditCached(workspaceId, frame, () => {
    before = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames.find((saved) => saved.file === file)?.sourceVersion ?? before;
    return {
      schemaVersion: 1, transactionId: `desktop:${crypto.randomUUID()}`, actor: { kind: "human", id: "desktop" }, intent, createdAt: Date.now(),
      operations: [
        { operationId: `layout:${crypto.randomUUID()}`, type: "node.set-styles", nodeId: root.oid, styles, scope: "auto", responsiveContext: "base", stateContext: "default" },
        { operationId: `layout:${crypto.randomUUID()}`, type: "frame.set-geometry", frame: file, geometry: { x: to.x, y: to.y, width: to.w, height: to.h, z: to.z } },
      ],
    };
  }).then(({ snapshot }) => ({ frame: file, intent, before, after: snapshot?.frames.find((saved) => saved.file === file)?.sourceVersion ?? before }));
}

/** Changes several frames together. They show it at once and are saved in one
 * write, except frames whose content has a size of its own: each of them has
 * its own. For undo all of it is one step. */
export async function changeDesignFrames(workspaceId: string, files: readonly string[], change: DesignFramesChange): Promise<void> {
  const undoing = designHistoryRunning(workspaceId);
  if (!undoing) return changeFrames(workspaceId, files, change);
  // Until an undo is through, some of the frames stand where they were before
  // it. The next undo comes after this change.
  const owner = captureDesignPageOwner(workspaceId);
  let inLine = () => {};
  holdDesignHistory(workspaceId, new Promise<void>((resolve) => { inLine = resolve; }));
  try {
    await undoing;
    if (isCurrentDesignPageOwner(owner)) await changeFrames(workspaceId, files, change, inLine);
    else toast.error("Couldn’t change the frames", { id: "design-frames-change", description: "Another page was opened before it could be saved." });
  } finally {
    inLine();
  }
}

async function changeFrames(workspaceId: string, files: readonly string[], change: DesignFramesChange, inLine?: () => void): Promise<void> {
  const before = placedFrames(workspaceId, files), after = designFramesAfter(before, change);
  previewDesignFramesChange(workspaceId, files, change);
  if (!after.length) return;
  const owner = captureDesignPageOwner(workspaceId), queue: Saving = saving.get(workspaceId) ?? { count: 0, frames: new Map() };
  saving.set(workspaceId, queue);
  queue.count++;
  const steps = after.map(({ file, geometry: to }) => ({ frame: file, from: before.find((frame) => frame.file === file)!.geometry, to }));
  for (const { frame, to } of steps) queue.frames.set(frame, to);
  const save = (roots?: ReadonlyMap<string, DesignRuntimeNodeDetails | null>): Promise<DesignGroupedEdit>[] => {
    const moves: typeof steps = [], saves: Promise<DesignGroupedEdit>[] = [];
    for (const step of steps) {
      const own = resized(step.from, step.to)
        ? ownResize(workspaceId, step.frame, step.from, step.to, roots?.get(step.frame) ?? knownDesignFrameRoot(workspaceId, step.frame)) : null;
      if (own) saves.push(own);
      else moves.push(step);
    }
    for (let at = 0; at < moves.length; at += DESIGN_FRAMES_MOVE_LIMIT) saves.push(moveDesignFramesCached(workspaceId, moves.slice(at, at + DESIGN_FRAMES_MOVE_LIMIT))
      .then(() => ({ frame: moves[at]!.frame, before: designGroupedPlace(moves[at]!.from), after: designGroupedPlace(moves[at]!.to) })));
    rememberDesignEditGroup(workspaceId, Promise.allSettled(saves).then((saved) => saved.flatMap((save) => save.status === "fulfilled" ? [save.value] : [])));
    return saves;
  };
  let entered = false;
  try {
    const closed = steps.filter(({ frame, from, to }) => resized(from, to) && !knownDesignFrameRoot(workspaceId, frame)).map(({ frame }) => frame);
    let saves: Promise<DesignGroupedEdit>[];
    if (closed.length || queue.entering) {
      const earlier = queue.entering;
      const entering = (async () => {
        await earlier;
        return save(await readDesignFrameRoots(workspaceId, closed, () => isCurrentDesignPageOwner(owner)));
      })();
      queue.entering = entering;
      holdDesignHistory(workspaceId, entering);
      try {
        saves = await entering;
      } finally {
        if (queue.entering === entering) delete queue.entering;
      }
    } else saves = save();
    entered = true;
    inLine?.();
    const failed = (await Promise.allSettled(saves)).find((save) => save.status === "rejected");
    if (failed) throw failed.reason;
  } catch (error) {
    queue.frames.clear();
    const current = isCurrentDesignPageOwner(owner);
    if (current) paint(workspaceId, placedFrames(workspaceId, files));
    // What never came to be saved is told on the next page too.
    if (current || !entered) toast.error("Couldn’t change the frames", { id: "design-frames-change", description: errorMessage(error) });
  } finally {
    queue.count--;
    if (!queue.count && saving.get(workspaceId) === queue) saving.delete(workspaceId);
  }
}
