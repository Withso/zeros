import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/renderer/shared/ui";

/** Scrolls what is too long, and ends softly where there is more. It takes its height from where it stands. off: something around it scrolls instead. */
export function SoftScroll({ children, off, className, contentClassName }: { children: ReactNode; off?: boolean; className?: string; contentClassName?: string }) {
  const viewport = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ above: false, below: false });
  const sync = useCallback(() => {
    const box = viewport.current;
    if (!box) return;
    const above = !off && box.scrollTop > 0.5, below = !off && box.scrollTop + box.clientHeight < box.scrollHeight - 0.5;
    setEdges((now) => (now.above === above && now.below === below ? now : { above, below }));
  }, [off]);
  useLayoutEffect(() => {
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    for (const element of [viewport.current, content.current]) if (element) observer.observe(element);
    return () => observer.disconnect();
  }, [sync]);
  return (
    <div ref={viewport} onScroll={sync} data-more-above={edges.above ? "" : undefined} data-more-below={edges.below ? "" : undefined}
      className={cn("min-w-0", !off && "zeros-soft-scroll min-h-0 overflow-y-auto overscroll-contain", className)}>
      <div ref={content} className={contentClassName}>{children}</div>
    </div>
  );
}
