import { type CSSProperties, useLayoutEffect, useRef } from "react";
import type { RemotePageMark } from "../../../../shared/remote-pages";
import { cn } from "../../shared/ui/cn";

/** The picture that stands in a page's place. `still`: a press on it is one on the page. */
export function RemotePageStillPicture({ picture, still }: { picture: ImageBitmap; still: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    Object.assign(canvas, { width: picture.width, height: picture.height });
    canvas.getContext("2d")?.drawImage(picture, 0, 0);
  }, [picture]);
  return <canvas ref={ref} data-browser-page-picture="" aria-hidden="true" className={cn("absolute inset-0 size-full", still && "cursor-crosshair")} />;
}

/** What Annotate's picker marks in the page, over the picture that stands in its place. The picker says how each one looks, so
 * nothing here has a look of its own, and nothing of the app reaches into it. */
export function RemotePageMarks({ marks }: { marks: readonly RemotePageMark[] }) {
  return (
    <div data-browser-page-marks="" aria-hidden="true" style={{ all: "initial", display: "block", position: "absolute", inset: 0, overflow: "hidden", isolation: "isolate", pointerEvents: "none" }}>
      {marks.map(({ box, look, text }, index) => (
        <div key={index} style={{ ...(look as CSSProperties), position: "absolute", boxSizing: "border-box", left: box.x, top: box.y, width: box.width, height: box.height }}>{text}</div>
      ))}
    </div>
  );
}
