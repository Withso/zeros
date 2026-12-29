import * as React from "react";

import { cn } from "@/renderer/shared/ui/cn";
import { ControlIcon } from "@/renderer/shared/ui/control-icons";
import { PullTrack, pullPast, pullRate, pullReach, type PullTrackProps } from "./pull-track";
import { SegmentedControl } from "./segmented-control";
import { Switch } from "./switch";

// One option per row, and the row is the control: 32px on bg2 with 6px
// corners, the name in fg2 at the start and the value in fg1 at the end, in
// the interface font with tabular figures. Used for a component's Options
// only; other panels keep their fields. In a small card (OptionRowLook
// "quiet") a row is 28px without a box, and its value alone has one.
const ROW =
  "relative flex h-8 w-full min-w-0 shrink-0 items-center justify-between gap-3 overflow-hidden rounded-md bg-bg2 py-0 pr-1.5 pl-2.5 text-left text-xs leading-4.5 text-fg1";
const FOCUS = "outline-none focus-visible:ring-1 focus-visible:ring-accent";
const LABEL = "relative shrink-0 truncate whitespace-nowrap text-fg2";
const VALUE = "relative inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap pr-1 text-fg1 tabular-nums";
const UNIT = "-ml-0.5 text-3xxs text-fg3";
const FIELD = "relative w-0 min-w-0 flex-1 border-0 bg-transparent p-0 pr-1 text-right text-xs leading-4.5 text-fg1 tabular-nums outline-none";

const QUIET_ROW = "group/option relative flex h-7 w-full min-w-0 shrink-0 items-center gap-2 pr-1 pl-2 text-left text-xs leading-4.5 text-fg1";
const QUIET_LABEL = "min-w-0 flex-1 truncate text-fg2";
const QUIET_BOX =
  "flex h-6 min-w-0 max-w-36 shrink-0 items-center justify-end gap-1.5 rounded-md bg-bg2 px-2 whitespace-nowrap tabular-nums transition-colors duration-fast ease-standard group-hover/option:bg-selected-bg";
/** A box whose press reaches over the whole row. */
const QUIET_TRIGGER = cn(QUIET_BOX, "text-fg1 after:absolute after:inset-0 disabled:opacity-50 data-[state=open]:bg-selected-bg");
const QUIET_INPUT = "field-sizing-content min-w-4 max-w-full border-0 bg-transparent p-0 text-right text-xs leading-4.5 text-fg1 tabular-nums outline-none disabled:opacity-50";
const QUIET_EDITING = "focus-within:bg-bg2 focus-within:ring-1 focus-within:ring-accent focus-within:ring-inset";

export type OptionRowLook = "boxed" | "quiet";
const LookContext = React.createContext<OptionRowLook>("boxed");
/** How the option rows inside look. */
export const OptionRowLookProvider = LookContext.Provider;
const useQuiet = () => React.useContext(LookContext) === "quiet";
/** The look of a quiet row's own trigger, such as a color's. */
export const OPTION_ROW_QUIET_TRIGGER = QUIET_TRIGGER;

/** An instance's value that differs from what it inherits: a dot at the
 * row's corner (its variant's value, else the default). */
function ChangedDot({ changed }: { changed?: boolean }) {
  const quiet = useQuiet();
  return changed ? (
    <i aria-hidden="true" data-option-changed="" className={cn("bg-accent-text absolute size-1 rounded-full", quiet ? "top-3 left-0.5" : "top-0.75 left-0.75")} />
  ) : null;
}

/** The start of a quiet row: its name, and an action beside the value. */
function QuietStart({ label, changed, action }: { label: string; changed?: boolean; action?: React.ReactNode }) {
  return (
    <>
      <ChangedDot changed={changed} />
      <span data-option-row-label="" className={QUIET_LABEL}>{label}</span>
      {action ? <span className="z-1 -mr-1 flex shrink-0 items-center">{action}</span> : null}
    </>
  );
}

interface RowProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "children"> {
  label: string;
  changed?: boolean;
  /** A small button beside the value, in the quiet look only. */
  action?: React.ReactNode;
  children?: React.ReactNode;
}

