import type { ComponentProps, ReactNode } from "react";
import { Button, cn } from "@/renderer/shared/ui";
import { Surface } from "@/renderer/shared/ui/layout/surface";
import { MENU_ITEM_BOX, MENU_ITEM_RADIUS, MENU_SURFACE_INSET, MENU_SURFACE_RADIUS } from "@/renderer/shared/ui/menu-surface";
import { POINT } from "./act";

/**
 * A menu is a plain card with rows, and its parts are kept apart by room, never
 * by a line. That is what the app's own menus already are. Only where one part
 * stands apart does its content get these classes (DropdownMenuContent,
 * PopoverContent): then <Inside> holds the card and <Below> that part, as in the
 * menu of models.
 */
export const MENU_APART = "flex flex-col overflow-visible bg-bg1 px-1 pt-1 pb-0 [--surface-hover:var(--bg1-hover)]";
/** Between two parts of one card. */
export const MENU_ROOM = "mt-2";

/** The inner card of a menu in which one part stands apart. */
export const Inside = ({ className, ...props }: ComponentProps<"div">) => (
  <Surface kind="floating" data-menu-card="" className={cn("border-border2 flex min-h-0 min-w-0 flex-col rounded-lg border", className)} {...props} />
);
/** The part that stands apart, below that card. */
export const Below = ({ className, ...props }: ComponentProps<"div">) => (
  <div data-menu-below="" className={cn("text-fg3 text-3xxs flex h-8.5 shrink-0 items-center gap-2 leading-4", className)} {...props} />
);
/** The button in it. Its words start where those of the inner card start, or below the names of its rows when it has a sign too. */
export const BelowButton = ({ sign, short, className, children, ...props }: {
  /** 12px, in a short one 14. */
  sign?: ReactNode;
  /** Only as wide as its words, such as "Edit" beside another one. */
  short?: boolean;
} & ComponentProps<typeof Button>) => (
  <Button type="button" variant="ghost" size="compact" className={cn("text-fg2 rounded-lg", short ? "gap-1.5 px-2" : "w-full justify-start gap-2 px-3", POINT, className)} {...props}>
    {sign && <span aria-hidden="true" className={cn("flex shrink-0 items-center justify-center", short ? "size-3.5" : "size-4")}>{sign}</span>}
    {children}
  </Button>
);

/** A card that floats and isn't one of the app's menus. list: a plain card with rows. Without it: the small card of a pill, with one Inner in it. */
export const Menu = ({ list, className, ...props }: { list?: boolean } & ComponentProps<"div">) => (
  <Surface kind={list ? "floating" : "frame"} className={cn("border-border2 flex min-w-0 flex-col border shadow-(--shadow-dropdown)", MENU_SURFACE_RADIUS, MENU_SURFACE_INSET, className)} {...props} />
);
/** Its name, 28px high. quiet: it only names the list. */
export const MenuHead = ({ end, quiet, className, children, ...props }: { /** At the right. */ end?: ReactNode; quiet?: boolean } & ComponentProps<"div">) => (
  <div className={cn("flex min-h-7 min-w-0 items-center gap-2 px-2 py-1 text-xs leading-4.5", quiet ? "text-fg3" : "text-fg1", className)} {...props}>
    {children}
    {end && <span className="text-fg2 ml-auto shrink-0">{end}</span>}
  </div>
);
/** Its rows. They lie on the card: only the one somebody points at, or the chosen one, has a ground. */
export const MenuRows = ({ className, ...props }: ComponentProps<"div">) => <div className={cn("flex min-w-0 flex-col", className)} {...props} />;
const ROW = cn("flex min-w-0 items-center", MENU_ITEM_BOX, MENU_ITEM_RADIUS);
/** One of them, where the app's own menu rows don't fit. What it does on a click the keyboard can do too. Without one it only says something. */
export const MenuRow = ({ className, onClick, disabled, ...props }: Omit<ComponentProps<"div">, "onClick" | "ref"> & Pick<ComponentProps<typeof Button>, "onClick" | "disabled">) =>
  onClick
    ? <Button type="button" variant="ghost" data-menu-row="" disabled={disabled} onClick={onClick} className={cn(ROW, "w-full justify-start border-0 text-left font-normal", POINT, className)} {...(props as ComponentProps<typeof Button>)} />
    : <div data-menu-row="" className={cn(ROW, className)} {...props} />;
/** Its last line, such as "Show all 7". */
export const MenuFoot = ({ className, ...props }: ComponentProps<"div">) => (
  <div className={cn("flex min-h-7 min-w-0 items-center gap-2 px-2 pt-1 text-xs leading-4.5", className)} {...props} />
);
