import * as React from "react";
import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";

import { cn } from "@/renderer/shared/ui/cn";
import { ControlIcon } from "@/renderer/shared/ui/control-icons";
import { ANCHORED_OVERLAY_MOTION } from "@/renderer/shared/ui/anchored-overlay-motion";
import {
  MENU_ITEM_BOX,
  MENU_ITEM_CURRENT,
  MENU_ITEM_DESTRUCTIVE,
  MENU_ITEM_ICON,
  MENU_ITEM_RADIUS,
  MENU_LABEL,
  MENU_SEPARATOR,
  MENU_SURFACE_INSET,
  MENU_SURFACE_RADIUS,
} from "@/renderer/shared/ui/menu-surface";
import { suppressPointerRefocus } from "@/renderer/shared/ui/overlay-focus";
import { useOverlayEscape } from "@/renderer/shared/ui/overlay-escape";
import { useNativeSurfaceOverlayIntent } from "@/renderer/shared/ui/native-surface-overlay";
import { KbdKeys } from "./kbd";
import { Tooltip } from "./tooltip";

const DropdownMenuOpenContext = React.createContext<
  ((open: boolean) => void) | null
>(null);
const useClientLayoutEffect =
  typeof window === "undefined" ? React.useEffect : React.useLayoutEffect;

function DropdownMenu({
  onOpenChange,
  open: controlledOpen,
  defaultOpen = false,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Root>) {
  const [internalOpen, setInternalOpen] = React.useState(defaultOpen);
  const open = controlledOpen ?? internalOpen;
  const publishOverlay = useNativeSurfaceOverlayIntent();
  const setOpen = React.useCallback(
    (next: boolean) => {
      setInternalOpen(next);
      publishOverlay(next);
      onOpenChange?.(next);
    },
    [onOpenChange, publishOverlay],
  );
  useClientLayoutEffect(() => {
    // A controlled owner can close the menu without Radix's callback.
    publishOverlay(open);
  }, [open, publishOverlay]);
  return (
    <DropdownMenuOpenContext.Provider value={setOpen}>
      <DropdownMenuPrimitive.Root {...props} open={open} onOpenChange={setOpen} />
    </DropdownMenuOpenContext.Provider>
  );
}

const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger;

const DropdownMenuGroup = DropdownMenuPrimitive.Group;

const DropdownMenuPortal = DropdownMenuPrimitive.Portal;

const DropdownMenuSub = DropdownMenuPrimitive.Sub;

const DropdownMenuRadioGroup = DropdownMenuPrimitive.RadioGroup;

// Menus that represent a current value mark it with one of these standard
// selection attributes. Focusing that item when the menu opens makes arrow-key
// navigation continue from the current value instead of restarting at row one.
// Radix then naturally hands focus to whichever row the mouse enters.
// An action menu without a current value can mark its usual action
// `data-initial-focus` so Enter picks it right away.
const SELECTED_ITEM_SELECTOR = [
  '[role="menuitem"][data-initial-focus]',
  '[role="menuitem"][aria-current]:not([aria-current="false"])',
  '[role="menuitem"][aria-selected="true"]',
  '[role="menuitem"][data-selected="true"]',
  '[role="menuitemradio"][data-state="checked"]',
  '[role="menuitemcheckbox"][data-state="checked"]',
].join(",");

function setForwardedRef<T>(ref: React.ForwardedRef<T>, value: T | null): void {
  if (typeof ref === "function") {
    ref(value);
  } else if (ref) {
    ref.current = value;
  }
}

const DropdownMenuSubTrigger = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.SubTrigger>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubTrigger> & {
    inset?: boolean;
  }
>(({ className, inset, children, ...props }, ref) => (
  <DropdownMenuPrimitive.SubTrigger
    ref={ref}
    className={cn(
      "focus:bg-bg3-hover focus:[&_.text-fg3]:text-fg3 data-[state=open]:bg-bg3-hover data-[state=open]:[&_.text-fg3]:text-fg3 flex cursor-default items-center outline-none select-none",
      MENU_ITEM_BOX,
      MENU_ITEM_RADIUS,
      MENU_ITEM_ICON,
      inset && "pl-8",
      className,
    )}
    {...props}
  >
    {children}
    <ControlIcon name="chevron-right" className="ml-auto" />
  </DropdownMenuPrimitive.SubTrigger>
));
DropdownMenuSubTrigger.displayName =
  DropdownMenuPrimitive.SubTrigger.displayName;

const DropdownMenuSubContent = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.SubContent>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubContent>
>(({ className, onEscapeKeyDown, onKeyDown, ...props }, ref) => {
  const setOpen = React.useContext(DropdownMenuOpenContext);
  const escapeHandlers = useOverlayEscape({
    onEscapeKeyDown,
    onKeyDown,
    onDismiss: () => setOpen?.(false),
  });
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.SubContent
        ref={ref}
        collisionPadding={8}
        className={cn(
          ANCHORED_OVERLAY_MOTION,
          "bg-bg3 text-fg1 border-border2 z-dropdown min-w-[min(8rem,var(--radix-dropdown-menu-content-available-width))] max-w-(--radix-dropdown-menu-content-available-width) max-h-(--radix-dropdown-menu-content-available-height) overflow-x-hidden overflow-y-auto overscroll-contain border shadow-[var(--shadow-dropdown)]",
          MENU_SURFACE_RADIUS,
          MENU_SURFACE_INSET,
          className,
        )}
        {...props}
        {...escapeHandlers}
      />
    </DropdownMenuPrimitive.Portal>
  );
});
DropdownMenuSubContent.displayName =
  DropdownMenuPrimitive.SubContent.displayName;

