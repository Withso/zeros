// ──────────────────────────────────────────────────────────
// Shared floating surface geometry
// ──────────────────────────────────────────────────────────
//
// Every floating surface (DropdownMenu, ContextMenu, Select, Command,
// Popover, HoverCard, Toast) shares one chrome so menus read as one system:
//
//   surface  12px corners (1.5 × --radius-lg), 4px inset, bg3 + border2
//   dividers 1px border2 hairline, full-bleed, 4px above and below
//   rows     28px (min-h-7), 8px gap, 8px sides, 8px corners, text-xs
//   icons    14px (size-3.5), fg2 unless a row colours them itself
//
// Rows are 8px inside a 4px inset on a 12px surface, so the corners stay
// parallel (inner radius = outer radius − inset). The 12px corner is derived
// from the radius scale instead of adding a fourth token; zeros-tokens.css
// documents the nesting rule.

import { SEPARATOR_RULE } from "@/renderer/shared/ui/primitives/separator";
export const MENU_SURFACE_RADIUS = "rounded-xl";

/** Inset between the surface edge and its rows, equal on every side. */
export const MENU_SURFACE_INSET = "p-1";

/** Full-bleed hairline between row groups with the same 4px gap as the inset. */
export const MENU_SEPARATOR = `${SEPARATOR_RULE.floating} -mx-1 my-1 h-px`;

/** Hover/selection fill on a row: the standard 8px radius-lg. */
export const MENU_ITEM_RADIUS = "rounded-lg";

/** The current choice in a menu whose trigger already names it: the
 * selected fill (a step above hover), no check. Radio rows mark it with
 * `data-state=checked`, Command rows with `data-current`. */
export const MENU_ITEM_CURRENT =
  "data-[state=checked]:bg-selected-bg data-[state=checked]:text-fg1 data-[state=checked]:[&_.text-fg3]:text-fg2 data-[current=true]:bg-selected-bg data-[current=true]:text-fg1 data-[current=true]:[&_.text-fg3]:text-fg2";

/** A row's box: 28px for one line, growing for a second. */
export const MENU_ITEM_BOX = "min-h-7 gap-2 px-2 py-1 text-xs leading-4.5";

/** Group label: 12px medium fg3 in every menu. */
export const MENU_LABEL = "text-fg3 px-2 pt-1.5 pb-1 text-3xxs leading-4 font-medium";

/** A destructive row: red-text text and icon, placed last. */
export const MENU_ITEM_DESTRUCTIVE =
  "text-red-text focus:text-red-text [&_svg]:text-red-text";

export const MENU_ITEM_ICON =
  "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 [&_svg:not([class*='text-'])]:text-fg2";