/** A row with its name and whatever value or control sits at its end. */
export const OptionRow = React.forwardRef<HTMLDivElement, RowProps>(function OptionRow({ label, changed, action, children, className, ...rest }, ref) {
  if (useQuiet()) {
    return (
      <div ref={ref} data-option-row="" {...rest} className={cn(QUIET_ROW, className)}>
        <QuietStart label={label} changed={changed} action={action} />
        <span data-option-row-value="" className="flex min-w-0 shrink-0 items-center gap-1.5 whitespace-nowrap">{children}</span>
      </div>
    );
  }
  return (
    <div ref={ref} data-option-row="" {...rest} className={cn(ROW, className)}>
      <ChangedDot changed={changed} />
      <span data-option-row-label="" className={LABEL}>{label}</span>
      <span data-option-row-value="" className={VALUE}>{children}</span>
    </div>
  );
});

function stepped(value: number, min: number, max: number, step: number | undefined): number {
  // Whole numbers unless the option says otherwise; steps count from min.
  const unit = step && step > 0 ? step : 1;
  const snapped = Math.round((value - min) / unit) * unit + min;
  const decimals = (String(unit).split(".")[1] ?? "").length;
  return Math.min(max, Math.max(min, Number(snapped.toFixed(decimals))));
}

const formatted = (value: number) => String(value);

/** A value typed in place: Enter or leaving commits, Escape restores. */
function useTypedValue(value: string, onCommit: (text: string) => void, onDone?: () => void) {
  const [text, setText] = React.useState(value);
  const done = React.useRef(false);
  const typing = React.useRef(false);
  // A new value arriving while something is typed here leaves the typing alone.
  React.useEffect(() => { if (!typing.current) setText(value); }, [value]);
  return {
    value: text,
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
      typing.current = event.target.value !== value;
      setText(event.target.value);
    },
    onFocus: () => { done.current = false; },
    onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Enter") {
        event.preventDefault();
        done.current = true;
        typing.current = false;
        if (text !== value) onCommit(text);
        onDone?.();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        done.current = true;
        typing.current = false;
        setText(value);
        onDone?.();
      }
    },
    onBlur: () => {
      if (!done.current && text !== value) onCommit(text);
      done.current = false;
      typing.current = false;
      onDone?.();
    },
  };
}

interface RangeProps {
  label: string;
  /** Its accessible name, where the label alone says too little. */
  name?: string;
  value: number;
  min: number;
  max: number;
  /** The quiet look only: the ends are the slider's, and typing or stepping
   * may go past them. */
  openEnded?: boolean;
  step?: number;
  unit?: string;
  disabled?: boolean;
  changed?: boolean;
  action?: React.ReactNode;
  /** While dragged, with each new value. */
  onPreview?: (value: number) => void;
  /** A drag or a typed value that ended without writing (Escape). */
  onCancel?: () => void;
  onCommit: (value: number) => void;
}

/** What a key makes of a ranged value: the arrows step (Shift by ten), Page
 * by ten, Home and End go to the ends. */
function rangeKey(event: React.KeyboardEvent, value: number, { min, max, step }: { min: number; max: number; step?: number }): number | null {
  const unit = step && step > 0 ? step : 1;
  const by = event.shiftKey ? unit * 10 : unit;
  switch (event.key) {
    case "ArrowRight": case "ArrowUp": return value + by;
    case "ArrowLeft": case "ArrowDown": return value - by;
    case "PageUp": return value + unit * 10;
    case "PageDown": return value - unit * 10;
    case "Home": return min;
    case "End": return max;
    default: return null;
  }
}

/** A typed number, or null for anything else. */
const typedNumber = (text: string): number | null => {
  const number = Number(text.trim());
  return text.trim() !== "" && Number.isFinite(number) ? number : null;
};

/** A number with a range. The row is its slider: always in the panel, in the
 * quiet look only while the value is pulled. */
export function OptionRangeRow(props: RangeProps) {
  return useQuiet() ? <PulledRangeRow {...props} /> : <FilledRangeRow {...props} />;
}

/** The quiet look: pull anywhere on the row and it becomes a slider whose grip
 * stays under the hand; a press alone types. Shift goes in tens, Option ten
 * times as fine, Escape puts the value back. */
