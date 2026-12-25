import { DESIGN_FRAMES_MOVE_LIMIT } from "@zeros/protocol/design-relocation";

import type { DesignFrameGeometryWire } from "../../../platform/git";
import { toast } from "../../../shared/ui/primitives";
import { designFrameResizeRootStyles } from "../design-auto-layout-values";
import { designFramesAfter, type DesignFramesChange, type DesignPlacedFrame } from "../design-frames-arrange";
import { errorMessage } from "../design-workspace-error";
import { frameGeometry, paintDesignFrameGeometryPreview } from "../design-workspace-overlays";
import { designWithoutBoundStyles } from "./design-component-bindings";
import { designFrameViews, isPreparedDesignFrame } from "./design-frame-view";
import { designRuntimeFrameState } from "./design-runtime-store";
import { applyDesignEditCached, designWorkspaceSnapshotCache, moveDesignFramesCached } from "./design-workspace-cache";
import { captureDesignPageOwner, isCurrentDesignPageOwner } from "./design-workspace-ui";

/** Where changes that are still being saved leave their frames: the next one
 * starts there. */
const saving = new Map<string, { count: number; frames: Map<string, DesignFrameGeometryWire> }>();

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

/** The root of a frame with a size of its own doesn't follow the frame, so its
 * new size is written with the frame's. */
function ownResize(workspaceId: string, file: string, from: DesignFrameGeometryWire, to: DesignFrameGeometryWire): Promise<unknown> | null {
  if (from.w === to.w && from.h === to.h) return null;
  const runtime = designRuntimeFrameState(workspaceId, file), shown = runtime?.snapshot?.frame;
  const root = shown && (runtime.detailsByNode[shown.oid] ?? shown);
  const frame = designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data).find((view) => view.file === file);
  const sized = root && designFrameResizeRootStyles(root, from, to);
  if (!sized || !frame || !isPreparedDesignFrame(frame)) return null;
  const styles = designWithoutBoundStyles(workspaceId, frame, root.oid, sized);
  if (!styles) return null;
  return applyDesignEditCached(workspaceId, frame, {
    schemaVersion: 1, transactionId: `desktop:${crypto.randomUUID()}`, actor: { kind: "human", id: "desktop" },
    intent: "Resize canvas frame", createdAt: Date.now(),
    operations: [
      { operationId: `layout:${crypto.randomUUID()}`, type: "node.set-styles", nodeId: root.oid, styles, scope: "auto", responsiveContext: "base", stateContext: "default" },
      { operationId: `layout:${crypto.randomUUID()}`, type: "frame.set-geometry", frame: file, geometry: { x: to.x, y: to.y, width: to.w, height: to.h, z: to.z } },
    ],
  });
}

/** Changes several frames together. They show it at once and are saved in one
 * step, except frames whose content has a size of its own: each of them is a
 * step for itself. */
export async function changeDesignFrames(workspaceId: string, files: readonly string[], change: DesignFramesChange): Promise<void> {
  const before = placedFrames(workspaceId, files), after = designFramesAfter(before, change);
  previewDesignFramesChange(workspaceId, files, change);
  if (!after.length) return;
  const owner = captureDesignPageOwner(workspaceId), queue = saving.get(workspaceId) ?? { count: 0, frames: new Map() };
  saving.set(workspaceId, queue);
  queue.count++;
  try {
    const moves: { frame: string; from: DesignFrameGeometryWire; to: DesignFrameGeometryWire }[] = [], saves: Promise<unknown>[] = [];
    for (const { file, geometry: to } of after) {
      const from = before.find((frame) => frame.file === file)!.geometry, own = ownResize(workspaceId, file, from, to);
      if (own) saves.push(own);
      else moves.push({ frame: file, from, to });
      queue.frames.set(file, to);
    }
    for (let at = 0; at < moves.length; at += DESIGN_FRAMES_MOVE_LIMIT) saves.push(moveDesignFramesCached(workspaceId, moves.slice(at, at + DESIGN_FRAMES_MOVE_LIMIT)));
    const failed = (await Promise.allSettled(saves)).find((save) => save.status === "rejected");
    if (failed) throw failed.reason;
  } catch (error) {
    queue.frames.clear();
    if (!isCurrentDesignPageOwner(owner)) return;
    paint(workspaceId, placedFrames(workspaceId, files));
    toast.error("Couldn’t change the frames", { description: errorMessage(error) });
  } finally {
    queue.count--;
    if (!queue.count && saving.get(workspaceId) === queue) saving.delete(workspaceId);
  }
}
