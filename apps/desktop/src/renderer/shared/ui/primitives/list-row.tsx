import * as React from "react";

import { cn } from "@/renderer/shared/ui/cn";

export interface ListRowProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  /** `panel`: a full-width row flush with an inspector panel's edges, in the
   * panel's 11px type; `aria-pressed` fills it with `selected-bg`. `settings`:
   * a navigable settings-card row that keeps the card's row height and hovers
   * on the card's raised surface. `card`: a 44px row in a bordered list card
   * on the canvas (the Browser's server list); the card draws the hairlines
   * between rows and clips the hover fill to its corners. */
  variant?: "inline" | "panel" | "settings" | "card";
  /** Panel rows only: `md` is the panel's 28px line with 12px lead, `sm` the
   * same 28px row inside a group (P7), with 6px sides and 4px corners. */
  size?: "md" | "sm";
  /** Settings rows only: the row whose detail is open beside the list keeps
   * the selected fill. */
  selected?: boolean;
}

const LIST_ROW_FOCUS =
  "hover:bg-bg1-hover focus-visible:inset-ring focus-visible:inset-ring-accent text-left transition-colors duration-fast ease-out focus-visible:outline-none";

const LIST_ROW_SHAPES = {
  inline: "-ml-2 flex min-h-7 w-fit max-w-full items-center gap-2 rounded-md px-2 py-1",
  panel:
    "flex w-full min-w-0 items-center py-0 text-3xxs leading-4 aria-pressed:bg-selected-bg aria-pressed:text-fg1 aria-pressed:hover:bg-selected-bg",
  // The card pads each row; the negative margins give the fill room without moving the text.
  settings: "-mx-2 -my-1.5 flex min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-bg1-raised-hover data-selected:bg-selected-bg data-selected:hover:bg-selected-bg",
  card: "flex h-11 w-full min-w-0 items-center gap-2.5 pr-2.5 pl-3 text-xs leading-4.5",
} as const;

const PANEL_ROW_SIZES = {
  md: "h-7 min-h-7 gap-1 rounded-none pr-2 pl-3",
  sm: "h-7 min-h-0 gap-2 rounded-sm px-1.5",
} as const;

/** Compact tool disclosure/hover row: 28px, a bg1-hover hover (the canvas's
 * own hover token) and the keyboard ring, drawn as an inset edge plus the
 * halo so focus never moves the row's content off the feed's columns. Expanded adds no fill; only the
 * caller's chevron turns, so a transcript with every row open stays plain.
 * Disclosure state and keyboard behavior belong to the caller; this
 * primitive adds no state or event handlers. */
const ListRow = React.forwardRef<HTMLButtonElement, ListRowProps>(
  ({ type = "button", variant = "inline", size = "md", selected, className, ...props }, ref) => (
    <button
      data-selected={selected || undefined}
      {...props}
      ref={ref}
      type={type}
      className={cn(
        LIST_ROW_FOCUS,
        LIST_ROW_SHAPES[variant],
        variant === "panel" && PANEL_ROW_SIZES[size],
        className,
      )}
    />
  ),
);
ListRow.displayName = "ListRow";

/** Turns a ListRow into the disclosure inside a ListRowGroup: just its icon
 * and name, with the group drawing the row around it. It drops the 28px
 * minimum too, so the group is 28px like a plain ListRow, not 36. It may
 * shrink so a narrow lane can truncate the name once the targets beside it
 * are at their own minimum. */
const LIST_ROW_IN_GROUP =
  "m-0 min-h-0 min-w-0 rounded-none p-0 hover:bg-transparent focus-visible:inset-ring-0 focus-visible:ring-0";

/** The keyboard ring a row draws while the `data-list-row-disclosure` inside it has focus. */
const LIST_ROW_GROUP_FOCUS =
  "has-[[data-list-row-disclosure]:focus-visible]:inset-ring has-[[data-list-row-disclosure]:focus-visible]:inset-ring-accent";

export interface ListRowGroupProps extends React.HTMLAttributes<HTMLDivElement> {
  /** The row opens and closes: it then hovers, rings while its disclosure
   * has keyboard focus, and a click on its gaps calls `onToggle`. */
  interactive?: boolean;
  onToggle?: () => void;
}

/** A ListRow whose targets (file and link pills) sit beside its disclosure
 * button. It is the same 28px row with 8px sides and 6px corners, so it hovers
 * and focuses like a plain ListRow. The disclosure is a ListRow with
 * `data-list-row-disclosure` and `LIST_ROW_IN_GROUP`; a click outside any
 * link or button toggles, and the targets keep their own clicks. */
const ListRowGroup = React.forwardRef<HTMLDivElement, ListRowGroupProps>(
  ({ interactive = true, onToggle, className, onClick, ...props }, ref) => (
    <div
      {...props}
      ref={ref}
      className={cn(
        "-ml-2 flex min-h-7 w-fit max-w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 transition-colors duration-fast ease-out",
        interactive && "hover:bg-bg1-hover cursor-pointer",
        interactive && LIST_ROW_GROUP_FOCUS,
        className,
      )}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || !interactive) return;
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest("a, button, input, [role='button']")) return;
        onToggle?.();
      }}
    />
  ),
);
ListRowGroup.displayName = "ListRowGroup";

export { LIST_ROW_GROUP_FOCUS, LIST_ROW_IN_GROUP, ListRow, ListRowGroup };
