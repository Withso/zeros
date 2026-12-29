// ──────────────────────────────────────────────────────────
// Checkbox — the painted tri-state box
// ──────────────────────────────────────────────────────────
//
// A real `<input type="checkbox">`, visually hidden, with the box painted
// beside it. Keeping the input rather than painting a `<div role="checkbox">`
// is what keeps keyboard focus, form semantics and the space bar working for
// free; `sr-only` (not `hidden`) is what keeps it in the accessibility tree.
//
// Tri-state because a control that stands for a GROUP has three answers, not
// two — all of them, some of them, none of them. `indeterminate` is a DOM
// property with no HTML attribute, so it is assigned to the node: the dash
// glyph alone would leave a screen reader announcing "not checked", which is
// the one thing the mixed state exists to deny.
//
// Without `label` this paints a box and nothing else, so it composes into a
// tree row, a settings row or a menu item (wrap it in a `<label>` or pass
// `aria-label`). With `label` it is the whole choice row: the 13/18 label, an
// optional 12px hint, and the row as the click target.
// ──────────────────────────────────────────────────────────

import * as React from "react";
import { useEffect, useRef } from "react";

import { cn } from "@/renderer/shared/ui/cn";
import { ControlIcon } from "@/renderer/shared/ui/control-icons";

/** `"indeterminate"` = some but not all of what this box stands for. Matches
 *  the Radix convention so a future move onto `@radix-ui/react-checkbox` is a
 *  swap rather than a rewrite of every caller. */
export type CheckedState = boolean | "indeterminate";

export interface CheckboxProps {
  checked: CheckedState;
  onChange: () => void;
  disabled?: boolean;
  /** Accessible name. Omit only when an enclosing `<label>` or `label`
   *  supplies the text. */
  "aria-label"?: string;
  /** Renders the choice row around the box. */
  label?: React.ReactNode;
  hint?: React.ReactNode;
  className?: string;
}

/** 16px box (the Radio's size): border4, fg3 on hover, the accent with a
 *  white mark when on. Keyboard focus is a 1px accent line one pixel off the
 *  box, so it still shows around the accent fill. */
const BOX =
  "peer-focus-visible:outline-accent grid size-4 shrink-0 place-items-center rounded-sm border transition-[background-color,border-color] duration-fast ease-out peer-focus-visible:outline-1 peer-focus-visible:outline-offset-1";

/** The painted box alone, for a row that is itself the choice and says so
 * (`role="option"` or a menu row, with `aria-checked`). Everything else takes
 * the real Checkbox. */
export function CheckboxMark({ checked, className }: { checked: CheckedState; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        BOX,
        checked === false
          ? "border-border4 hover:border-fg3 group-hover/choice:border-fg3"
          : "bg-accent border-accent text-accent-fg",
        className,
      )}
    >
      {checked === true && <ControlIcon name="check" className="text-accent-fg size-3" strokeWidth={2.5} />}
      {checked === "indeterminate" && <ControlIcon name="minus" className="text-accent-fg size-3" strokeWidth={2.5} />}
    </span>
  );
}

export function Checkbox({
  checked,
  onChange,
  disabled = false,
  "aria-label": ariaLabel,
  label,
  hint,
  className,
}: CheckboxProps) {
  // The real input, held only so `indeterminate` can be written to it — there
  // is no JSX attribute for that property.
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = checked === "indeterminate";
  }, [checked]);
  const box = (
    <>
      <input
        ref={ref}
        type="checkbox"
        className="peer sr-only"
        aria-label={ariaLabel}
        aria-checked={checked === "indeterminate" ? "mixed" : undefined}
        checked={checked === true}
        disabled={disabled}
        onChange={onChange}
      />
      {/* A row dims as a whole, so its box does not dim twice. */}
      <CheckboxMark checked={checked} className={label === undefined ? cn(disabled && "opacity-50", className) : undefined} />
    </>
  );
  if (label === undefined) return box;
  return (
    <label
      className={cn(
        "group/choice text-fg1 inline-flex min-w-0 cursor-pointer items-start gap-2 text-left text-xs leading-4.5 [&>span[aria-hidden]]:mt-px",
        disabled && "pointer-events-none opacity-50",
        className,
      )}
    >
      {box}
      <span className="flex min-w-0 flex-col gap-0.5">
        <span>{label}</span>
        {hint ? <span className="text-fg3 text-3xxs leading-4">{hint}</span> : null}
      </span>
    </label>
  );
}
