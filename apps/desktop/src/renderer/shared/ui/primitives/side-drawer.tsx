import * as React from "react";
import { ArrowLeft } from "lucide-react";

import { cn } from "@/renderer/shared/ui/cn";
import { ControlIcon } from "@/renderer/shared/ui/control-icons";
import { IconButton } from "./icon-button";
import { PanelHeader, PanelHeaderActions } from "./panel-header";

/** Below this host width the drawer fills the host like a page. */
export const SIDE_DRAWER_FULL_BELOW = 880;

export type SideDrawerMode = "side" | "full";

export function sideDrawerMode(hostWidth: number | null): SideDrawerMode {
  return hostWidth !== null && hostWidth < SIDE_DRAWER_FULL_BELOW ? "full" : "side";
}

/** Layers that own Escape pressed inside them. Radix menus, popovers and
 * selects also mark their Escape handled (`defaultPrevented`). */
const OTHER_ESCAPE_OWNERS = '[role="menu"], [role="listbox"], [role="alertdialog"], [aria-modal="true"], [data-radix-popper-content-wrapper]';
/** A modal layer open anywhere owns Escape; a tooltip or a list elsewhere does not. */
const MODAL_ESCAPE_OWNERS = '[aria-modal="true"], [role="alertdialog"]';

interface SideDrawerContextValue {
  mode: SideDrawerMode;
  titleId: string;
  onClose: () => void;
}

const SideDrawerContext = React.createContext<SideDrawerContextValue | null>(null);

function useSideDrawer(): SideDrawerContextValue {
  const context = React.useContext(SideDrawerContext);
  if (!context) throw new Error("SideDrawer parts must be inside a SideDrawer.");
  return context;
}

export interface SideDrawerProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "role" | "title"> {
  open: boolean;
  /** `side`: half the host's width against its right edge, the host's content stays
   * put and interactive. `full`: fills the host with a Back control; the
   * caller makes what it covers `inert`. */
  mode: SideDrawerMode;
  onClose: () => void;
  /** The element focus returns to once the drawer closes, such as the row
   * that opened it. Read at close time, so a swapped row is the one used. */
  returnFocusTo?: () => HTMLElement | null;
  /** Escape pressed here (the list behind the drawer) also closes it. */
  escapeScope?: React.RefObject<HTMLElement | null>;
  /** False while a retained surface is hidden: the drawer stays as it was
   * but takes no focus and handles no Escape. */
  active?: boolean;
  /** Where focus lands on open: the title, or the body's first switch, else
   * its first control (falling back to the title when the body has none). */
  initialFocus?: "title" | "first-control";
}

const FIRST_CONTROL =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [role="switch"]:not([aria-disabled="true"]), [tabindex="0"]';

/** A non-modal panel inside its positioned host, with no scrim: the content
 * behind it keeps its layout, and opening another item swaps the drawer's
 * content in place. Escape or × closes it and returns focus. */