function PulledRangeRow({ label, name = label, value, min, max, openEnded = false, step, unit, disabled = false, changed, action, onPreview, onCancel, onCommit }: RangeProps) {
  const [shown, setShown] = React.useState(value);
  const [editing, setEditing] = React.useState(false);
  const [track, setTrack] = React.useState<PullTrackProps | null>(null);
  const letGo = React.useRef<(() => void) | null>(null);
  const cancel = React.useRef(onCancel);
  cancel.current = onCancel;
  React.useEffect(() => { if (!letGo.current) setShown(value); }, [value]);
  React.useEffect(() => () => {
    if (!letGo.current) return;
    letGo.current();
    cancel.current?.();
  }, []);
  const commit = (next: number) => {
    const kept = openEnded ? Number(next.toFixed(3)) : stepped(next, min, max, step);
    setShown(kept);
    onCommit(kept);
  };
  const typed = useTypedValue(formatted(value), (text) => {
    const number = typedNumber(text);
    if (number !== null) commit(number);
  }, () => setEditing(false));

  const pull = (event: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || editing || event.button !== 0 || event.ctrlKey || (event.target as Element).closest("button")) return;
    event.preventDefault();
    letGo.current?.();
    const row = event.currentTarget, pointer = event.pointerId, began = event.clientX;
    const range = { min, max, rate: pullRate(row.clientWidth, min, max) };
    let before = 0, at = value, next = value, moved = false;
    const move = (point: PointerEvent) => {
      if (point.pointerId !== pointer) return;
      if (!moved) {
        if (Math.abs(point.clientX - began) < 3) return;
        moved = true;
      }
      const reach = pullReach(point.clientX - began);
      at += (reach - before) * (point.altKey ? 0.1 : 1) * range.rate;
      before = reach;
      const back = Math.abs(at - value) < range.rate / 100;
      const reached = back ? value : stepped(at, min, max, point.shiftKey ? (step && step > 0 ? step : 1) * 10 : step);
      setTrack({ from: value, value: reached, min, max, past: pullPast(at, range) });
      if (reached === next) return;
      next = reached;
      setShown(next);
      onPreview?.(next);
    };
    const end = (kept: boolean) => {
      letGo.current?.();
      if (!moved) {
        if (kept) setEditing(true);
        return;
      }
      setTrack((current) => current && { ...current, past: 0, leaving: true });
      if (kept && next !== value) return onCommit(next);
      setShown(value);
      onCancel?.();
    };
    const up = (point: PointerEvent) => { if (point.pointerId === pointer) { move(point); end(true); } };
    const lost = () => end(false);
    const key = (press: KeyboardEvent) => {
      if (press.key !== "Escape") return;
      press.preventDefault();
      press.stopImmediatePropagation();
      end(false);
    };
    row.setPointerCapture?.(pointer);
    row.addEventListener("pointermove", move);
    row.addEventListener("pointerup", up);
    row.addEventListener("pointercancel", lost);
    row.addEventListener("lostpointercapture", lost);
    window.addEventListener("blur", lost);
    window.addEventListener("keydown", key, true);
    letGo.current = () => {
      letGo.current = null;
      row.removeEventListener("pointermove", move);
      row.removeEventListener("pointerup", up);
      row.removeEventListener("pointercancel", lost);
      row.removeEventListener("lostpointercapture", lost);
      window.removeEventListener("blur", lost);
      window.removeEventListener("keydown", key, true);
      if (row.hasPointerCapture?.(pointer)) row.releasePointerCapture(pointer);
    };
  };
  const pulled = track !== null && !track.leaving;

  return (
    <div
      data-option-row=""
      data-option-pulled={pulled ? "" : undefined}
      className={cn(QUIET_ROW, "touch-none select-none", disabled ? "opacity-50" : !editing && "cursor-ew-resize")}
      onPointerDown={pull}
    >
      {track ? <PullTrack {...track} onGone={() => setTrack(null)} /> : null}
      <ChangedDot changed={changed} />
      <span data-option-row-label="" className={cn(QUIET_LABEL, "relative", pulled && "text-fg1")}>
        <span data-pull-name="">{label}</span>
      </span>
      {action ? <span className={cn("z-1 -mr-1 flex shrink-0 items-center", pulled && "invisible")}>{action}</span> : null}
      {editing ? (
        <span className={cn(QUIET_BOX, QUIET_EDITING, "min-w-12")}>
          <input
            autoFocus
            aria-label={name}
            inputMode="decimal"
            className={QUIET_INPUT}
            {...typed}
            onFocus={(event) => { typed.onFocus(); event.currentTarget.select(); }}
          />
        </span>
      ) : (
        <span
          role="slider"
          tabIndex={disabled ? -1 : 0}
          aria-label={name}
          aria-valuemin={min}
          aria-valuemax={max}
          aria-valuenow={shown}
          aria-valuetext={unit ? `${shown} ${unit}` : String(shown)}
          aria-disabled={disabled || undefined}
          data-option-row-value=""
          data-pull-value=""
          className={cn(QUIET_BOX, FOCUS, "relative min-w-12 gap-0.5 focus-visible:ring-inset", pulled && "bg-transparent group-hover/option:bg-transparent")}
          onKeyDown={(event) => {
            if (disabled) return;
            if (event.key === "Enter") {
              event.preventDefault();
              setEditing(true);
              return;
            }
            const next = rangeKey(event, shown, { min, max, step });
            if (next === null) return;
            event.preventDefault();
            commit(next);
          }}
        >
          {shown}
          {unit && unit !== "px" ? <span className="text-fg3">{unit}</span> : null}
        </span>
      )}
    </div>
  );
}

