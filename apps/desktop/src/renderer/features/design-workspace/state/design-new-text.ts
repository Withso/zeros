import { designFrame } from "../../../platform/git";
import type { DesignCanvasFrameWire } from "../../../platform/bridge/design-bridge";
import { refreshDesignWorkspaceSnapshot } from "./design-workspace-cache";

/** A refused save of a new text may have arrived, and only its answer was
 * lost. Reads the frame it was for anew, and the words that stand there: null
 * when it isn't there. A text beside the frames has a frame of its own, which
 * is null until it is there. */
export async function readDesignNewText(
  workspaceId: string,
  { nodeId, frame, canvasX, canvasY }: { nodeId: string; frame: string | null; canvasX: number; canvasY: number },
): Promise<{ frame: DesignCanvasFrameWire | null; words: string | null }> {
  const { frames } = await refreshDesignWorkspaceSnapshot(workspaceId);
  const places = frame ? frames.filter(({ file }) => file === frame)
    : frames.filter(({ kind, x, y }) => kind !== "frame" && x === canvasX && y === canvasY);
  for (const place of places) {
    const { source, sourceVersion } = await designFrame(workspaceId, place.file);
    const layer = new DOMParser().parseFromString(source, "text/html").querySelector(`[data-oid="${nodeId}"]`);
    if (layer) return { frame: { ...place, sourceVersion }, words: layer.textContent ?? "" };
  }
  return { frame: frame ? places[0] ?? null : null, words: null };
}
