import { DesignRadiusDot } from "./design-radius-dot";
import { DesignRotationHandles } from "./design-workspace-overlays";
import { designPointerRotation } from "./design-canvas-math";
import { DESIGN_RADIUS_CORNERS, designRadiusBase, designRadiusCornerDelta, designRadiusDragStyles,
  designRadiusDragValue, designRadiusHandleFits, designRadiusHandleInset, type DesignRadiusCorner } from "./design-layout-tools";
import { useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";
import type { DesignCanvasSelection } from "./design-canvas-editing";
import { designResizeStyleAxes, resizeDesignRect, type DesignResizeHandle } from "./design-canvas-math";
import { designLayoutActionStyles } from "./design-layout-values";
import { DesignResizeHandles, DesignSelectionMeasurements } from "./design-workspace-overlays";
import { DESIGN_SPACING_DRAG_THRESHOLD, designSpacingDragSample, designSpacingModifiers } from "./design-layout-tools";
import { designSpacingStyles, type DesignLayoutSpacingControl } from "./design-layout-tools-overlay";
import { designLayoutToolsKey, publishDesignLayoutToolsLive, releaseDesignLayoutToolsLive } from "./state/design-layout-tools-live";

export function DesignPictureSelection({ workspaceId, frame, selection, zoom, commit, advanced }: {
  advanced?: boolean;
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
  const start = (event: ReactPointerEvent<HTMLElement>, tool: DesignLayoutSpacingControl | DesignResizeHandle | "rotate" | { corner: DesignRadiusCorner; base: number }) => {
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
    const bounds = tool === "rotate" && overlay ? overlay.getBoundingClientRect() : null;
    const inset = currentTarget.style.getPropertyValue("--design-radius-inset");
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
      if (tool === "rotate") {
        if (!bounds || !overlay) return;
        const center = { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
        const delta = designPointerRotation(center, { x: clientX, y: clientY }, { x: clientX + dx, y: clientY + dy }, modifiers.shiftKey ? 15 : 0);
        const angle = parseFloat(details.styles.rotate ?? "") || 0;
        styles = delta ? { rotate: Math.round(angle + delta) + "deg" } : undefined;
        overlay.style.rotate = delta + "deg";
        overlay.style.outline = "2px solid var(--design-selection-stroke)";
        return;
      }
      if (typeof tool === "object" && "corner" in tool) {
        const { width, height } = details.rect;
        const offset = designRadiusCornerDelta(tool.corner, { x: dx / zoom, y: dy / zoom });
        const value = designRadiusDragValue(tool.base, offset, width, height);
        currentTarget.style.setProperty("--design-radius-inset", designRadiusHandleInset(value, width, height, zoom) + "px");
        currentTarget.setAttribute("data-value", String(value));
        styles = value === tool.base ? undefined : designRadiusDragStyles(tool.corner, value, modifiers.altKey);
        return;
      }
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
      if (typeof tool === "object" && "corner" in tool) {
        currentTarget.style.setProperty("--design-radius-inset", inset);
        currentTarget.removeAttribute("data-value");
      }
      if (overlay && typeof tool === "string") {
        overlay.style.rotate = "";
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
        if (typeof tool !== "string" && "openEntry" in tool) tool.openEntry(designSpacingModifiers(event, tool.kind === "padding").mirror);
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
    {advanced && <>
      <DesignRotationHandles label={details.name} rotation={parseFloat(details.styles.rotate ?? "") || 0}
        onPointerDown={event => start(event, "rotate")} />
      {designRadiusHandleFits(details.rect.width, details.rect.height, zoom) && DESIGN_RADIUS_CORNERS.map(corner => {
        const { width, height } = details.rect;
        const property = ("border-" + corner + "-radius").replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
        const base = designRadiusBase(details.styles[property], width, height);
        return <DesignRadiusDot key={corner} active inset={designRadiusHandleInset(base, width, height, zoom)}
          data-design-controls="" data-design-radius-handle={corner} className="zd-design-radius-handle"
          role="slider" tabIndex={0} aria-label={corner.replace("-", " ") + " corner radius"} aria-valuemin={0}
          aria-valuemax={Math.max(base, Math.min(width, height) / 2)} aria-valuenow={base}
          onKeyDown={event => {
            if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            const step = (event.shiftKey ? 10 : 1) * (["ArrowLeft", "ArrowDown"].includes(event.key) ? -1 : 1);
            void commit(designRadiusDragStyles(corner, designRadiusDragValue(base, { x: step, y: step }, width, height), event.altKey));
          }} onPointerDown={event => start(event, { corner, base })} />;
      })}
    </>}
    <DesignResizeHandles label={details.name}
      screenSize={{ width: details.rect.width * zoom, height: details.rect.height * zoom }}
      onPointerDown={start} />
    </>
  );
}
