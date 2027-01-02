// The body of a finished ```mermaid block: the diagram drawn over its code,
// which stays in the page so find, copy, selecting and screen readers keep
// reading the block as code. A block that cannot be drawn is just its code.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { Code, Maximize2 } from "lucide-react";
import { useAppThemeRevision, useThemeVariant } from "../../../shared/theme/use-theme-variant";
import { cn } from "../../../shared/ui/cn";
import { Button, Dialog, DialogTrigger } from "../../../shared/ui/primitives";
import { liveColors, visualColors } from "../../../shared/visualize/colors";
import {
  diagramPicture,
  isDrawable,
  knownDiagram,
  prepareDiagram,
  subscribeDiagrams,
  wantDiagram,
  type Diagram,
  type DiagramLook,
} from "../../../shared/visualize/diagrams";
import { DiagramWindow } from "./diagram-window";
import { mayGrow, scrollerOf, watchReader } from "./reader-place";
import { BLOCK_RESIZED_EVENT } from "./use-text-reveal";

/** Within this many px of the view a block holds its picture in both looks. */
const NEAR = 1_000;
/** Within this many it is drawn, so that it has its height before it is seen:
 * some 25 diagrams, and almost two seconds of the fastest scrolling. */
export const REACH = 20_000;
/** Its tallest drawing in a message; Expand shows all of it. */
const HEIGHT_LIMIT = 520;
/** Its margins and the row of buttons: what the block is higher than its drawing. */
const AROUND = 32;
const BUTTONS = 41;
const RETRY_MS = 200;

const SHIPPED: Record<"dark" | "light", DiagramLook> = {
  dark: { key: "dark", variant: "dark" },
  light: { key: "light", variant: "light" },
};

export const isDiagram = (lang: string) => /^mermaid(\s|$)/i.test(lang);

/** The look on screen, and the one a theme switch would show. A colour theme
 * of the reader's own is only known for the look on screen. */