/** The boxed look: the fill shows the value; drag anywhere on the row, a
 * handle marks the edge on hover, click the value to type it. */
function FilledRangeRow({ label, value, min, max, step, unit, disabled = false, changed, onPreview, onCancel, onCommit }: RangeProps) {
  const [shown, setShown] = React.useState(value);
  const [editing, setEditing] = React.useState(false);
  const drag = React.useRef<{ x: number; moved: boolean; id: number | undefined } | null>(null);
  const cancelled = React.useRef(false);
  const rowRef = React.useRef<HTMLDivElement | null>(null);
  React.useEffect(() => {
    if (!drag.current) setShown(value);
  }, [value]);
  const span = max - min || 1;
  const fill = `${Math.round(((shown - min) / span) * 100)}%`;
  const at = (clientX: number) => {
    const box = rowRef.current!.getBoundingClientRect();
    return stepped(min + ((clientX - box.left) / Math.max(1, box.width)) * span, min, max, step);
  };
  const commit = (next: number) => {
    const clamped = stepped(next, min, max, step);
    setShown(clamped);
    onCommit(clamped);
  };
  const typed = useTypedValue(formatted(value), (text) => {
    const number = typedNumber(text);
    if (number !== null) commit(number);
  }, () => setEditing(false));

  return (
    <div
      ref={rowRef}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={shown}
      aria-valuetext={unit ? `${shown} ${unit}` : String(shown)}
      aria-disabled={disabled || undefined}
      data-option-row=""
      className={cn(ROW, FOCUS, "group/option touch-none select-none", disabled ? "opacity-50" : "cursor-ew-resize")}
      onKeyDown={(event) => {
        if (disabled || editing) return;
        if (event.key === "Escape" && drag.current) {
          event.preventDefault();
          event.stopPropagation();
          drag.current = null;
          cancelled.current = true;
          setShown(value);
          onCancel?.();
          return;
        }
        const next = rangeKey(event, shown, { min, max, step });
        if (event.key === "Enter") {
          event.preventDefault();
          setEditing(true);
          return;
        }
        if (next === null) return;
        event.preventDefault();
        commit(next);
      }}
      onPointerDown={(event) => {
        if (disabled || editing || event.button !== 0) return;
        cancelled.current = false;
        drag.current = { x: event.clientX, moved: false, id: event.pointerId };
        if (event.pointerId !== undefined) event.currentTarget.setPointerCapture?.(event.pointerId);
      }}
      onPointerMove={(event) => {
        const current = drag.current;
        if (!current) return;
        if (!current.moved && Math.abs(event.clientX - current.x) <= 2) return;
        current.moved = true;
        const next = at(event.clientX);
        if (next === shown) return;
        setShown(next);
        onPreview?.(next);
      }}
      onPointerUp={(event) => {
        const current = drag.current;
        drag.current = null;
        if (!current || !current.moved || cancelled.current) return;
        const next = at(event.clientX);
        setShown(next);
        if (next === value) onCancel?.();
        else onCommit(next);
      }}
      onPointerCancel={() => {
        if (!drag.current) return;
        drag.current = null;
        setShown(value);
        onCancel?.();
      }}
    >
      <i aria-hidden="true" data-option-row-fill="" className="bg-selected-bg absolute inset-y-0 left-0" style={{ width: fill }} />
      <ChangedDot changed={changed} />
      <b
        aria-hidden="true"
        className="bg-fg3 absolute inset-y-2.25 -ml-1.5 hidden w-0.5 rounded-full group-hover/option:block"
        style={{ left: fill }}
      />
      <span data-option-row-label="" className={LABEL}>{label}</span>
      {editing ? (
        <input
          autoFocus
          aria-label={label}
          inputMode="decimal"
          className={FIELD}
          {...typed}
          onPointerDown={(event) => event.stopPropagation()}
        />
      ) : (
        <span
          data-option-row-value=""
          className={cn(VALUE, !disabled && "cursor-text")}
          onClick={() => {
            if (!disabled && !drag.current) setEditing(true);
          }}
        >
          {shown}
          {unit ? <span className={UNIT}>{unit}</span> : null}
        </span>
      )}
    </div>
  );
}

