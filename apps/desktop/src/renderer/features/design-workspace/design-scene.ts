import { DESIGN_SELECTION_NODE_LIMIT } from "@zeros/protocol/design-runtime";
import { designSheetLimit, type DesignPreviewSize } from "@zeros/protocol/cloud-design";
import type { DesignCanvasRect, DesignViewport, DesignViewportSize } from "./design-canvas-math";
import { DesignFrameSpatialIndex } from "./design-frame-spatial-index";
import { DESIGN_PREVIEW_LEVELS, designPreviewLevelFor } from "./state/design-frame-previews";

export interface SceneFrame extends DesignCanvasRect {
  file: string;
  title: string;
  z: number;
}

export interface SceneTarget {
  file: string;
  edge: DesignPreviewSize;
}

// Beyond the focus region only workers supporting sheets receive demand.
export const SCENE_CAPTURE_LIMIT = 16;

export function scenePoint(view: DesignViewport, point: { x: number; y: number }) {
  return { x: (point.x - view.panX) / view.zoom, y: (point.y - view.panY) / view.zoom };
}

export class DesignScene {
  readonly frames: SceneFrame[];
  readonly index: DesignFrameSpatialIndex<SceneFrame>;
  readonly byFile: Map<string, SceneFrame>;

  constructor(frames: readonly SceneFrame[]) {
    this.frames = [...frames].sort((a, b) => a.z - b.z);
    this.byFile = new Map(this.frames.map(frame => [frame.file, frame]));
    this.index = new DesignFrameSpatialIndex(this.frames);
  }

  visible(view: DesignViewport, size: DesignViewportSize) {
    const x = -view.panX / view.zoom, y = -view.panY / view.zoom;
    const width = size.width / view.zoom, height = size.height / view.zoom;
    return this.index.search({ x, y, width, height }).filter(frame =>
      frame.x < x + width && frame.y < y + height && frame.x + frame.width > x && frame.y + frame.height > y);
  }

  hit(point: { x: number; y: number }) {
    return this.index.search({ ...point, width: 0, height: 0 }).at(-1);
  }

  select(rect: DesignCanvasRect, previous: readonly string[]) {
    const result = new Set(previous);
    for (const frame of this.index.search(rect)) {
      if (frame.x >= rect.x + rect.width || frame.y >= rect.y + rect.height ||
          frame.x + frame.width <= rect.x || frame.y + frame.height <= rect.y) continue;
      if (result.size >= DESIGN_SELECTION_NODE_LIMIT) break;
      result.add(frame.file);
    }
    return [...result];
  }

  nearby(view: DesignViewport, size: DesignViewportSize, visible: readonly SceneTarget[]): SceneTarget[] {
    if (!visible.length || visible.length > SCENE_CAPTURE_LIMIT || visible.length === this.frames.length) return [];
    const shown = new Set(visible.map(item => item.file));
    const width = size.width / view.zoom, height = size.height / view.zoom;
    const x = -view.panX / view.zoom, y = -view.panY / view.zoom;
    const distance = (frame: SceneFrame) =>
      Math.hypot(frame.x + frame.width / 2 - x - width / 2, frame.y + frame.height / 2 - y - height / 2);
    return this.index.search({ x: x - width, y: y - height, width: 3 * width, height: 3 * height })
      .filter(frame => !shown.has(frame.file)).sort((a, b) => distance(a) - distance(b))
      .slice(0, designSheetLimit(32)).map(frame => ({ file: frame.file, edge: 32 }));
  }

  demand(view: DesignViewport, size: DesignViewportSize, selected: readonly string[], ratio: number, sheets = false): SceneTarget[] {
    const priority = new Set(selected);
    const distance = (f: SceneFrame) => Math.hypot((f.x + f.width / 2) * view.zoom + view.panX - size.width / 2,
      (f.y + f.height / 2) * view.zoom + view.panY - size.height / 2);
    const frames = this.visible(view, size);
    frames.sort((a, b) => Number(priority.has(b.file)) - Number(priority.has(a.file)) || distance(a) - distance(b) || b.z - a.z);
    // Leave space for the incoming bitmap while keeping the centre and
    // selection sharp. Peripheral frames can use a smaller Local preview tier.
    const distant = sheets ? Math.max(0, frames.length - SCENE_CAPTURE_LIMIT) : 0;
    let pixelsLeft = 4_000_000 - distant * 64 * 64;
    return frames.slice(0, sheets ? frames.length : SCENE_CAPTURE_LIMIT).map(({ file, width, height }, index) => {
      const longest = Math.max(width, height);
      const pixels = longest * Math.min(1, view.zoom * ratio);
      if (sheets && pixels <= 32) return { file, edge: 32 };
      if (index >= SCENE_CAPTURE_LIMIT) return { file, edge: 64 };
      let edge: DesignPreviewSize = pixels > DESIGN_PREVIEW_LEVELS.detail ? 2048 : DESIGN_PREVIEW_LEVELS[designPreviewLevelFor(pixels)];
      const cost = () => Math.min(2_000_000, Math.ceil(width * height * Math.min(1, edge / longest) ** 2));
      if (edge > 384 && cost() > pixelsLeft) edge = 384;
      if (edge > 128 && cost() > pixelsLeft) edge = 128;
      pixelsLeft -= cost();
      return { file, edge };
    });
  }
}