const MENU_SCROLL = "overflow-x-hidden overflow-y-auto overscroll-contain";
const MENU_FOOTER_PART = "py-1 pl-1 [scrollbar-gutter:stable]";

const DropdownMenuContent = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Content> & {
    /** Pinned above the scrolling rows: a DropdownMenuSearch. */
    header?: React.ReactNode;
    /** Actions pinned below the scrolling rows, still in the menu's arrow-key order. */
    footer?: React.ReactNode;
  }
>(({ className, sideOffset = 4, onCloseAutoFocus, onEscapeKeyDown, onKeyDown, header, footer, children, ...props }, ref) => {
  const setOpen = React.useContext(DropdownMenuOpenContext);
  const escapeHandlers = useOverlayEscape({
    onEscapeKeyDown,
    onKeyDown,
    onDismiss: () => setOpen?.(false),
  });
  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const initializedNodesRef = React.useRef(new WeakSet<HTMLDivElement>());
  const initialScrollRef = React.useRef<ResizeObserver | null>(null);
  React.useEffect(() => () => {
    initialScrollRef.current?.disconnect();
    initialScrollRef.current = null;
  }, []);
  const composedRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      contentRef.current = node;
      setForwardedRef(ref, node);
      if (node && !initializedNodesRef.current.has(node)) {
        initialScrollRef.current?.disconnect();
        initialScrollRef.current = null;
        initializedNodesRef.current.add(node);
        // Radix DropdownMenu intentionally keeps Menu's open-autofocus hook
        // private. Run after its mount focus pass, then make the current
        // value the visible and keyboard navigation origin. Track the DOM
        // node so roving-focus re-renders cannot reapply this initial focus.
        queueMicrotask(() => {
          if (contentRef.current !== node || node.dataset.state !== "open")
            return;
          // A menu with a search field opens ready to type.
          const search = node.querySelector<HTMLElement>(
            '[data-slot="dropdown-menu-search"]',
          );
          search?.focus({ preventScroll: true });
          const selectedItem = node.querySelector<HTMLElement>(
            SELECTED_ITEM_SELECTOR,
          );
          if (!selectedItem) return;
          if (!search) selectedItem.focus({ preventScroll: true });
          // Popper constrains height after mounting. Its placement hook is
          // private to Menu, so wait for the measured available height before
          // scrolling; an earlier scroll can leave the focused row clipped.
          const scrollWhenSized = () => {
            if (contentRef.current !== node || node.dataset.state !== "open") {
              initialScrollRef.current?.disconnect();
              initialScrollRef.current = null;
              return;
            }
            const height = Number.parseFloat(getComputedStyle(node).getPropertyValue("--radix-dropdown-menu-content-available-height"));
            if (!(height > 0)) return;
            selectedItem.scrollIntoView({ block: "nearest", inline: "nearest" });
            initialScrollRef.current?.disconnect();
            initialScrollRef.current = null;
          };
          initialScrollRef.current = new ResizeObserver(scrollWhenSized);
          initialScrollRef.current.observe(node);
          scrollWhenSized();
        });
      }
    },
    [ref],
  );

  const pinned = header != null || footer != null;
  const hasRows = pinned && React.Children.toArray(children).length > 0;
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        collisionPadding={8}
        {...props}
        {...escapeHandlers}
        ref={composedRef}
        sideOffset={sideOffset}
        onPointerDownOutside={(event) => {
          // The trigger's pointer handler owns toggling. The outside listener
          // must not dismiss an opening from that same pointer event.
          const content = contentRef.current;
          const triggerId = content?.getAttribute("aria-labelledby");
          const trigger = triggerId
            ? content?.ownerDocument.getElementById(triggerId)
            : null;
          const originalEvent = event.detail.originalEvent;
          if (
            originalEvent.button === 0 &&
            !originalEvent.ctrlKey &&
            event.target instanceof Node &&
            trigger?.contains(event.target)
          ) {
            event.preventDefault();
          }
          props.onPointerDownOutside?.(event);
        }}
        // Default: drop the spurious focus ring Radix leaves on the
        // trigger after a pointer-driven close (see overlay-focus.ts).
        // Still forward to any consumer-supplied handler.
        onCloseAutoFocus={(event) => {
          suppressPointerRefocus(event);
          onCloseAutoFocus?.(event);
        }}
        className={cn(
          ANCHORED_OVERLAY_MOTION,
          "bg-bg3 text-fg1 border-border2 z-dropdown min-w-[min(8rem,var(--radix-dropdown-menu-content-available-width))] max-w-(--radix-dropdown-menu-content-available-width) max-h-(--radix-dropdown-menu-content-available-height) border shadow-[var(--shadow-dropdown)]",
          MENU_SCROLL,
          MENU_SURFACE_RADIUS,
          // Footer mode insets each part, so the rows' scrollbar sits on the
          // border. Both parts reserve its slot as their right inset, so row
          // and footer highlights end at the same edge.
          pinned ? "flex flex-col" : MENU_SURFACE_INSET,
          className,
        )}
      >
        {pinned ? (
          <>
            {header}
            {hasRows && (
              <>
                {/* A row component may still render nothing. */}
                <div data-slot="dropdown-menu-rows" className={cn("peer min-h-0 empty:hidden", MENU_FOOTER_PART, MENU_SCROLL)}>
                  {children}
                </div>
                {footer != null && <DropdownMenuPrimitive.Separator className={cn(MENU_SEPARATOR, "m-0 shrink-0 peer-empty:hidden")} />}
              </>
            )}
            {footer != null && (
              <DropdownMenuPrimitive.Group data-slot="dropdown-menu-footer" className={cn("shrink-0 overflow-hidden", MENU_FOOTER_PART)}>
                {footer}
              </DropdownMenuPrimitive.Group>
            )}
          </>
        ) : (
          children
        )}
      </DropdownMenuPrimitive.Content>
    </DropdownMenuPrimitive.Portal>
  );
});
DropdownMenuContent.displayName = DropdownMenuPrimitive.Content.displayName;

