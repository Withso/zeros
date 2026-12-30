// A diagram on its own, large, inside its block's Dialog.

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Code, Minus, Plus } from "lucide-react";
import type { Diagram } from "../../../shared/visualize/diagrams";
import { Button, DialogCloseButton, DialogContent, DialogTitle, IconButton } from "../../../shared/ui/primitives";

const STEP = 0.25;
const SMALLEST = 0.25;
const LARGEST = 4;
/** It opens as large as fits, but never smaller than its text's own size. */
const OPENS_AT_MOST = 1.5;

interface DiagramWindowProps {
  diagram: Diagram;
  picture: string | undefined;
  children: ReactNode;
}

export function DiagramWindow(props: DiagramWindowProps) {
  return (
    <DialogContent className="flex max-h-190 max-w-240 flex-col overflow-hidden" style={{ width: "94vw", height: "84vh" }} aria-describedby={undefined}>
      <Contents {...props} />
    </DialogContent>
  );
}

/** Mounts with the dialog's own page part, so it can measure its room. */
function Contents({ diagram: { width, height, name }, picture, children }: DiagramWindowProps) {
  const [zoom, setZoom] = useState(1);
  const [source, setSource] = useState(false);
  const view = useRef<HTMLDivElement>(null);
  /** The point of the drawing in the middle of the view, 0 to 1 each way. */
  const middle = useRef({ x: 0.5, y: 0 });

  useLayoutEffect(() => {
    const { clientWidth, clientHeight } = view.current!;
    const { paddingLeft, paddingTop } = getComputedStyle(view.current!.firstElementChild!);
    const fits = Math.min((clientWidth - 2 * parseFloat(paddingLeft)) / width, (clientHeight - 2 * parseFloat(paddingTop)) / height);
    setZoom(Math.min(OPENS_AT_MOST, Math.max(1, Math.floor(fits * 100) / 100)) || 1);
  }, [width, height]);

  useLayoutEffect(() => {
    const { current } = view;
    if (!current) return;
    current.scrollLeft = middle.current.x * current.scrollWidth - current.clientWidth / 2;
    current.scrollTop = middle.current.y * current.scrollHeight - current.clientHeight / 2;
  }, [zoom]);

  const change = (next: number) => {
    const { scrollLeft, scrollTop, clientWidth, clientHeight, scrollWidth, scrollHeight } = view.current!;
    middle.current = { x: (scrollLeft + clientWidth / 2) / scrollWidth, y: (scrollTop + clientHeight / 2) / scrollHeight };
    setZoom(Math.min(LARGEST, Math.max(SMALLEST, next)));
  };

  return (
    <>
      <DialogTitle className="sr-only">{name}</DialogTitle>
      <div className="border-border1 flex shrink-0 items-center justify-between border-b px-4 py-2">
        <div className="-ml-1.5 flex items-center gap-1">
          <IconButton size="compact" label="Zoom out" disabled={source || zoom <= SMALLEST}
            onClick={() => change((Math.ceil(zoom / STEP) - 1) * STEP)}><Minus /></IconButton>
          <span className="text-fg2 w-10 text-center text-xs leading-4.5 tabular-nums" aria-live="polite">{Math.round(zoom * 100)}%</span>
          <IconButton size="compact" label="Zoom in" disabled={source || zoom >= LARGEST}
            onClick={() => change((Math.floor(zoom / STEP) + 1) * STEP)}><Plus /></IconButton>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="compact" aria-pressed={source} onClick={() => setSource(!source)}><Code />Source</Button>
          <DialogCloseButton />
        </div>
      </div>
      <div ref={view} className="min-h-0 flex-1 overflow-auto">
        {source ? <div className="select-text">{children}</div> : (
          <div className="flex min-h-full w-fit min-w-full p-5">
            {picture && <img src={picture} alt={name} draggable={false} className="m-auto block max-w-none shrink-0" style={{ width: width * zoom, height: height * zoom }} />}
          </div>
        )}
      </div>
    </>
  );
}
