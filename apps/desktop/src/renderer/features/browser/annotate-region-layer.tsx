// Regions over the page (iframe-viewport CSS px): the box a drag is drawing,
// each region on this page with its drawings, and the pictures a note shows
// for its regions. With no tool on a region moves under an open hand (closed
// while it moves); with a tool on, a drag inside it draws in red (A11).

import * as React from "react";

import { cn } from "@/renderer/shared/ui/cn";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/renderer/shared/ui/primitives/hover-card";

import type { AnnotateRect } from "./annotate-model";
import { annotatePillClasses } from "./annotate-pill-classes";
import {
  ANNOTATE_MARK_WIDTH,
  appendPenPoint,
  clampPoint,
  clampRegionToViewport,
  markPath,
  penMark,
  regionViewportRect,
  shapeMark,
  type AnnotateMark,
  type AnnotatePoint,
  type AnnotateTool,
} from "./annotate-region";
import { useRegionMedia } from "./annotate-region-media";
import type { AnnotateLiveRegion, AnnotateSession } from "./use-annotate-session";

/** A press that moves less than this is a click, not a move. */
const MOVE_SLOP = 3;
const SIZE_LABEL_ROOM = 24;

type Interaction =
  | { type: "move"; pointerId: number; start: AnnotatePoint; origin: AnnotateRect; delta: AnnotatePoint; moved: boolean }
  | { type: "draw"; pointerId: number; tool: AnnotateTool; start: AnnotatePoint; end: AnnotatePoint; points: number[]; square: boolean };

function MarksSvg({
  marks,
  draft,
  width,
  height,
}: {
  marks: readonly AnnotateMark[];
  draft: AnnotateMark | null;
  width: number;
  height: number;
}) {
  return (
    <svg
      aria-hidden="true"
      width={width}
      height={height}
      className="text-annotate-7 pointer-events-none absolute inset-0"
      fill="none"
      stroke="currentColor"
      strokeWidth={ANNOTATE_MARK_WIDTH}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {marks.map((mark, index) => (
        <path key={index} d={markPath(mark)} />
      ))}
      {draft ? <path d={markPath(draft)} /> : null}
    </svg>
  );
}

function draftMark(interaction: Extract<Interaction, { type: "draw" }>): AnnotateMark | null {
  if (interaction.tool === "pen") {
    return interaction.points.length >= 4 ? { kind: "pen", points: interaction.points } : null;
  }
  return shapeMark(interaction.tool, interaction.start, interaction.end, interaction.square);
}