const ROW =
  "focus:bg-bg3-hover focus:text-fg1 focus:[&_.text-fg3]:text-fg3 relative flex cursor-default items-center transition-colors outline-none select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 aria-disabled:opacity-50";

const DropdownMenuItem = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item> & {
    inset?: boolean;
    /** destructive: red-text text and icon; place it last. */
    variant?: "default" | "destructive";
    /** Why the row can't run right now. The row stays in place, dimmed and
     * reachable, with the reason only as its tooltip; selecting it does
     * nothing and keeps the menu open. A plain `disabled` row has no reason. */
    disabledReason?: string | null;
  }
>(({ className, inset, variant = "default", disabledReason, ...props }, ref) => {
  const row = (
    <DropdownMenuPrimitive.Item
      ref={ref}
      data-variant={variant}
      className={cn(
        ROW,
        MENU_ITEM_BOX,
        MENU_ITEM_RADIUS,
        MENU_ITEM_ICON,
        variant === "destructive" && MENU_ITEM_DESTRUCTIVE,
        inset && "pl-8",
        className,
      )}
      {...props}
      {...(disabledReason
        ? {
            "aria-disabled": true,
            "data-unavailable": "",
            onClick: undefined,
            onSelect: (event: Event) => event.preventDefault(),
          }
        : {})}
    />
  );
  return disabledReason ? (
    <Tooltip label={disabledReason} side="left">
      {row}
    </Tooltip>
  ) : (
    row
  );
});
DropdownMenuItem.displayName = DropdownMenuPrimitive.Item.displayName;

