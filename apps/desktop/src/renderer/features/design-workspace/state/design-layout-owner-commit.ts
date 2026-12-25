import type { DesignOperation } from "@zeros/design-core";

import { designFrameRuntime } from "../../../platform/bridge/design-frame-runtime";
import type { DesignCanvasFrameWire } from "../../../platform/git";
import {
  designHugFrameSize,
  hasDesignIntrinsicSize,
} from "../design-auto-layout-values";
import { designStyleCommitCoalesceKey, designStylePropertyAffectsLayout } from "../design-style-values";
import { useDesignRuntimeStore } from "./design-runtime-store";
import { previewDesignNodeGeometry } from "./design-selection";
import {
  applyDesignEditCached,
  designWorkspaceSnapshotCache,
  updateDesignNodeStylesCached,
} from "./design-workspace-cache";

/** The new size of a frame whose root hugs its content, once these styles are
 * saved, or null where the frame stays as it is. */
export async function designHugFrameResize({ workspaceId, frame, updates }: {
  workspaceId: string;
  frame: DesignCanvasFrameWire;
  updates: readonly { nodeId: string; styles: Record<string, string | null> }[];
}): Promise<DesignOperation | null> {
  const root = useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[frame.file]?.snapshot?.frame;
  // The viewport follows a root that hugs, including the edit that makes it.
  const rootWillHug = updates.some(({ nodeId, styles }) => root?.oid === nodeId &&
    ["width", "height"].some((property) => ["max-content", "min-content", "fit-content"].includes(styles[property] ?? "")));
  if (!root?.oid || !(hasDesignIntrinsicSize(root) || rootWillHug) ||
    !updates.some(({ styles }) => Object.keys(styles).some(designStylePropertyAffectsLayout))) return null;
  const runtime = designFrameRuntime(workspaceId, frame.file);
  if (!runtime) return null;
  await Promise.all(updates.map(({ nodeId, styles }) =>
    previewDesignNodeGeometry({ workspaceId, frame: { ...frame, sourceVersion: runtime.sourceVersion }, nodeId, styles })));
  const measured = await runtime.getNodeDetails(root.oid);
  const current = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames.find((entry) => entry.file === frame.file) ?? frame;
  const size = designHugFrameSize(measured, current);
  return size.width === current.width && size.height === current.height ? null : {
    operationId: `layout:${crypto.randomUUID()}`,
    type: "frame.set-geometry",
    frame: frame.file,
    geometry: { x: current.x, y: current.y, z: current.z, ...size },
  };
}

/** Write one layout owner's styles from a direct canvas edit (a spacing drag,
 * typed value or key step). When the frame's root hugs its content, the canvas
 * viewport follows in the same transaction — the contract the inspector's
 * layout edits already keep — so one undo restores both. */
export async function commitDesignLayoutOwnerStyles(input: {
  workspaceId: string;
  frame: DesignCanvasFrameWire;
  nodeId: string;
  styles: Record<string, string | null>;
}): Promise<void> {
  const { workspaceId, frame, nodeId, styles } = input;
  const resizedFrame = await designHugFrameResize({ workspaceId, frame, updates: [{ nodeId, styles }] });
  if (!resizedFrame) {
    await updateDesignNodeStylesCached(workspaceId, {
      frame: frame.file,
      sourceVersion: frame.sourceVersion,
      nodeId,
      styles,
    });
    return;
  }
  const properties = Object.keys(styles).sort();
  await applyDesignEditCached(workspaceId, frame, {
    schemaVersion: 1,
    transactionId: `desktop:${crypto.randomUUID()}`,
    actor: { kind: "human", id: "desktop" },
    intent: `Set ${properties.join(", ")} on 1 layer`,
    createdAt: Date.now(),
    coalesceKey: designStyleCommitCoalesceKey([nodeId], properties),
    operations: [
      {
        operationId: `styles:${crypto.randomUUID()}`,
        type: "node.set-styles" as const,
        nodeId,
        styles,
        scope: "auto" as const,
        responsiveContext: "base",
        stateContext: "default" as const,
      },
      resizedFrame,
    ],
  });
}
