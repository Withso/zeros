import { useLayoutEffect, useRef, useState } from "react";
import { Tooltip } from "@/renderer/shared/ui/primitives/tooltip";

/**
 * A path in at most three lines. It wraps between its folders, or anywhere if one alone is too long. If it needs more,
 * its first folders give way to "…/", so the file name stays whole; the whole path then shows on hover. Only a name
 * that alone is longer than three lines is cut, at its end.
 */
export function WholeNamePath({ path }: { path: string }) {
  const box = useRef<HTMLSpanElement>(null), [left, setLeft] = useState(0);
  const parts = path.split("/"), folders = parts.slice(0, -1);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    const [dots, ...spans] = [...node.children] as HTMLElement[];
    // Written straight to the page: the right lines are there before anything is painted, also while a pane is resized.
    const fits = (count: number) => {
      dots!.hidden = count === 0;
      spans.forEach((span, index) => { span.hidden = index < count; });
      return node.scrollHeight <= node.clientHeight + 1;
    };
    const measure = () => {
      let low = 0, high = spans.length;
      if (!fits(0)) {
        low = 1;
        while (low < high) {
          const middle = (low + high) >> 1;
          if (fits(middle)) high = middle; else low = middle + 1;
        }
        fits(Math.min(low, spans.length));
      }
      setLeft(Math.min(low, spans.length));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    let width = node.clientWidth;
    const observer = new ResizeObserver(() => {
      if (!node.clientWidth || node.clientWidth === width) return;
      width = node.clientWidth;
      measure();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [path]);
  const short = left > 0;
  return (
    <>
      {short && <span className="sr-only select-none">{path}</span>}
      <Tooltip label={path} disabled={!short} className="wrap-anywhere">
        <span ref={box} aria-hidden={short || undefined} className="line-clamp-3 wrap-anywhere">
          <span hidden={!short}>…/</span>
          {folders.map((folder, index) => <span key={index} hidden={index < left}>{folder}/<wbr /></span>)}
          {parts.at(-1)}
        </span>
      </Tooltip>
    </>
  );
}