/** One of several choices (filters, view options): a check column on the
 * left, so every option lines up whether it is on or off. */
const DropdownMenuCheckboxItem = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.CheckboxItem>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.CheckboxItem> & {
    /** `end`: a lone on/off option in a menu of actions (icon, label, then
     *  the check at the row's end, where the other rows show nothing). */
    indicator?: "column" | "end";
  }
>(({ className, children, checked, indicator = "column", ...props }, ref) => (
  <DropdownMenuPrimitive.CheckboxItem
    ref={ref}
    className={cn(ROW, MENU_ITEM_BOX, MENU_ITEM_RADIUS, MENU_ITEM_ICON, indicator === "end" ? "pr-8" : "pl-8", className)}
    checked={checked}
    {...props}
  >
    <span
      className={cn(
        "text-fg1 flex size-3.5 items-center justify-center",
        indicator === "end" ? "absolute right-2" : "absolute left-2",
      )}
    >
      <DropdownMenuPrimitive.ItemIndicator>
        <ControlIcon name="check" className="text-fg1 size-3.5" />
      </DropdownMenuPrimitive.ItemIndicator>
    </span>
    {children}
  </DropdownMenuPrimitive.CheckboxItem>
));
DropdownMenuCheckboxItem.displayName =
  DropdownMenuPrimitive.CheckboxItem.displayName;

/** The one choice of a group: the chosen row carries a check at its end, the
 * way Select does. `indicator="selected"` marks it with the selected fill
 * instead, for a menu whose trigger already names the choice (Customize's
 * view menu: no tick, D24). */
const DropdownMenuRadioItem = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.RadioItem>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.RadioItem> & {
    indicator?: "check" | "selected";
    /** As on DropdownMenuItem: the choice stays in place and says why it can't be made. */
    disabledReason?: string | null;
  }
>(({ className, children, indicator = "check", disabledReason, ...props }, ref) => {
  const row = (
    <DropdownMenuPrimitive.RadioItem
      ref={ref}
      className={cn(
        ROW,
        MENU_ITEM_BOX,
        MENU_ITEM_RADIUS,
        MENU_ITEM_ICON,
        indicator === "check" ? "pr-8" : MENU_ITEM_CURRENT,
        className,
      )}
      {...props}
      // The group takes a choice even when its select event is prevented, so the press itself ends here.
      {...(disabledReason ? { "aria-disabled": true, "data-unavailable": "", onClick: (event: React.MouseEvent) => event.preventDefault() } : {})}
    >
      {children}
      {indicator === "check" ? (
        <span className="absolute right-2 flex size-3.5 items-center justify-center">
          <DropdownMenuPrimitive.ItemIndicator>
            <ControlIcon name="check" className="text-fg1 size-3.5" />
          </DropdownMenuPrimitive.ItemIndicator>
        </span>
      ) : null}
    </DropdownMenuPrimitive.RadioItem>
  );
  return disabledReason ? <Tooltip label={disabledReason} side="left">{row}</Tooltip> : row;
});
DropdownMenuRadioItem.displayName = DropdownMenuPrimitive.RadioItem.displayName;

const DropdownMenuLabel = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.Label>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Label> & {
    inset?: boolean;
  }
>(({ className, inset, ...props }, ref) => (
  <DropdownMenuPrimitive.Label
    ref={ref}
    className={cn(MENU_LABEL, inset && "pl-8", className)}
    {...props}
  />
));
DropdownMenuLabel.displayName = DropdownMenuPrimitive.Label.displayName;