/** A number without a range: a field typed in place, arrows step. */
export function OptionNumberRow({ label, value, step, unit, disabled = false, changed, action, onCommit }: {
  label: string; value: number; step?: number; unit?: string; disabled?: boolean; changed?: boolean; action?: React.ReactNode; onCommit: (value: number) => void;
}) {
  const typed = useTypedValue(formatted(value), (text) => {
    const number = typedNumber(text);
    if (number !== null) onCommit(number);
  });
  const field = {
    "aria-label": label,
    inputMode: "decimal" as const,
    disabled,
    ...typed,
    onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        const by = (step && step > 0 ? step : 1) * (event.shiftKey ? 10 : 1);
        onCommit(value + (event.key === "ArrowUp" ? by : -by));
        return;
      }
      typed.onKeyDown(event);
    },
  };
  if (useQuiet()) {
    return (
      <QuietFieldRow label={label} changed={changed} action={action} field={field}>
        {unit && unit !== "px" ? <span className="text-fg3 -ml-1">{unit}</span> : null}
      </QuietFieldRow>
    );
  }
  return (
    <div data-option-row="" className={ROW}>
      <ChangedDot changed={changed} />
      <span data-option-row-label="" className={LABEL}>{label}</span>
      <input className={cn(FIELD, unit && "pr-0.5", "disabled:opacity-50")} {...field} />
      {unit ? <span className="text-fg3 relative -ml-2.5 shrink-0 pr-1 text-3xxs">{unit}</span> : null}
    </div>
  );
}

/** A quiet row typed in place: a press anywhere on it takes the value. */
function QuietFieldRow({ label, changed, action, field, children }: {
  label: string; changed?: boolean; action?: React.ReactNode; field: React.ComponentProps<"input"> & { onFocus: () => void }; children?: React.ReactNode;
}) {
  return (
    <label data-option-row="" className={cn(QUIET_ROW, "cursor-text")}>
      <QuietStart label={label} changed={changed} action={action} />
      <span className={cn(QUIET_BOX, QUIET_EDITING, "min-w-12")}>
        <input className={QUIET_INPUT} {...field} onFocus={(event) => { field.onFocus(); event.currentTarget.select(); }} />
        {children}
      </span>
    </label>
  );
}

/** On or off: the app's switch at the row's end. */
export function OptionSwitchRow({ label, value, disabled = false, changed, action, onCommit }: {
  label: string; value: boolean; disabled?: boolean; changed?: boolean; action?: React.ReactNode; onCommit: (value: boolean) => void;
}) {
  return (
    <OptionRow label={label} changed={changed} action={action}>
      <Switch aria-label={label} checked={value} disabled={disabled} onCheckedChange={(checked) => onCommit(checked)} />
    </OptionRow>
  );
}

/** Up to three choices sit in the row; more belong in a menu. */
export function OptionSegmentedRow<T extends string>({ label, value, choices, disabled = false, changed, onCommit }: {
  label: string; value: T; choices: readonly { value: T; label: string }[]; disabled?: boolean; changed?: boolean; onCommit: (value: T) => void;
}) {
  return (
    <div data-option-row="" className={ROW}>
      <ChangedDot changed={changed} />
      <span data-option-row-label="" className={LABEL}>{label}</span>
      <SegmentedControl aria-label={label} value={value} options={choices} disabled={disabled} onValueChange={onCommit} className="relative" />
    </div>
  );
}

/** A row that opens something (a menu, a picker): its value and a chevron. */
export const OptionButtonRow = React.forwardRef<HTMLButtonElement, React.ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string; chevron?: boolean; changed?: boolean; action?: React.ReactNode;
}>(
  function OptionButtonRow({ label, chevron = true, changed, action, className, children, type = "button", ...rest }, ref) {
    if (useQuiet()) {
      return (
        <div data-option-row="" className={QUIET_ROW}>
          <QuietStart label={label} changed={changed} action={action} />
          <button ref={ref} type={type} {...rest} data-option-row-value=""
            className={cn(QUIET_TRIGGER, FOCUS, "focus-visible:ring-inset", className)}>
            <span className="truncate">{children}</span>
            {chevron ? <ControlIcon name="chevron-down" aria-hidden="true" className="text-fg3 size-3.5 shrink-0" /> : null}
          </button>
        </div>
      );
    }
    return (
      <button ref={ref} type={type} data-option-row="" {...rest} className={cn(ROW, FOCUS, "hover:bg-bg2-hover disabled:opacity-50", className)}>
        <ChangedDot changed={changed} />
        <span data-option-row-label="" className={LABEL}>{label}</span>
        <span data-option-row-value="" className={cn(VALUE, "[&_svg]:text-fg3 [&_svg]:size-3.5")}>
          {children}
          {chevron ? <ControlIcon name="chevron-down" aria-hidden="true" /> : null}
        </span>
      </button>
    );
  },
);

