import { useLayoutEffect, useState, type RefObject } from "react";

/** The element's border-box width, or null before it is measured. Resizes
 * are batched to one update per animation frame. `enabled: false` stops
 * observing (a hidden retained surface measures nothing) and keeps the last
 * width. */
export function useElementWidth(
  ref: RefObject<HTMLElement | null>,
  { enabled = true }: { enabled?: boolean } = {},
): number | null {
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!enabled || !element) return;
    // Measured before paint, so the first frame already has the right mode.
    // offsetWidth is the layout border box the observer reports, unlike the
    // bounding rect, which a transform (such as an entering scale) changes.
    setWidth(element.offsetWidth);
    if (typeof ResizeObserver === "undefined") return;
    let frame: number | null = null;
    let latest: number | null = null;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      latest = Math.round(entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width);
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (latest !== null) setWidth(latest);
      });
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [ref, enabled]);
  return width;
}
