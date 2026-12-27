/** On a server or skill row (a `settings` ListRow): the scope for CUSTOMIZE_ROW_QUIET_TEXT. */
export const CUSTOMIZE_ROW = "group/customize-row";

/** A row's quiet words. fg3 is too weak on the fill of a hovered or open row, so they lift to fg2 there. */
export const CUSTOMIZE_ROW_QUIET_TEXT =
  "text-fg3 group-hover/customize-row:text-fg2 group-data-selected/customize-row:text-fg2";
