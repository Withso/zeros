// PURPOSE: Copies of several frames, or of layers in several frames: what is
// copied, where whole frames go, and one step to undo for all of it.

import { DESIGN_FRAME_COORDINATE_LIMIT } from "@zeros/design-core";
import { DESIGN_MAX_FRAMES_PER_PAGE } from "@zeros/protocol/design-pages";

import type { DesignFrameGeometryWire } from "../../platform/git";
import { FRAME_GRID_GAP } from "./design-frame-copy-gesture";
import { designFrameViews, type DesignFrameView } from "./state/design-frame-view";
import { designWorkspaceSnapshotCache } from "./state/design-workspace-cache";
import { designWorkspaceView } from "./state/design-workspace-ui";

export interface DesignAcrossSelection {
  /** Selected as a whole. A loose text has no layers of its own. */
  readonly whole: readonly DesignFrameView[];
  /** Frames of which only layers are selected. */
  readonly partly: readonly { readonly frame: DesignFrameView; readonly nodeIds: readonly string[] }[];
}

/** What is selected when it is more than one frame, or layers of more than one. */
export function designAcrossSelection(workspaceId: string): DesignAcrossSelection | null {
  const { selectedTargets } = designWorkspaceView(workspaceId);
  const files = new Set(selectedTargets.map(({ frame }) => frame));
  const frames = files.size < 2 ? [] : designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data).filter(({ file }) => files.has(file));
  if (frames.length < 2) return null;
  const layersOf = (frame: DesignFrameView) => {
    const own = selectedTargets.filter((target) => target.frame === frame.file);
    return frame.kind === "text" || own.some(({ nodeId }) => !nodeId) ? null : own.map(({ nodeId }) => nodeId!);
  };
  return {
    whole: frames.filter((frame) => !layersOf(frame)),
    partly: frames.flatMap((frame) => { const nodeIds = layersOf(frame); return nodeIds ? [{ frame, nodeIds }] : []; }),
  };
}

interface Placed { x: number; y: number; width: number; height: number }

const covers = (a: Placed, b: Placed) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** Copies of several frames stand to each other as the frames do: all of them
 * go to the right by the same way, as far as it takes to cover nothing. */
export function designFramesCopyGeometry(page: readonly Placed[], sources: readonly (Placed & { z: number })[]): DesignFrameGeometryWire[] {
  const left = Math.min(...sources.map(({ x }) => x)), right = Math.max(...sources.map(({ x, width }) => x + width));
  let way = right - left + FRAME_GRID_GAP;
  for (let blocked = true; blocked;) {
    const needed = sources.flatMap((source) => page.filter((frame) => covers({ ...source, x: source.x + way }, frame)).map((frame) => frame.x + frame.width + FRAME_GRID_GAP - source.x));
    blocked = needed.length > 0;
    if (blocked) way = Math.max(...needed);
  }
  way = Math.min(way, DESIGN_FRAME_COORDINATE_LIMIT - Math.max(...sources.map(({ x }) => x)));
  const rank = [...sources].sort((a, b) => a.z - b.z);
  return sources.map((source) => ({ x: source.x + way, y: source.y, w: source.width, h: source.height,
    z: Math.min(DESIGN_MAX_FRAMES_PER_PAGE, page.length + rank.indexOf(source)) }));
}