function LiveRegion({
  region,
  scroll,
  viewport,
  session,
}: {
  region: AnnotateLiveRegion;
  scroll: AnnotatePoint;
  viewport: { width: number; height: number };
  session: AnnotateSession;
}) {
  const media = useRegionMedia(region.id);
  const [interaction, setInteraction] = React.useState<Interaction | null>(null);
  const interactionRef = React.useRef(interaction);
  interactionRef.current = interaction;
  const boxRef = React.useRef<HTMLDivElement>(null);
  const classes = annotatePillClasses(region.colorIndex).region;
  const tool = session.tool;
  const held = session.spaceHeld;

  const at = regionViewportRect(region.rect, scroll);
  const shown =
    interaction?.type === "move"
      ? clampRegionToViewport(
          {
            ...interaction.origin,
            x: interaction.origin.x + interaction.delta.x,
            y: interaction.origin.y + interaction.delta.y,
          },
          viewport,
        )
      : at;

  // Esc during a move or a stroke drops it, before Annotate's own Esc.
  React.useEffect(() => {
    if (!interaction) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (interactionRef.current?.type === "move") session.cancelRegionMove();
      setInteraction(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [interaction, session]);

  /** Region px from a pointer event. The page may be shown scaled (device
   * frame, picture in picture), so screen px are divided back. */
  const localPoint = (event: React.PointerEvent): AnnotatePoint => {
    const node = boxRef.current;
    if (!node) return { x: 0, y: 0 };
    const bounds = node.getBoundingClientRect();
    const scale = node.offsetWidth > 0 ? bounds.width / node.offsetWidth : 1;
    return {
      x: (event.clientX - bounds.left) / (scale || 1),
      y: (event.clientY - bounds.top) / (scale || 1),
    };
  };
  const size = { width: region.rect.width, height: region.rect.height };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || held || interactionRef.current) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const point = clampPoint(localPoint(event), size);
    if (tool) {
      setInteraction({
        type: "draw",
        pointerId: event.pointerId,
        tool,
        start: point,
        end: point,
        points: [point.x, point.y],
        square: event.shiftKey,
      });
      return;
    }
    setInteraction({
      type: "move",
      pointerId: event.pointerId,
      start: { x: event.clientX, y: event.clientY },
      origin: at,
      delta: { x: 0, y: 0 },
      moved: false,
    });
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const current = interactionRef.current;
    if (!current || current.pointerId !== event.pointerId) return;
    if (current.type === "draw") {
      const point = clampPoint(localPoint(event), size);
      setInteraction({
        ...current,
        end: point,
        square: event.shiftKey,
        points: current.tool === "pen" ? appendPenPoint(current.points, point) : current.points,
      });
      return;
    }
    const node = boxRef.current;
    const bounds = node?.getBoundingClientRect();
    const scale = node && node.offsetWidth > 0 && bounds ? bounds.width / node.offsetWidth : 1;
    const delta = {
      x: (event.clientX - current.start.x) / (scale || 1),
      y: (event.clientY - current.start.y) / (scale || 1),
    };
    const moved = current.moved || Math.hypot(delta.x, delta.y) >= MOVE_SLOP;
    if (moved && !current.moved) session.startRegionMove(region.id);
    setInteraction({ ...current, delta, moved });
  };

  const finish = (event: React.PointerEvent<HTMLDivElement>, commit: boolean) => {
    const current = interactionRef.current;
    if (!current || current.pointerId !== event.pointerId) return;
    setInteraction(null);
    if (current.type === "draw") {
      if (!commit) return;
      const mark = current.tool === "pen" ? penMark(current.points) : draftMark(current);
      if (mark) session.addMark(region.id, mark);
      return;
    }
    if (!current.moved) return;
    if (!commit) {
      session.cancelRegionMove();
      return;
    }
    session.moveRegion(region.id, shown);
  };

  const lit = session.litRegionId === region.id;
  const moving = interaction?.type === "move" && interaction.moved;
  const draft = interaction?.type === "draw" ? draftMark(interaction) : null;
  return (
    <>
      {moving ? (
        <div
          aria-hidden="true"
          className={cn("pointer-events-none absolute box-border border-2 border-dashed", classes.ghost)}
          style={{ left: at.x, top: at.y, width: at.width, height: at.height }}
        />
      ) : null}
      <div
        ref={boxRef}
        data-annotate-region={region.id}
        aria-hidden="true"
        className={cn(
          "absolute overflow-hidden select-none",
          held ? "pointer-events-none opacity-35" : "pointer-events-auto",
          tool ? "cursor-crosshair" : interaction?.type === "move" ? "cursor-grabbing" : "cursor-grab",
          lit && classes.lit,
          moving && "shadow-[var(--shadow-dropdown)]",
        )}
        style={{ left: shown.x, top: shown.y, width: shown.width, height: shown.height }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(event) => finish(event, true)}
        onPointerCancel={(event) => finish(event, false)}
      >
        <MarksSvg
          marks={media?.marks ?? []}
          draft={draft}
          width={region.rect.width}
          height={region.rect.height}
        />
        <div className={cn("pointer-events-none absolute inset-0 border-2", classes.border)} />
      </div>
    </>
  );
}

const SIZE_LABEL = "bg-bg2-hover border-border2 text-fg1 rounded-sm border px-1.5 font-mono text-2xxs leading-4 whitespace-nowrap tabular-nums shadow-[var(--shadow-dropdown)]";
const SIZE_LOOK = [
  "background-color", "border-color", "border-style", "border-width", "border-radius", "box-shadow", "color",
  "font-family", "font-size", "font-variant-numeric", "font-weight", "line-height", "padding", "white-space",
];

/** How a drag's size looks, for a page that lies over this layer: its picker paints the box of a drag itself. */
export function regionSizeLook(): Record<string, string> {
  const label = document.body.appendChild(document.createElement("span"));
  label.className = SIZE_LABEL;
  const style = getComputedStyle(label);
  const look = Object.fromEntries(SIZE_LOOK.map((name) => [name, style.getPropertyValue(name)]));
  label.remove();
  return look;
}