const DropdownMenuSeparator = React.forwardRef<
  React.ComponentRef<typeof DropdownMenuPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <DropdownMenuPrimitive.Separator
    ref={ref}
    className={cn(MENU_SEPARATOR, className)}
    {...props}
  />
));
DropdownMenuSeparator.displayName = DropdownMenuPrimitive.Separator.displayName;

/** A row's shortcut as Kbd chips, one per key, at the row's end. */
const DropdownMenuShortcut = ({
  className,
  children,
  ...props
}: React.HTMLAttributes<HTMLSpanElement>) =>
  typeof children === "string" ? (
    <KbdKeys keys={children} className={cn("ml-auto", className)} {...props} />
  ) : (
    <span className={cn("ml-auto inline-flex items-center gap-0.5", className)} {...props}>
      {children}
    </span>
  );
DropdownMenuShortcut.displayName = "DropdownMenuShortcut";

/** Choice rows (menuitemradio, menuitemcheckbox) are rows too. */
const firstRow = (content: Element | null | undefined) =>
  content?.querySelector<HTMLElement>('[data-slot="dropdown-menu-rows"] [role^="menuitem"]:not([data-disabled])') ?? null;

/** A long menu's filter, passed as DropdownMenuContent's `header`. It has
 * focus when the menu opens and keeps typed keys from the menu's typeahead.
 * ↓ moves into the rows and ↑ from the first row comes back; ↵ picks the
 * first match, or keeps the current choice while nothing is typed. Typing
 * while a row has focus keeps filtering. */
function DropdownMenuSearch({
  value,
  onValueChange,
  className,
  onKeyDown,
  ...props
}: Omit<React.ComponentProps<"input">, "value" | "onChange" | "type"> & {
  value: string;
  onValueChange: (value: string) => void;
}) {
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const latest = React.useRef({ value, onValueChange });
  latest.current = { value, onValueChange };
  React.useEffect(() => {
    const input = inputRef.current;
    const content = input?.closest<HTMLElement>("[data-radix-menu-content]");
    if (!input || !content) return;
    // Capture runs before Radix's own row and typeahead handlers, which skip
    // a key whose default was prevented.
    const onRowKey = (event: KeyboardEvent) => {
      if (event.target === input || event.defaultPrevented) return;
      if (event.key === "ArrowUp" && event.target === firstRow(content)) {
        event.preventDefault();
        input.focus();
        return;
      }
      const typed = event.key.length === 1 && event.key !== " " && !event.ctrlKey && !event.metaKey && !event.altKey;
      if (!typed && event.key !== "Backspace") return;
      event.preventDefault();
      input.focus();
      const { value: current, onValueChange: change } = latest.current;
      change(typed ? current + event.key : current.slice(0, -1));
    };
    content.addEventListener("keydown", onRowKey, true);
    return () => content.removeEventListener("keydown", onRowKey, true);
  }, []);
  return (
    <div data-slot="dropdown-menu-search-wrapper" className="border-border2 flex h-9 shrink-0 items-center gap-2 border-b px-3">
      <ControlIcon name="search" className="text-fg3 size-3.5 shrink-0" aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        data-slot="dropdown-menu-search"
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
        spellCheck={false}
        autoComplete="off"
        className={cn(
          "placeholder:text-fg3 text-fg1 h-full w-full min-w-0 bg-transparent py-0 text-xs outline-hidden",
          className,
        )}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (event.defaultPrevented || event.key === "Escape" || event.key === "Tab") return;
          if (event.key === "ArrowDown" || event.key === "Enter") {
            event.preventDefault();
            const content = event.currentTarget.closest("[data-radix-menu-content]");
            if (event.key === "ArrowDown") firstRow(content)?.focus();
            else ((value.trim() ? null : content?.querySelector<HTMLElement>(SELECTED_ITEM_SELECTOR)) ?? firstRow(content))?.click();
          }
          // The menu would take letters for typeahead.
          event.stopPropagation();
        }}
        {...props}
      />
    </div>
  );
}

/** What a filtered menu shows when nothing matches. */
function DropdownMenuEmpty({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div role="status" className={cn("text-fg3 flex items-center", MENU_ITEM_BOX, className)} {...props} />;
}

export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSearch,
  DropdownMenuEmpty,
  DropdownMenuGroup,
  DropdownMenuPortal,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuRadioGroup,
};