export function useLooks(): { look: DiagramLook; other?: DiagramLook } {
  const variant = useThemeVariant();
  const revision = useAppThemeRevision();
  return useMemo(() => {
    const root = document.documentElement;
    if (!visualColors.some((name) => root.style.getPropertyValue("--" + name)))
      return { look: SHIPPED[variant], other: SHIPPED[variant === "dark" ? "light" : "dark"] };
    const colors = liveColors(getComputedStyle(root));
    return { look: { key: variant + JSON.stringify(colors), variant, colors } };
    // The revision says when painted colours changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [variant, revision]);
}

/** How far it is from the view, or null beyond `reach` px. */
export function useDistance(target: RefObject<HTMLElement>, reach: number, needed = true): number | null {
  const [distance, setDistance] = useState<number | null>(null);
  useEffect(() => {
    if (!needed || !target.current) return;
    if (typeof IntersectionObserver === "undefined") {
      setDistance(0);
      return;
    }
    // rootMargin only widens the window; the chat is a scroller inside it.
    const margins: IntersectionObserverInit & { scrollMargin: string } = { rootMargin: `${reach}px`, scrollMargin: `${reach}px` };
    const observer = new IntersectionObserver((entries) => {
      const { isIntersecting, boundingClientRect: { top, bottom } } = entries.at(-1)!;
      setDistance(isIntersecting ? Math.max(0, top - window.innerHeight, -bottom) : null);
    }, margins);
    // Far away a turn is not laid out inside, so only the turn itself has a place.
    observer.observe(reach > NEAR && target.current.closest("[data-turn-key]") || target.current);
    return () => {
      observer.disconnect();
      setDistance(null);
    };
  }, [target, reach, needed]);
  return distance;
}

/** The drawing has another height than the code, so it waits for a press, for a
 * selection in the block, and for a live reply that shows only part of it. */
function mayChange(block: Element): boolean {
  if (document.documentElement.matches(":active")) return false;
  const selection = document.getSelection();
  if (selection && !selection.isCollapsed && (block.contains(selection.anchorNode) || block.contains(selection.focusNode))) return false;
  const reply = block.closest("[data-revealing]");
  if (!reply) return true;
  const end = reply.getBoundingClientRect().bottom;
  const { top, bottom } = block.getBoundingClientRect();
  return top >= end || bottom <= end + 1;
}

/** How high a block with this drawing is, `room` px wide. */
export function drawnHeight({ width, height }: Diagram, room: number): number {
  return Math.min(HEIGHT_LIMIT, height, (room - AROUND) * height / width) + AROUND + BUTTONS;
}

export function DiagramBlock({ code, writing, children }: { code: string; writing: boolean; children: ReactNode }) {
  const block = useRef<HTMLDivElement>(null);
  const finished = !writing && isDrawable(code);
  const near = useDistance(block, NEAR, finished);
  const ahead = useDistance(block, REACH, finished);
  const { look, other } = useLooks();
  // Null when it cannot be drawn, undefined until that is known.
  const drawable = useSyncExternalStore(subscribeDiagrams, () => finished ? knownDiagram(code) : null);
  const failed = useSyncExternalStore(subscribeDiagrams, () => diagramPicture(code, look) === null);
  const known = failed ? null : drawable;
  const [shown, setShown] = useState<{ code: string; diagram: Diagram } | null>(() => known ? { code, diagram: known } : null);
  const ready = useSyncExternalStore(subscribeDiagrams, () => shown ? diagramPicture(shown.code, look) ?? undefined : undefined);
  const [last, setLast] = useState<{ code: string; url: string } | null>(null);
  const [source, setSource] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const appeared = useRef(0);

  if (known === null && shown) setShown(null);
  // Held only near the view: far away, the picture's memory is given back.
  const latest = near !== null && shown && ready ? ready : null;
  if (latest && last?.url !== latest) setLast({ code: shown!.code, url: latest });
  else if (near === null && last) setLast(null);
  const picture = ready ?? (last && last.code === shown?.code ? last.url : undefined);

  useEffect(() => {
    appeared.current = performance.now();
    const scroller = block.current && scrollerOf(block.current);
    if (scroller) watchReader(scroller);
  }, [code]);

  useEffect(() => {
    if (near === null || !finished) return;
    const releases = [wantDiagram(code, look, near)];
    if (other) releases.push(wantDiagram(code, other, Infinity));
    return () => releases.forEach((release) => release());
  }, [near, finished, code, look, other]);

  useEffect(() => {
    if (ahead !== null && finished) return prepareDiagram(code, look, ahead);
  }, [ahead, finished, code, look]);

  // A wheel step can move the block between a timer and React's commit.
  // Measure in the layout effect so the drawing follows in the same paint.
  const [attempt, setAttempt] = useState(0);
  useLayoutEffect(() => {
    if (!known || shown?.code === code) return;
    const canShow = () => {
      const { current } = block;
      if (!current || !mayChange(current)) return false;
      const change = drawnHeight(known, current.clientWidth) - current.getBoundingClientRect().height;
      // An edited diagram moves the text as every edit does.
      return shown || mayGrow(current, change, appeared.current);
    };
    if (canShow()) {
      setShown({ code, diagram: known });
      return;
    }
    const timer = setInterval(() => {
      if (canShow()) setAttempt((count) => count + 1);
    }, RETRY_MS);
    return () => clearInterval(timer);
  }, [known, shown, code, attempt]);

  useLayoutEffect(() => {
    block.current?.dispatchEvent(new Event(BLOCK_RESIZED_EVENT, { bubbles: true }));
  }, [shown]);

  const { width = 0, height = 0, name = "" } = shown?.diagram ?? {};
  const showsCode = source || !picture;
  return (
    <Dialog open={expanded && !!shown} onOpenChange={setExpanded}>
      <div ref={block} data-diagram="" className={cn("group/diagram", shown && "bg-bg1")}>
        <div className={cn(shown && "relative")}>
          {shown && (
            // Covers the code. Hidden, it keeps its room and the code shows.
            <div data-diagram-picture="" className={cn("bg-bg1 relative z-1 p-4 select-none group-data-find-here/diagram:invisible", showsCode && "invisible")}>
              <div className="mx-auto max-w-full" style={{ width: Math.min(width, HEIGHT_LIMIT * width / height), aspectRatio: `${width} / ${height}` }}>
                {picture && <img src={picture} alt={name} draggable={false} className="block size-full" />}
              </div>
            </div>
          )}
          {/* Under the picture it must not scroll, or Tab would stop there. */}
          <div className={cn(shown && "bg-bg2 absolute inset-0", shown && (showsCode ? "overflow-auto" : "overflow-hidden *:overflow-hidden"))}>
            {children}
          </div>
        </div>
        {shown && (
          <div data-find-skip="" className="border-border1 flex items-center justify-end gap-1 border-t p-2 select-none">
            <Button variant="ghost" size="compact" aria-pressed={source} onClick={() => setSource(!source)}><Code />Source</Button>
            <DialogTrigger asChild>
              <Button variant="secondary" size="compact"><Maximize2 />Expand</Button>
            </DialogTrigger>
          </div>
        )}
      </div>
      {expanded && shown && <DiagramWindow diagram={shown.diagram} picture={picture}>{children}</DiagramWindow>}
    </Dialog>
  );
}