function DraftBox({
  rect,
  colorIndex,
  viewport,
}: {
  rect: AnnotateRect;
  colorIndex: number;
  viewport: { width: number; height: number };
}) {
  const classes = annotatePillClasses(colorIndex).region;
  // The size sits under the box's corner, or inside it at the page's foot.
  const inside = rect.y + rect.height + SIZE_LABEL_ROOM > viewport.height;
  return (
    <div
      data-annotate-region-draft=""
      aria-hidden="true"
      className={cn("pointer-events-none absolute box-border border-2 border-dashed", classes.draft)}
      style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
    >
      <span
        className={cn(
          SIZE_LABEL,
          "absolute right-0",
          inside ? "bottom-1" : "top-full mt-1",
        )}
      >
        {Math.round(rect.width)} × {Math.round(rect.height)}
      </span>
    </div>
  );
}

/** Every region on this page and the box of a drag in progress. */
export function AnnotateRegionLayer({
  session,
  viewport,
}: {
  session: AnnotateSession;
  viewport: { width: number; height: number };
}) {
  const scroll = React.useSyncExternalStore(session.pageScroll.subscribe, session.pageScroll.get);
  const draft = React.useSyncExternalStore(session.regionDrag.subscribe, session.regionDrag.get);
  if (session.regions.length === 0 && !draft) return null;
  return (
    <div data-annotate-regions="" className="pointer-events-none absolute inset-0 overflow-hidden">
      {session.regions.map((region) => (
        <LiveRegion
          key={region.id}
          region={region}
          scroll={scroll}
          viewport={viewport}
          session={session}
        />
      ))}
      {draft ? <DraftBox rect={draft.rect} colorIndex={draft.colorIndex} viewport={viewport} /> : null}
    </div>
  );
}

/** A region's picture with its drawings, cropped like the screenshot. */
function RegionPicture({
  snapshot,
  box,
  marks,
  fit,
  strokeWidth,
}: {
  snapshot: string;
  box: AnnotateRect | undefined;
  marks: readonly AnnotateMark[];
  fit: "cover" | "contain";
  strokeWidth: number;
}) {
  return (
    <>
      <img
        src={snapshot}
        alt=""
        draggable={false}
        className={cn("absolute inset-0 size-full", fit === "cover" ? "object-cover" : "object-contain")}
      />
      {box && marks.length > 0 ? (
        <svg
          aria-hidden="true"
          className="text-annotate-7 pointer-events-none absolute inset-0 size-full"
          viewBox={`${box.x} ${box.y} ${box.width} ${box.height}`}
          preserveAspectRatio={fit === "cover" ? "xMidYMid slice" : "xMidYMid meet"}
          fill="none"
          stroke="currentColor"
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {marks.map((mark, index) => (
            <path key={index} d={markPath(mark)} vectorEffect="non-scaling-stroke" />
          ))}
        </svg>
      ) : null}
    </>
  );
}

/** The snapshot before a Region pill in the note. Hovering it shows it
 * larger; a region still being captured holds its place; one whose picture
 * is gone (after a restart) shows none. */
export function AnnotateRegionThumb({ itemId }: { itemId: string }) {
  const media = useRegionMedia(itemId);
  if (!media?.snapshot) {
    return media?.capturing ? (
      <span aria-hidden="true" className="bg-fg1/5 mr-1 inline-block h-7 w-11 rounded-md align-middle" />
    ) : null;
  }
  const aspect =
    media.box && media.box.height > 0 ? media.box.width / media.box.height : 1;
  return (
    <HoverCard openDelay={150} closeDelay={80}>
      <HoverCardTrigger asChild>
        <span
          data-annotate-region-thumb=""
          className="border-border2 bg-bg1 relative mr-1 inline-block h-7 w-11 overflow-hidden rounded-md border align-middle"
        >
          <RegionPicture
            snapshot={media.snapshot}
            box={media.box}
            marks={media.marks}
            fit="cover"
            strokeWidth={1.5}
          />
        </span>
      </HoverCardTrigger>
      <HoverCardContent size="sm" side="top" className="p-1.5">
        <span
          className="bg-bg1 relative block max-h-60 w-full overflow-hidden rounded-md"
          style={{ aspectRatio: aspect }}
        >
          <RegionPicture
            snapshot={media.snapshot}
            box={media.box}
            marks={media.marks}
            fit="contain"
            strokeWidth={2}
          />
        </span>
      </HoverCardContent>
    </HoverCard>
  );
}
