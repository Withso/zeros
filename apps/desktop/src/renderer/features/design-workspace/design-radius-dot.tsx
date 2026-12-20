import React, { useEffect, useRef } from "react";

const RADIUS_DOT_REVEAL_PX = 24;

/** The radius dot shows only while the pointer is near it, as in Figma, so at
 * rest it never paints over the layer's content. */
export function DesignRadiusDot({ active, inset, style, ...props }: React.ComponentProps<"span"> & { active: boolean; inset: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const dot = ref.current;
    if (!dot || !active) return;
    let pointer: { clientX: number; clientY: number } | null = null;
    const update = (event: PointerEvent | KeyboardEvent) => {
      if ("clientX" in event) {
        // A press elsewhere is a gesture that reflows the canvas every frame.
        if (event.buttons) return;
        pointer = event;
      }
      if (!pointer) return;
      const rect = dot.getBoundingClientRect();
      // Cmd/Ctrl reaches past selection chrome to the layer's contents.
      const near = !event.metaKey && !event.ctrlKey && Math.hypot(
        pointer.clientX - (rect.left + rect.width / 2),
        pointer.clientY - (rect.top + rect.height / 2),
      ) <= RADIUS_DOT_REVEAL_PX;
      if (near !== dot.hasAttribute("data-near")) dot.toggleAttribute("data-near", near);
    };
    window.addEventListener("pointermove", update, { passive: true });
    window.addEventListener("keydown", update);
    window.addEventListener("keyup", update);
    return () => {
      window.removeEventListener("pointermove", update);
      window.removeEventListener("keydown", update);
      window.removeEventListener("keyup", update);
    };
  }, [active]);
  return <span ref={ref} {...props}
    style={{ ...style, "--design-radius-inset": `${inset}px` } as React.CSSProperties} />;
}
