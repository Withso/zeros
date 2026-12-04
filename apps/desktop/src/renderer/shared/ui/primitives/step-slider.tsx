import { useRef } from "react";
import { cn } from "../cn";

export function StepSlider({ id, label, stops, value, onChange }: {
  id: string;
  label: string;
  stops: readonly string[];
  value: number;
  onChange: (index: number) => void;
}) {
  const press = useRef<{ x: number; dragged: boolean } | null>(null);
  const max = stops.length - 1;
  function selectStop(index: number) {
    const stop = Math.max(0, Math.min(max, index));
    if (stop !== value) onChange(stop);
  }
  return (
    <button
      id={id} type="button" role="slider" aria-label={label} aria-valuemin={0} aria-valuemax={max}
      aria-valuenow={value} aria-valuetext={stops[value]}
      className={cn("focus-visible:outline-accent relative inline-flex h-5 shrink-0 touch-none cursor-pointer items-center justify-between rounded-full border px-px focus-visible:outline-1 focus-visible:outline-offset-1",
        stops.length === 3 ? "w-12" : "w-8",
        value ? "border-transparent bg-(--switch-on-bg)" : "border-border4 bg-border3 hover:border-fg3")}
      onKeyDown={event => {
        press.current = null;
        const next = {
          ArrowLeft: value - 1, ArrowDown: value - 1, ArrowRight: value + 1, ArrowUp: value + 1,
          Home: 0, PageDown: 0, End: max, PageUp: max,
        }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        selectStop(next);
      }}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return;
        press.current = { x: event.clientX, dragged: false };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        const start = press.current;
        if (!event.isPrimary || !start || (!start.dragged && Math.abs(event.clientX - start.x) < 3)) return;
        start.dragged = true;
        const box = event.currentTarget.getBoundingClientRect();
        const stop = Math.round((event.clientX - box.left - box.height / 2) / (box.width - box.height) * max);
        selectStop(stop);
      }}
      onPointerUp={event => {
        if (!event.isPrimary || event.button !== 0) return;
        const start = press.current;
        press.current = null;
        if (start && !start.dragged) onChange((value + 1) % stops.length);
      }}
      onPointerCancel={() => { press.current = null; }}
      onLostPointerCapture={() => { press.current = null; }}
      onClick={event => {
        // Direct pointers finish on pointerup. Label, keyboard and assistive
        // activations deliver clicks without a physical pointer on the slider.
        const click = event.nativeEvent;
        if (click.detail && "pointerId" in click && Number(click.pointerId) >= 0) return;
        onChange((value + 1) % stops.length);
      }}
    >
      {stops.map((stop, i) => (
        <span key={stop} aria-hidden="true" className={cn("flex h-4 flex-1 items-center justify-center", i === value && "relative")}>
          {i === value ? <span className="absolute size-4 rounded-full bg-(--switch-thumb) shadow-(--switch-thumb-shadow)" />
            : stops.length === 3 && <span className="bg-fg2 size-1 rounded-full" />}
        </span>
      ))}
    </button>
  );
}
