import * as React from "react";

import { cn } from "@/renderer/shared/ui/cn";

/** Where the grip stands at the lowest value, and the row's own end padding. */
const START = 8;
const END = 4;
/** How far past an end the hand still counts, and how far the track gives. */
const PAST = 40;
const GIVE = 7;

/** The value one pixel of the hand is worth, so the grip stays under it. */
export function pullRate(rowWidth: number, min: number, max: number): number {
  return (max - min) / Math.max(1, rowWidth - END - START);
}

/** The value under the hand after `travel` pixels, kept near the range: past
 * an end it counts a little further, which `pullPast` shows as give. */
export function pullTo(at: number, travel: number, { rate, min, max }: { rate: number; min: number; max: number }): number {
  return Math.min(max + PAST * rate, Math.max(min - PAST * rate, at + travel * rate));
}

/** Pixels past an end, signed; 0 inside the range. */
export function pullPast(at: number, { rate, min, max }: { rate: number; min: number; max: number }): number {
  return at > max ? (at - max) / rate : at < min ? (at - min) / rate : 0;
}

export interface PullTrackProps {
  /** The value when the pull began, marked with a small line. */
  from: number;
  value: number;
  min: number;
  max: number;
  /** Pixels past an end (pullPast). */
  past?: number;
  /** The hand is up: the track fades and reports when it is gone. */
  leaving?: boolean;
  onGone?: () => void;
}

/** A row as a slider, only while its value is pulled. It lies behind the
 * row's name (`data-pull-name`) and value (`data-pull-value`), which keep their
 * places; the row is positioned and at least as high as its values. */
export function PullTrack({ from, value, min, max, past = 0, leaving = false, onGone }: PullTrackProps) {
  const ref = React.useRef<HTMLSpanElement | null>(null);
  const [room, setRoom] = React.useState({ width: 0, name: 0, value: 0 });
  const gone = React.useRef(onGone);
  gone.current = onGone;
  React.useLayoutEffect(() => {
    const track = ref.current;
    const row = track?.parentElement;
    if (!track || !row) return;
    const box = track.getBoundingClientRect();
    const name = row.querySelector("[data-pull-name]")?.getBoundingClientRect();
    const number = row.querySelector("[data-pull-value]")?.getBoundingClientRect();
    setRoom({ width: box.width, name: name ? name.right - box.left : 0, value: number ? number.left - box.left : box.width });
  }, []);
  React.useEffect(() => {
    // Without motion nothing fades, and no animation would report its end.
    if (leaving && (getComputedStyle(ref.current!).animationName || "none") === "none") gone.current?.();
  }, [leaving]);

  const { width } = room;
  const span = max - min || 1;
  const x = (at: number) => START + Math.min(1, Math.max(0, (at - min) / span)) * (width - START);
  const end = x(value);
  const zero = min < 0 ? x(0) : 0;
  const started = x(from) - START / 2;
  const free = (at: number) => at > room.name + 6 && at < room.value - 6;
  const give = Math.sign(past) * GIVE * (1 - Math.exp(-Math.abs(past) / 22));
  return (
    <span
      ref={ref}
      aria-hidden="true"
      data-pull-track={leaving ? "leaving" : ""}
      className={cn(
        "bg-bg2 pointer-events-none absolute inset-y-px left-0 right-1 overflow-hidden rounded-md motion-reduce:animate-none",
        leaving ? "animate-out fade-out-0 fill-mode-forwards duration-base ease-standard transition-transform" : "animate-in fade-in-0 duration-fast ease-standard",
      )}
      style={give && !leaving && width
        ? { transform: `scaleX(${1 + Math.abs(give) / width})`, transformOrigin: give < 0 ? "100% 50%" : "0 50%" }
        : undefined}
      onAnimationEnd={() => { if (leaving) gone.current?.(); }}
    >
      <i
        data-pull-fill=""
        className="bg-accent-bg absolute inset-0"
        style={{ clipPath: `inset(0 ${width - Math.max(end, zero)}px 0 ${Math.min(end, zero)}px round 6px)` }}
      />
      {free(started) ? <b className="bg-fg3 absolute inset-y-2 left-0 w-0.5 rounded-full" style={{ transform: `translateX(${started - 1}px)` }} /> : null}
      <b
        data-pull-grip=""
        className={cn("bg-accent-text absolute inset-y-1 left-0 w-0.75 rounded-full transition-opacity duration-fast ease-standard", end > 14 && !free(end - 5) && "opacity-0")}
        style={{ transform: `translateX(${end - 6}px)` }}
      />
    </span>
  );
}