export function SideDrawer({
  open,
  mode,
  onClose,
  returnFocusTo,
  escapeScope,
  active = true,
  initialFocus = "title",
  className,
  children,
  ...props
}: SideDrawerProps) {
  const titleId = React.useId();
  const drawerRef = React.useRef<HTMLDivElement | null>(null);
  const close = React.useRef(onClose);
  close.current = onClose;
  const returnFocus = React.useRef(returnFocusTo);
  returnFocus.current = returnFocusTo;

  const wasOpen = React.useRef(false);
  React.useEffect(() => {
    const opened = open && !wasOpen.current;
    const closed = !open && wasOpen.current;
    wasOpen.current = open;
    if (!active) return;
    if (opened) {
      const body = initialFocus === "first-control" ? drawerRef.current?.querySelector("[data-side-drawer-body]") : null;
      const control = body?.querySelector<HTMLElement>('[role="switch"]:not([disabled])')
        ?? body?.querySelector<HTMLElement>(`:is(${FIRST_CONTROL})`);
      (control ?? document.getElementById(titleId))?.focus({ preventScroll: true });
    }
    // Closing from inside drops focus to the body; return it to the invoker
    // without stealing focus that has already moved elsewhere.
    if (closed && (!document.activeElement || document.activeElement === document.body))
      returnFocus.current?.()?.focus({ preventScroll: true });
  }, [open, titleId, active, initialFocus]);

  // The full mode covers what had focus, which the caller makes inert.
  React.useEffect(() => {
    if (!open || mode !== "full" || !active) return;
    const drawer = drawerRef.current;
    if (drawer && !drawer.contains(document.activeElement))
      document.getElementById(titleId)?.focus({ preventScroll: true });
  }, [open, mode, titleId, active]);

  React.useEffect(() => {
    if (!open || !active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const target = event.target instanceof Node ? event.target : null;
      const inDrawer = !!target && !!drawerRef.current?.contains(target);
      const inScope = !!target && !!escapeScope?.current?.contains(target);
      if (!inDrawer && !inScope) return;
      if (target instanceof Element && target.closest(OTHER_ESCAPE_OWNERS)) return;
      if (document.querySelector(MODAL_ESCAPE_OWNERS)) return;
      event.preventDefault();
      close.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, escapeScope, active]);

  const context = React.useMemo(() => ({ mode, titleId, onClose: () => close.current() }), [mode, titleId]);
  if (!open) return null;
  return (
    <SideDrawerContext.Provider value={context}>
      <div
        {...props}
        ref={drawerRef}
        role="dialog"
        aria-labelledby={titleId}
        data-state="open"
        data-side-drawer={mode}
        className={cn(
          "bg-bg1 absolute z-2 flex min-h-0 flex-col",
          // Half the island at the side (Arun, 15 Dec): never wider or narrower.
          mode === "side" ? "border-border1 inset-y-0 right-0 w-1/2 border-l" : "inset-0",
          "animate-in fade-in-0 slide-in-from-right-3 duration-base ease-standard motion-reduce:animate-none",
          className,
        )}
      >
        {children}
      </div>
    </SideDrawerContext.Provider>
  );
}

/** The drawer's 40px header: ← when it fills the host or shows a second
 * step, its title (focused on open), an optional status right after it
 * (outside the title, so it never joins the dialog's name), the caller's
 * actions, and ×. A second step passes `onBack`, so ← returns to the first
 * step; otherwise ← closes, like ×. */
export function SideDrawerHeader({ title, status, actions, onBack }: { title: React.ReactNode; status?: React.ReactNode; actions?: React.ReactNode; onBack?: () => void }) {
  const { mode, titleId, onClose } = useSideDrawer();
  return (
    <PanelHeader as="header" size="panel" className={mode === "full" || onBack ? "pl-1.5" : undefined}>
      {mode === "full" || onBack ? (
        <IconButton label="Back" onClick={onBack ?? onClose}>
          <ArrowLeft />
        </IconButton>
      ) : null}
      <h2 id={titleId} tabIndex={-1} className={cn("text-fg1 m-0 min-w-0 truncate text-sm leading-5 font-semibold outline-none", status ? "shrink" : "flex-1")}>
        {title}
      </h2>
      {status ? <div data-side-drawer-status="" className="flex min-w-0 flex-1 items-center">{status}</div> : null}
      <PanelHeaderActions>
        {actions}
        <IconButton label="Close" onClick={onClose}>
          <ControlIcon name="close" />
        </IconButton>
      </PanelHeaderActions>
    </PanelHeader>
  );
}

/** The scrolling content. In full mode it fills the island, as the frames show. */
export function SideDrawerBody({ className, children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  const { mode } = useSideDrawer();
  return (
    <div {...props} data-side-drawer-body="" className="min-h-0 flex-1 overflow-y-auto">
      <div className={cn("flex flex-col gap-6 px-4 py-4", mode === "full" && "px-6", className)}>
        {children}
      </div>
    </div>
  );
}

/** Actions for a drawer that edits or adds. */
export function SideDrawerFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div {...props} className={cn("border-border1 flex shrink-0 items-center justify-end gap-2 border-t px-4 py-3", className)} />;
}
