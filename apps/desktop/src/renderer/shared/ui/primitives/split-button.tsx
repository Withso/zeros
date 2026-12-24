import * as React from "react";

import { cn } from "@/renderer/shared/ui/cn";
import { ControlIcon } from "@/renderer/shared/ui/control-icons";
import { ZerosSpinner } from "@/renderer/shared/ui/loading/zeros-spinner";
import { DropdownMenu, DropdownMenuTrigger } from "./dropdown-menu";
import { Tooltip } from "./tooltip";

// Two bordered halves with no clipping shell, so each half draws Button's own
// outer focus ring. The halves overlap by their 1px border; the hovered, open
// or focused half rises above its neighbour so its whole border shows.
const HALF =
  "relative inline-flex items-center justify-center border border-transparent whitespace-nowrap text-xs leading-4.5 font-medium outline-none transition-colors duration-fast ease-out focus-visible:z-2 focus-visible:border-accent disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-busy:cursor-progress [&_svg]:pointer-events-none [&_svg]:shrink-0";

const SIZE = {
  default: {
    action: "py-1 [&_svg:not([class*='size-'])]:size-3.5",
    chevron: "p-1 [&_svg]:size-3.5",
  },
  compact: {
    action: "py-0.5 [&_svg:not([class*='size-'])]:size-3",
    chevron: "px-1 py-0.5 [&_svg]:size-3",
  },
} as const;

const VARIANT = {
  secondary: {
    action:
      "border-border3 text-fg1 enabled:hover:z-1 enabled:hover:border-border4 enabled:hover:bg-selected-bg",
    chevron:
      "-ml-px border-border3 text-fg3 enabled:hover:z-1 enabled:hover:border-border4 enabled:hover:bg-selected-bg enabled:hover:text-fg2 data-[state=open]:z-1 data-[state=open]:border-border4 data-[state=open]:bg-selected-bg data-[state=open]:text-fg2",
  },
  // The divider is the label colour at 15% over the half's own fill, so it
  // follows the fill on hover and open.
  primary: {
    action:
      "border-r-0 border-primary-button-bg bg-primary-button-bg text-primary-button-fg enabled:hover:opacity-90 focus-visible:-mr-px focus-visible:border-r",
    chevron:
      "border-primary-button-bg border-l-primary-button-fg/15 bg-primary-button-bg text-primary-button-fg enabled:hover:opacity-90 data-[state=open]:opacity-90 focus-visible:border-l-accent",
  },
  // Merge when it can run: the PR status green, with the primary variant's
  // divider. A merge that can't run is the secondary outline.
  merge: {
    action:
      "border-r-0 border-green-text bg-green-text text-[var(--pr-status-merge-fg)] enabled:hover:opacity-90 focus-visible:-mr-px focus-visible:border-r",
    chevron:
      "border-green-text border-l-[color-mix(in_srgb,var(--pr-status-merge-fg)_20%,transparent)] bg-green-text text-[var(--pr-status-merge-fg)] enabled:hover:opacity-90 data-[state=open]:opacity-90 focus-visible:border-l-accent",
  },
  // A mode's own send action on its accent row (Annotate's Send): the filled
  // accent button, deeper on hover. White edge for focus, since the accent
  // focus edge would vanish into the fill.
  accent: {
    action:
      "border-r-0 border-accent-button-bg bg-accent-button-bg text-accent-fg enabled:hover:border-accent-button-hover enabled:hover:bg-accent-button-hover focus-visible:-mr-px focus-visible:border-r focus-visible:border-accent-fg",
    chevron:
      "border-accent-button-bg border-l-accent-fg/15 bg-accent-button-bg text-accent-fg enabled:hover:border-accent-button-hover enabled:hover:border-l-accent-fg/15 enabled:hover:bg-accent-button-hover data-[state=open]:bg-accent-button-hover focus-visible:border-accent-fg",
  },
} as const;

export type SplitButtonVariant = keyof typeof VARIANT;
export type SplitButtonSize = keyof typeof SIZE;

/** Class names for a split button's shell and halves, for callers that need
 * their own segment markup (a Tooltip around the action, a busy state). */
export function splitButtonClasses(
  variant: SplitButtonVariant = "secondary",
  size: SplitButtonSize = "default",
) {
  return {
    shell: "inline-flex w-fit shrink-0 items-stretch",
    action: cn(
      HALF,
      "min-w-0 flex-1 gap-1 rounded-l-md px-1.5 [&>[data-zeros-loader]+svg]:hidden",
      SIZE[size].action,
      VARIANT[variant].action,
    ),
    chevron: cn(HALF, "rounded-r-md", SIZE[size].chevron, VARIANT[variant].chevron),
  };
}

export interface SplitButtonProps {
  /** The action's label (and optional leading icon). */
  children: React.ReactNode;
  onClick: () => void;
  /** Accessible name of the menu segment. */
  menuLabel: string;
  /** A `DropdownMenuContent` with the related choices. */
  menu: React.ReactNode;
  variant?: SplitButtonVariant;
  size?: SplitButtonSize;
  disabled?: boolean;
  /** Why neither half can run now: both stay in place, dimmed, with it as their tooltip. */
  disabledReason?: string | null;
  /** Defaults to `disabled`. */
  menuDisabled?: boolean;
  /** Busy: the spinner takes the action icon's place and the menu waits. */
  loading?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}

/** An action with a menu of related choices beside it: "Attach simulator │ ▾".
 * Primary is for a view's single main action; secondary matches the
 * dropdown trigger chrome. */
export function SplitButton({
  children,
  onClick,
  menuLabel,
  menu,
  variant = "secondary",
  size = "default",
  disabled = false,
  disabledReason,
  menuDisabled = disabled,
  loading = false,
  open,
  onOpenChange,
  className,
}: SplitButtonProps) {
  const classes = splitButtonClasses(variant, size);
  if (disabledReason) return (
    <div data-slot="split-button" className={cn(classes.shell, className)}>
      <Tooltip label={disabledReason}><button type="button" className={classes.action} aria-disabled>{children}</button></Tooltip>
      <Tooltip label={disabledReason}><button type="button" className={classes.chevron} aria-disabled aria-label={menuLabel}><ControlIcon name="chevron-down" aria-hidden /></button></Tooltip>
    </div>
  );
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <div data-slot="split-button" className={cn(classes.shell, className)}>
        <button
          type="button"
          className={classes.action}
          disabled={disabled || loading}
          aria-busy={loading || undefined}
          onClick={onClick}
        >
          {loading ? (
            <ZerosSpinner
              size={size === "compact" ? 16 : 18}
              tone={variant === "primary" || variant === "accent" ? "inverted" : variant === "merge" ? "inherit" : "default"}
              label="Working"
            />
          ) : null}
          {children}
        </button>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={classes.chevron}
            disabled={menuDisabled || loading}
            aria-label={menuLabel}
          >
            <ControlIcon name="chevron-down" aria-hidden />
          </button>
        </DropdownMenuTrigger>
      </div>
      {menu}
    </DropdownMenu>
  );
}
