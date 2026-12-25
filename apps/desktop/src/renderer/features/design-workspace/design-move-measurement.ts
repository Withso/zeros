// ──────────────────────────────────────────────────────────
// Where several layers start from when their drag begins
// ──────────────────────────────────────────────────────────
//
// The press that starts a drag takes the focus from a field, and a value typed
// there is saved with it. The save gives the frame a new version, and layers
// measured before it can't be moved in that one. So the drag waits for the
// save, measures its layers again and goes on where the pointer is by then.

import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";

import { designFrameRuntime } from "../../platform/bridge/design-frame-runtime";
import type { DesignCanvasFrameWire } from "../../platform/git";
import { prepareDesignMovementFrame } from "./state/design-workspace-cache";

export async function measureDesignMoveAgain(workspaceId: string, pressed: DesignCanvasFrameWire, nodeIds: readonly string[]) {
  const frame = await prepareDesignMovementFrame(workspaceId, pressed);
  const runtime = designFrameRuntime(workspaceId, frame.file);
  if (!runtime || runtime.sourceVersion !== frame.sourceVersion)
    throw new Error("The frame changed before movement could be measured.");
  const measured = await Promise.all([...new Set(nodeIds)].map((nodeId) => runtime.getNodeDetails(nodeId)));
  const byId = new Map(measured.map((details) => [details.oid, details]));
  return {
    frame,
    runtime,
    details: (nodeId: string): DesignRuntimeNodeDetails => {
      const details = byId.get(nodeId);
      if (!details) throw new Error("A selected layer is gone.");
      return details;
    },
  };
}
