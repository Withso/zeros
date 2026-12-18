import { useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";
import type { DesignCanvasSelection } from "./design-canvas-editing";
import { designResizeStyleAxes, resizeDesignRect, type DesignResizeHandle } from "./design-canvas-math";
import { designLayoutActionStyles } from "./design-layout-values";
import { DesignResizeHandles, DesignSelectionMeasurements } from "./design-workspace-overlays";
import { DESIGN_SPACING_DRAG_THRESHOLD, designSpacingDragSample, designSpacingModifiers } from "./design-layout-tools";
import { designSpacingStyles, type DesignLayoutSpacingControl } from "./design-layout-tools-overlay";
import { designLayoutToolsKey, publishDesignLayoutToolsLive, releaseDesignLayoutToolsLive } from "./state/design-layout-tools-live";

export function DesignPictureSelection({ workspaceId, frame, selection, zoom, commit }: {
  workspaceId: string;
  frame: string;
  selection: DesignCanvasSelection;
  zoom: number;
  commit: (styles: Record<string, string | null>) => Promise<void>;
}) {
  const { details, children } = selection;
  const key = designLayoutToolsKey(workspaceId, frame, details.oid);
  const pending = useRef<AbortController>();
  useLayoutEffect(() => () => pending.current?.abort(), [key, details.sourceVersion]);
  const start = (event: ReactPointerEvent<HTMLButtonElement>, tool: DesignLayoutSpacingControl | DesignResizeHandle) => {
    if (event.button !== 0 || pending.current) return;
    event.preventDefault();
    event.stopPropagation();
    const { pointerId, currentTarget, clientX, clientY } = event;
    const controller = pending.current = new AbortController();
    const { signal } = controller;
    const cancel = () => controller.abort();
    let dx = 0, dy = 0, dragged = false;
    let styles: Record<string, string | null> | undefined;
    const overlay = currentTarget.closest<HTMLElement>("[data-design-layout-owner]");
    const resize = (handle: DesignResizeHandle, modifiers: MouseEvent | KeyboardEvent) => {
      const axes = designResizeStyleAxes(handle);
      const rect = resizeDesignRect(details.rect, dx / zoom, dy / zoom, handle, {
        keepAspect: modifiers.shiftKey, fromCenter: modifiers.altKey,
      });
      const change = { x: rect.x - details.rect.x, y: rect.y - details.rect.y };
      styles = {};
      for (const axis of ["x", "y"] as const) {
        const dimension = axis === "x" ? "width" : "height";
        if ((axes[dimension] || modifiers.shiftKey) && Math.abs(rect[dimension] - details.rect[dimension]) >= 0.5)
          Object.assign(styles, designLayoutActionStyles(details, { type: "size", axis, value: rect[dimension] }));
        if (details.layout && details.styles.position === "absolute" && Math.abs(change[axis]) >= 0.5)
          Object.assign(styles, designLayoutActionStyles(details, { type: "position", axis, value: details.layout[axis] + change[axis] }));
      }
      if (!overlay) return;
      overlay.style.width = rect.width + "px";
      overlay.style.height = rect.height + "px";
      overlay.style.translate = `${change.x * zoom}px ${change.y * zoom}px`;
      overlay.style.outline = "2px solid var(--design-selection-stroke)";
    };
    const sample = (modifiers: MouseEvent | KeyboardEvent) => {
      if (!dragged) return;
      if (typeof tool === "string") return resize(tool, modifiers);
      const control = tool;
      const { value, mirror } = designSpacingDragSample(control, modifiers, dx, dy, control.value, zoom);
      styles = designSpacingStyles(control, value, mirror);
      const active = control.regionKey ?? control.property;
      const mirrored = Object.keys(styles).filter(side => side !== control.property && side.startsWith("padding-"));
      publishDesignLayoutToolsLive(key, { pinned: true, interaction: {
        active, property: control.property, anchor: control.anchor, mirrored,
        values: Object.fromEntries([active, ...mirrored].map(name => [name, value])),
      } });
    };
    signal.addEventListener("abort", () => {
      pending.current = undefined;
      if (currentTarget.hasPointerCapture?.(pointerId)) currentTarget.releasePointerCapture(pointerId);
      if (overlay && typeof tool === "string") {
        overlay.style.width = details.rect.width + "px";
        overlay.style.height = details.rect.height + "px";
        overlay.style.translate = "";
        overlay.style.outline = "";
      }
      releaseDesignLayoutToolsLive(key);
    }, { once: true });
    currentTarget.setPointerCapture?.(pointerId);
    currentTarget.addEventListener("lostpointercapture", cancel, { signal });
    window.addEventListener("pointercancel", pointer => { if (pointer.pointerId === pointerId) cancel(); }, { signal });
    window.addEventListener("blur", cancel, { signal });
    window.addEventListener("pointermove", pointer => {
      if (pointer.pointerId !== pointerId) return;
      dx = pointer.clientX - clientX;
      dy = pointer.clientY - clientY;
      dragged ||= Math.hypot(dx, dy) >= DESIGN_SPACING_DRAG_THRESHOLD;
      sample(pointer);
    }, { signal });
    const modifier = (input: KeyboardEvent) => {
      if (input.key === "Escape") { input.stopPropagation(); cancel(); }
      else if (input.key === "Shift" || input.key === "Alt") sample(input);
    };
    window.addEventListener("keydown", modifier, { capture: true, signal });
    window.addEventListener("keyup", modifier, { signal });
    window.addEventListener("pointerup", pointer => {
      if (pointer.pointerId !== pointerId) return;
      sample(pointer);
      cancel();
      if (!dragged) {
        if (typeof tool !== "string") tool.openEntry(designSpacingModifiers(event, tool.kind === "padding").mirror);
      }
      else if (styles && Object.entries(styles).some(([property, value]) => {
        const name = property.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
        return details.styles[name] !== value;
      })) void commit(styles);
    }, { signal });
  };

  return (
    <>
    <DesignSelectionMeasurements ownerKey={key} details={details} zoom={zoom}
      sizeWidth={details.rect.width} sizeHeight={details.rect.height}
      onSpacingPointerDown={start} onSpacingCommit={(_control, styles) => commit(styles)}>
      {children}
    </DesignSelectionMeasurements>
    <DesignResizeHandles label={details.name}
      screenSize={{ width: details.rect.width * zoom, height: details.rect.height * zoom }}
      onPointerDown={start} />
    </>
  );
}
