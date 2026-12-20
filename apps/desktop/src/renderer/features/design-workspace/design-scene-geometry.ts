import type { BoardAction, DesignFrameChange } from "@zeros/protocol/cloud-design";
import { resizeDesignRect, snapDesignRect, type DesignCanvasRect, type DesignResizeHandle } from "./design-canvas-math";
import type { DesignScene, SceneFrame } from "./design-scene";
import { designNudgeStep } from "./design-movement-geometry";
import { resolveDesignSelectionShortcut } from "./design-selection-shortcuts";

export type FrameAction = Extract<BoardAction, { kind: "frames" }>;
export type FrameCommit = (action: FrameAction) => void;
export type Arrangement = "left" | "center" | "right" | "top" | "middle" | "bottom" | "horizontal" | "vertical";

export function sceneBounds(frames: readonly DesignCanvasRect[]) {
  const x = Math.min(...frames.map(f => f.x)), y = Math.min(...frames.map(f => f.y));
  return { x, y, width: Math.max(...frames.map(f => f.x + f.width)) - x,
    height: Math.max(...frames.map(f => f.y + f.height)) - y };
}

export function arrangeSceneFrames(frames: SceneFrame[], command: Arrangement): DesignFrameChange[] {
  if (frames.length < 2) return [];
  const bounds = sceneBounds(frames);
  const axis = ["left", "center", "right", "horizontal"].includes(command) ? "x" : "y";
  const dimension = axis === "x" ? "width" : "height";
  if (command === "horizontal" || command === "vertical") {
    if (frames.length < 3) return [];
    const sorted = [...frames].sort((a, b) => a[axis] - b[axis]);
    const gap = (bounds[dimension] - frames.reduce((sum, f) => sum + f[dimension], 0)) / (frames.length - 1);
    let at = bounds[axis];
    return sorted.map(f => {
      const result = { id: f.file, [axis]: Math.round(at) };
      at += f[dimension] + gap;
      return result;
    });
  }
  const fraction = command === "center" || command === "middle" ? 0.5 : command === "right" || command === "bottom" ? 1 : 0;
  return frames.map(f => ({ id: f.file, [axis]: Math.round(bounds[axis] + fraction * (bounds[dimension] - f[dimension])) }));
}

export function sceneTransform(scene: DesignScene, frames: SceneFrame[], handle?: DesignResizeHandle) {
  const bounds = sceneBounds(frames);
  const selected = new Set(frames.map(f => f.file));
  const peers = scene.frames.filter(f => !selected.has(f.file));
  return (dx: number, dy: number, zoom: number, event: Pick<MouseEvent, "shiftKey" | "altKey" | "metaKey" | "ctrlKey">) => {
    if (!handle && event.shiftKey) {
      if (Math.abs(dx) > Math.abs(dy)) dy = 0;
      else dx = 0;
    }
    const raw = handle ? resizeDesignRect(bounds, dx, dy, handle, { keepAspect: event.shiftKey, fromCenter: event.altKey })
      : { ...bounds, x: bounds.x + dx, y: bounds.y + dy };
    const { rect, guides } = snapDesignRect(raw, handle || event.ctrlKey || event.metaKey ? [] : peers, 5 / zoom);
    const projected = new Map<string, SceneFrame>();
    const changes = frames.map(f => {
      const x = Math.round(rect.x + (f.x - bounds.x) * rect.width / bounds.width);
      const y = Math.round(rect.y + (f.y - bounds.y) * rect.height / bounds.height);
      const size = handle ? {
        width: Math.min(16384, Math.max(1, Math.round(f.width * rect.width / bounds.width))),
        height: Math.min(16384, Math.max(1, Math.round(f.height * rect.height / bounds.height))),
      } : {};
      projected.set(f.file, { ...f, x, y, ...size });
      return { id: f.file, x, y, ...size };
    });
    return { changes, projected, guides };
  };
}

export function frameKeyboard(event: KeyboardEvent, frames: SceneFrame[], apply: FrameCommit) {
  if (!frames.length || event.defaultPrevented || event.isComposing || event.altKey) return;
  const command = resolveDesignSelectionShortcut(event, false, true);
  const step = designNudgeStep(event.shiftKey);
  if (command === "duplicate" || command === "delete") {
    apply({ kind: "frames", operation: command === "duplicate" ? "duplicate" : "remove",
      changes: frames.map(f => command === "delete" ? { id: f.file } : { id: f.file, x: f.x + 16, y: f.y + 16 }) });
  } else if (!event.ctrlKey && !event.metaKey && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
    const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
    const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
    apply({ kind: "frames", changes: frames.map(f => ({ id: f.file, x: f.x + dx, y: f.y + dy })) });
  } else return;
  event.preventDefault();
  event.stopPropagation();
}