/** Text typed in place, right aligned. */
export function OptionTextRow({ label, value, disabled = false, changed, action, onCommit }: {
  label: string; value: string; disabled?: boolean; changed?: boolean; action?: React.ReactNode; onCommit: (value: string) => void;
}) {
  const typed = useTypedValue(value, onCommit);
  if (useQuiet()) return <QuietFieldRow label={label} changed={changed} action={action} field={{ "aria-label": label, disabled, ...typed }} />;
  return (
    <div data-option-row="" className={ROW}>
      <ChangedDot changed={changed} />
      <span data-option-row-label="" className={LABEL}>{label}</span>
      <input aria-label={label} disabled={disabled} className={cn(FIELD, "disabled:opacity-50")} {...typed} />
    </div>
  );
}

/** Options the agent grouped: a heading that folds them. */
export function OptionGroupHeading({ label, expanded, onToggle }: { label: string; expanded: boolean; onToggle: () => void }) {
  const quiet = useQuiet();
  return (
    <button
      type="button"
      aria-expanded={expanded}
      data-option-group=""
      className={cn(FOCUS, "text-fg1 mt-1.5 flex h-7 w-full items-center justify-between text-left text-xs leading-4.5 font-medium [&_svg]:text-fg3 [&_svg]:size-3",
        quiet ? "rounded-md pr-3 pl-2" : "rounded-sm pr-1 pl-0.5")}
      onClick={onToggle}
    >
      <span className="truncate">{label}</span>
      {expanded ? <ControlIcon name="chevron-up" aria-hidden="true" /> : <ControlIcon name="chevron-down" aria-hidden="true" />}
    </button>
  );
}

/** A row that only does something, such as asking the agent. */
export function OptionActionRow({ className, children, type = "button", ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  const quiet = useQuiet();
  return (
    <button
      type={type}
      data-option-row=""
      {...rest}
      className={quiet
        ? cn(FOCUS, "text-fg2 hover:text-fg1 hover:bg-bg2 flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 text-left text-xs leading-4.5 transition-colors duration-fast ease-standard disabled:opacity-50 [&_svg]:size-3.5", className)
        : cn(ROW, FOCUS, "text-fg2 hover:text-fg1 hover:bg-bg2-hover justify-center gap-1.5 disabled:opacity-50 [&_svg]:size-3.5", className)}
    >
      {children}
    </button>
  );
}

/** A new name typed in place: Enter submits it, and a refusal shows under the
 * row; Escape, or leaving it empty, cancels. */
export function OptionEntryRow({ label, inputLabel, placeholder, onSubmit, onCancel }: {
  label: string; inputLabel: string; placeholder?: string;
  /** Null when accepted, else why not. */
  onSubmit: (text: string) => string | null;
  onCancel: () => void;
}) {
  const [text, setText] = React.useState("");
  const [problem, setProblem] = React.useState<string | null>(null);
  const quiet = useQuiet();
  const input = (
    <input
      autoFocus
      aria-label={inputLabel}
      aria-invalid={problem ? true : undefined}
      placeholder={placeholder}
      value={text}
      className={cn(quiet ? QUIET_INPUT : FIELD, "placeholder:text-fg3")}
      onChange={(event) => {
        setText(event.target.value);
        setProblem(null);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          setProblem(onSubmit(text));
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
      onBlur={() => {
        if (!text.trim()) onCancel();
      }}
    />
  );
  return (
    <div className="flex flex-col gap-1">
      <div data-option-row="" className={quiet ? QUIET_ROW : ROW}>
        <span data-option-row-label="" className={quiet ? QUIET_LABEL : LABEL}>{label}</span>
        {quiet ? <span className={cn(QUIET_BOX, QUIET_EDITING, "min-w-12")}>{input}</span> : input}
      </div>
      {problem ? <p role="alert" className="text-red-text px-0.5 text-3xxs leading-4">{problem}</p> : null}
    </div>
  );
}
