// PURPOSE: What the eye of a layer hides or shows is on the canvas only, never
// in the file. A new document of the frame starts without it, so it is told.

import type { DesignFrameRuntimeConnection } from "../../../platform/bridge/design-frame-runtime";

const keptByFrame = new Map<string, Map<string, boolean>>();
const keyOf = (workspaceId: string, frame: string) => `${workspaceId}\u0000${frame}`;

/** Taking the last change back leaves the layer as its file has it. */
export function keepDesignLayerVisibility(workspaceId: string, frame: string, nodeId: string, visible: boolean): void {
  const key = keyOf(workspaceId, frame), kept = keptByFrame.get(key) ?? new Map<string, boolean>();
  if (kept.has(nodeId) && kept.get(nodeId) !== visible) kept.delete(nodeId);
  else kept.set(nodeId, visible);
  if (kept.size) keptByFrame.set(key, kept);
  else keptByFrame.delete(key);
}

export async function restoreDesignLayerVisibility(workspaceId: string, frame: string, runtime: DesignFrameRuntimeConnection): Promise<void> {
  const kept = keptByFrame.get(keyOf(workspaceId, frame));
  // A layer that is gone, or not back yet, is no reason to hold the frame up.
  if (kept) await Promise.allSettled([...kept].map(([nodeId, visible]) => runtime.setNodeVisibility(nodeId, visible)));
}

export function forgetDesignLayerVisibility(workspaceId: string): void {
  for (const key of keptByFrame.keys()) if (key.startsWith(keyOf(workspaceId, ""))) keptByFrame.delete(key);
}
