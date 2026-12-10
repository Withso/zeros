import * as React from "react";

import { cn } from "@/renderer/shared/ui/cn";
import { Tooltip } from "./tooltip";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  /** Unavailable: shown at 50% and skipped by the arrows. */
  disabled?: boolean;
  /** Why it is unavailable, as the segment's tooltip. */
  disabledReason?: string;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  options: readonly SegmentedOption<T>[];
  onValueChange: (value: T) => void;
  /** Every group names what it chooses. */
  "aria-label": string;
  /** `compact` is 24px, `inline` 20px inside a 24px floating group. */
  size?: "compact" | "inline";
  /** The whole group is unavailable. */
  disabled?: boolean;
  className?: string;
}

const FOCUS = "outline-none focus-visible:ring-1 focus-visible:ring-accent";
const SEGMENT_SIZES = {
  compact: "h-6 rounded-sm px-2 text-xs leading-4.5",
  inline: "h-5 rounded-sm px-1.5 text-3xxs leading-4",
} as const;
const SEGMENT_ON = "bg-selected-bg text-fg1";
const SEGMENT_OFF = "text-fg2 hover:text-fg1";

/** One choice of a few, such as Off / Ask / Allow: a radiogroup whose chosen
 * segment fills with selected-bg. One tab stop; the arrows move and choose,
 * wrapping and skipping unavailable segments. */
export function SegmentedControl<T extends string>({
  value,
  options,
  onValueChange,
  "aria-label": ariaLabel,
  size = "compact",
  disabled = false,
  className,
}: SegmentedControlProps<T>) {
  const buttons = React.useRef<(HTMLButtonElement | null)[]>([]);
  const available = (index: number) => !options[index]?.disabled;
  const checkedIndex = options.findIndex((option) => option.value === value && !option.disabled);
  const tabStop = checkedIndex >= 0 ? checkedIndex : options.findIndex((_, index) => available(index));
  return (
    <div role="radiogroup" aria-label={ariaLabel} className={cn("flex gap-0.5", className)}>
      {options.map((option, index) => {
        const on = option.value === value;
        const segment = (
          <button
            key={option.value}
            ref={(element) => { buttons.current[index] = element; }}
            type="button"
            role="radio"
            aria-checked={on}
            // A disabled segment keeps pointer events so its reason can show.
            aria-disabled={option.disabled || undefined}
            tabIndex={index === tabStop ? 0 : -1}
            disabled={disabled}
            className={cn(
              FOCUS,
              SEGMENT_SIZES[size],
              "disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50",
              on ? SEGMENT_ON : SEGMENT_OFF,
            )}
            onClick={() => {
              if (!on && !option.disabled) onValueChange(option.value);
            }}
            onKeyDown={(event) => {
              const delta = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
                : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
              if (!delta) return;
              event.preventDefault();
              let next = index;
              for (let step = 0; step < options.length; step++) {
                next = (next + delta + options.length) % options.length;
                if (available(next)) break;
              }
              if (next === index || !available(next)) return;
              buttons.current[next]?.focus();
              onValueChange(options[next]!.value);
            }}
          >
            {option.label}
          </button>
        );
        return option.disabled && option.disabledReason ? (
          <Tooltip key={option.value} label={option.disabledReason}>{segment}</Tooltip>
        ) : segment;
      })}
    </div>
  );
}
