// ============================================
// COMPONENT: Design inspector kit
// PURPOSE: The section, action, select and segmented primitives that give
//          every Style inspector section one geometry: 36px headers, 28px
//          controls, 13px values and 14px glyphs on quiet bg2 fills
// USED IN: DesignStyleEditor and its property editors
// ============================================

import React from "react";

import { cn } from "../../shared/ui/cn";
import { Checkbox } from "../../shared/ui/primitives/checkbox";
import type { PopoverContentProps } from "../../shared/ui/primitives/popover";
import { getLastInputModality } from "../../shared/ui/overlay-focus";
import { DesignBesideCardPlace, DesignBesideCardsContext, designBesideCardStays } from "./design-card-beside";
import { DesignGlyph, Minus, X } from "./design-icons";
import type { InspectorGlyphName } from "./design-layout-values";
import {
  useDesignSectionHidden,
  type DesignAddableSection,
} from "./design-addable-sections";
import {
  IconButton,
  PanelHeader,
  PanelHeaderActions,
  PanelHeaderTitle,
  PopoverAnchor,
  PopoverClose,
  PopoverContent,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip,
} from "../../shared/ui/primitives";

// --- VARIABLES ---

// --- SECTIONS ---

interface InspectorSectionProps extends Omit<
  React.HTMLAttributes<HTMLElement>,
  "title"
> {
  title: React.ReactNode;
  /** Header-trailing actions: add, settings, blend, … (24px icon buttons). */
  actions?: React.ReactNode;
  /** A section with nothing authored renders as its header alone. */
  empty?: boolean;
  /** An optional section: while empty it draws nothing and the Style tab's
   * Add property menu lists it under `title`, running `onAdd` when chosen. */
  addable?: DesignAddableSection;
  bodyClassName?: string;
}

/** Sections never collapse. An empty one is a quiet header with its `+`. */
export function InspectorSection({
  title,
  actions,
  empty = false,
  addable,
  className,
  bodyClassName,
  children,
  ...rest
}: InspectorSectionProps) {
  const hidden = useDesignSectionHidden(
    addable,
    empty,
    typeof title === "string" ? title : (addable?.id ?? ""),
  );
  if (hidden) return null;
  const hasBody = !empty && React.Children.count(children) > 0;
  return (
    <section
      {...rest}
      data-empty={empty ? "true" : undefined}
      className={cn("zd-section", className)}
    >
      <div className="zd-section-header">
        <h3 className="zd-section-title">{title}</h3>
        {actions ? (
          <div data-design-filter-companion="" className="flex shrink-0 items-center gap-0.5">{actions}</div>
        ) : null}
      </div>
      {hasBody ? (
        <div className={cn("zd-section-body", bodyClassName)}>{children}</div>
      ) : null}
    </section>
  );
}

/** A labelled group inside a section (Flow, Size, Alignment, Padding, …).
 * The label is plain text; each control keeps its own accessible name. */
export function InspectorGroup({
  label,
  actions,
  className,
  children,
  ...rest
}: Omit<React.HTMLAttributes<HTMLDivElement>, "title"> & {
  label: string;
  /** Trailing controls on the label's line, such as a group's ⋯ menu. */
  actions?: React.ReactNode;
}) {
  return (
    <div {...rest} className={cn("zd-group", className)}>
      <div className="zd-group-header">
        <span className="zd-group-label">{label}</span>
        {actions ? (
          <div className="flex shrink-0 items-center gap-0.5">{actions}</div>
        ) : null}
      </div>
      {children}
    </div>
  );
}

// --- ACTIONS ---

interface InspectorIconButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  /** Accessible name, independent of optional hover help. */
  label: string;
  /** Opt in for unfamiliar icons; routine add/remove actions stay quiet. */
  tooltip?: React.ReactNode;
  shortcut?: React.ReactNode;
  /** 24px for headers and trailing row actions, 28px for a row control, 20px
   * inline over a field's end. */
  size?: "header" | "row" | "inline";
  pressed?: boolean;
}

/** A quiet 20/24/28px glyph button with a name and optional hover help. It
 * forwards its ref so Popover/DropdownMenu triggers can wrap it. */
export const InspectorIconButton = React.forwardRef<
  HTMLButtonElement,
  InspectorIconButtonProps
>(function InspectorIconButton(
  {
    label,
    tooltip,
    shortcut,
    size = "header",
    pressed,
    className,
    children,
    ...props
  },
  ref,
) {
  return (
    <Tooltip
      label={tooltip}
      shortcut={shortcut}
      disabled={
        props["aria-expanded"] === true || props["aria-expanded"] === "true"
      }
    >
      <button
        ref={ref}
        type="button"
        aria-label={label}
        aria-pressed={pressed}
        data-size={size === "header" ? undefined : size}
        data-design-filter-companion=""
        className={cn("zd-icon-button", className)}
        {...props}
      >
        {children}
      </button>
    </Tooltip>
  );
});

// --- SELECT ---

export interface InspectorOption<T extends string = string> {
  value: T;
  label: string;
  icon?: React.ReactNode;
  disabled?: boolean;
}

interface InspectorSelectProps<T extends string> {
  /** Accessible name; the value itself is the visible text. */
  label: string;
  value: string;
  options: readonly InspectorOption<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  /** Optional in-field glyph/letter before the value. */
  leading?: React.ReactNode;
  placeholder?: string;
  className?: string;
  contentClassName?: string;
  /** The value comes from a parent or a reset, not from the layer. */
  dimmed?: boolean;
  /** Counts the select under the Styled-by filter without making it a card
   * field; `filteredOut` while the filter hides it. */
  filterProperty?: string;
  filteredOut?: boolean;
  /** A control beside the fields (Stroke sides) that a filter or a held
   * state hides with the section actions. */
  filterCompanion?: boolean;
}

/** A 28px field-surface Select. An authored value outside the preset list
 * stays visible and selected rather than silently snapping to a preset. */
export function InspectorSelect<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
  leading,
  placeholder,
  className,
  contentClassName,
  dimmed = false,
  filterProperty,
  filteredOut = false,
  filterCompanion = false,
}: InspectorSelectProps<T>) {
  const choices: readonly InspectorOption<string>[] =
    value && !options.some((option) => option.value === value)
      ? [{ value, label: value }, ...options]
      : options;
  // A list opened with the pointer leaves no focus behind, also after Esc:
  // the next letter is a tool of the canvas and not another choice here.
  const byPointer = React.useRef(false);
  return (
    <Select
      value={value || undefined}
      disabled={disabled}
      onValueChange={(next) => onChange(next as T)}
      onOpenChange={(open) => {
        if (open) byPointer.current = getLastInputModality() === "pointer";
      }}
    >
      <SelectTrigger
        aria-label={label}
        data-design-origin={dimmed ? "dimmed" : undefined}
        data-design-filter-property={filterProperty}
        data-design-filter-out={filteredOut ? "" : undefined}
        data-design-filter-companion={filterCompanion ? "" : undefined}
        className={cn(
          "zd-field zd-select w-full min-w-0 justify-between gap-1 pr-1.5 pl-2 text-left",
          leading ? "pl-0" : null,
          className,
        )}
      >
        {leading ? (
          <span className="zd-field-label w-6" aria-hidden="true">
            {leading}
          </span>
        ) : null}
        <span className="min-w-0 flex-1 truncate">
          <SelectValue placeholder={placeholder} />
        </span>
      </SelectTrigger>
      <SelectContent
        data-design-popover=""
        className={cn("min-w-36", contentClassName)}
        onCloseAutoFocus={(event) => {
          if (byPointer.current) event.preventDefault();
        }}
      >
        {choices.map((option) => (
          <SelectItem
            key={option.value}
            value={option.value}
            disabled={option.disabled}
          >
            {option.icon}
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

// --- SEGMENTED ---

export interface InspectorSegment<T extends string = string> {
  value: T;
  /** Accessible name (and visible text when there is no icon). */
  label: string;
  icon?: React.ReactNode;
  tooltip?: React.ReactNode;
  disabled?: boolean;
}

interface InspectorSegmentedProps<T extends string> {
  label: string;
  value: string | null;
  options: readonly InspectorSegment<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  className?: string;
  /** Names each segment `${label}: ${option.label}` for icon-only groups. */
  qualifiedNames?: boolean;
}

export function InspectorSegmented<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
  className,
  qualifiedNames = false,
}: InspectorSegmentedProps<T>) {
  return (
    <div
      role="group"
      aria-label={label}
      className={cn("zd-segmented", className)}
    >
      {options.map((option, index) => (
        <InspectorSegment
          key={option.value}
          tooltip={
            option.icon ? (option.tooltip ?? option.label) : option.tooltip
          }
          disabled={disabled || option.disabled}
          label={qualifiedNames ? `${label}: ${option.label}` : option.label}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          onKeyDown={(event) =>
            inspectorSegmentedArrowKeyDown(
              event,
              index,
              options.length,
              (next) => !disabled && !options[next]!.disabled,
              (next) => onChange(options[next]!.value),
            )
          }
        >
          {option.icon ?? option.label}
        </InspectorSegment>
      ))}
    </div>
  );
}

/** One button in a segmented ground: a choice, a toggle or something done once. */
export function InspectorSegment({ label, tooltip, ...props }: {
  label: string;
  tooltip?: React.ReactNode;
} & Omit<React.ComponentPropsWithoutRef<"button">, "type" | "className" | "aria-label">) {
  return (
    <Tooltip label={tooltip}>
      <button type="button" className="zd-segment" aria-label={label} {...props} />
    </Tooltip>
  );
}

export function inspectorSegmentedArrowKeyDown(
  event: React.KeyboardEvent<HTMLElement>,
  index: number,
  count: number,
  enabled: (index: number) => boolean,
  activate: (index: number) => void,
): void {
  if (
    event.currentTarget.dataset.designPointerFocus !== undefined ||
    event.metaKey || event.ctrlKey || event.altKey || event.shiftKey
  ) return;
  const direction = ["ArrowRight", "ArrowDown"].includes(event.key)
    ? 1
    : ["ArrowLeft", "ArrowUp"].includes(event.key)
      ? -1
      : 0;
  if (!direction) return;
  event.preventDefault();
  event.stopPropagation();
  let next = index;
  for (let step = 0; step < count; step += 1) {
    next = (next + direction + count) % count;
    if (enabled(next)) break;
  }
  if (next === index || !enabled(next)) return;
  activate(next);
  const buttons = event.currentTarget
    .closest(".zd-segmented")
    ?.querySelectorAll<HTMLButtonElement>(".zd-segment");
  buttons?.[next]?.focus();
}

// --- CHECKBOX ROW ---

export function InspectorCheckboxRow({
  label,
  checked,
  mixed = false,
  disabled,
  title,
  onChange,
}: {
  label: string;
  checked: boolean;
  /** Several selected layers differ: drawn as a dash, neither on nor off. */
  mixed?: boolean;
  disabled?: boolean;
  /** Explains the setting on hover, including on a disabled row. */
  title?: string;
  onChange: () => void;
}) {
  // The shared Checkbox (P3, P9): 16px box, accent fill, white mark, the 1px
  // accent focus; a mixed selection is its indeterminate dash.
  return (
    <span
      title={title}
      className={cn("flex h-7 w-fit items-center", disabled && title && "cursor-default")}
    >
      <Checkbox
        checked={mixed ? "indeterminate" : checked}
        disabled={disabled}
        onChange={onChange}
        aria-label={label}
        label={label}
      />
    </span>
  );
}

// --- GLYPHS ---
// 16px-grid outline glyphs for concepts the icon set does not draw. They render
// at 14px and inherit currentColor, matching lucide's 1.25–1.5 stroke weight.

export type { InspectorGlyphName };

const GLYPH_PATHS: Record<InspectorGlyphName, React.ReactNode> = {
  opacity: (
    <>
      <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
      <path d="M5.5 5.5h1m2 0h1m-3 2.5h1m2 0h1m-5 2.5h1m2 0h1" />
    </>
  ),
  radius: <path d="M3 13V8a5 5 0 0 1 5-5h5" />,
  corners: (
    <path d="M2.5 6V4.5a2 2 0 0 1 2-2H6m4 0h1.5a2 2 0 0 1 2 2V6m0 4v1.5a2 2 0 0 1-2 2H10m-4 0H4.5a2 2 0 0 1-2-2V10" />
  ),
  "padding-x": <path d="M2.5 2.5v11m11-11v11M6 5.5v5m4-5v5" />,
  "padding-y": <path d="M2.5 2.5h11m-11 11h11M5.5 6h5m-5 4h5" />,
  "padding-top": (
    <>
      <path d="M2.5 2.5h11" />
      <rect
        x="4.5"
        y="6"
        width="7"
        height="7"
        rx="1"
        strokeDasharray="1.5 1.5"
      />
    </>
  ),
  "padding-right": (
    <>
      <path d="M13.5 2.5v11" />
      <rect
        x="3"
        y="4.5"
        width="7"
        height="7"
        rx="1"
        strokeDasharray="1.5 1.5"
      />
    </>
  ),
  "padding-bottom": (
    <>
      <path d="M2.5 13.5h11" />
      <rect
        x="4.5"
        y="3"
        width="7"
        height="7"
        rx="1"
        strokeDasharray="1.5 1.5"
      />
    </>
  ),
  "padding-left": (
    <>
      <path d="M2.5 2.5v11" />
      <rect
        x="6"
        y="4.5"
        width="7"
        height="7"
        rx="1"
        strokeDasharray="1.5 1.5"
      />
    </>
  ),
  gap: <path d="M2.5 2.5v11m11-11v11M5 8h6M6.5 6 4.5 8l2 2m3-4 2 2-2 2" />,
  "gap-y": <path d="M2.5 2.5h11m-11 11h11M8 5v6M6 6.5l2-2 2 2m-4 3 2 2 2-2" />,
  rotation: (
    <path d="M2.5 12.5h11M3.5 12.5 10 3.5M7.5 12.5a4.5 4.5 0 0 0-1.6-3.4" />
  ),
  "line-height": (
    <path d="M2.5 2.5h11m-11 11h11M5.5 11l2.5-6 2.5 6M6.4 9h3.2" />
  ),
  "letter-spacing": (
    <path d="M2.5 2.5v11m11-11v11M5.5 11l2.5-6 2.5 6M6.4 9h3.2" />
  ),
  "text-indent": (
    <path d="M7.5 3.5h6m-6 4h6m-11 4h11M2.5 2.5l2.5 2.5-2.5 2.5" />
  ),
  "word-spacing": (
    <path d="M2.5 4.5v7m11-7v7M5 8h6M6.5 6.5 5 8l1.5 1.5m3-3L11 8l-1.5 1.5" />
  ),
  "font-stretch": (
    <path d="M5 2.5h6M8 2.5v6.5m-5.5 3.5h11M4 11l-1.5 1.5L4 14m8-3 1.5 1.5L12 14" />
  ),
  "stroke-weight": (
    <>
      <path d="M2.5 3.5h11" strokeWidth="1" />
      <path d="M2.5 7.5h11" strokeWidth="1.75" />
      <path d="M2.5 12h11" strokeWidth="2.75" />
    </>
  ),
  "radius-tl": <path d="M3.5 13V8a4.5 4.5 0 0 1 4.5-4.5h5" />,
  "radius-tr": <path d="M12.5 13V8A4.5 4.5 0 0 0 8 3.5H3" />,
  "radius-br": <path d="M12.5 3v5A4.5 4.5 0 0 1 8 12.5H3" />,
  "radius-bl": <path d="M3.5 3v5A4.5 4.5 0 0 0 8 12.5h5" />,
  "font-size": (
    <path d="M1.5 12.5 5 3.5l3.5 9M2.6 9.5h4.8M9.5 12.5l2.25-5.5 2.25 5.5M10.2 10.8h3.1" />
  ),
};

export function InspectorGlyph({
  name,
  className,
}: {
  name: InspectorGlyphName;
  className?: string;
}) {
  const box = cn("size-3.5 shrink-0", className);
  return (
    <DesignGlyph name={name} className={box}>
      <svg
        viewBox="0 0 16 16"
        className={box}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {GLYPH_PATHS[name]}
      </svg>
    </DesignGlyph>
  );
}

// --- CANVAS TOOLBAR ---

interface DesignToolbarButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  tooltip?: React.ReactNode;
  shortcut?: React.ReactNode;
  pressed?: boolean;
  /** A modal canvas tool paints its active state in the design accent;
   * panel toggles (themes, properties) stay neutral. */
  tool?: boolean;
  /** The bottom tool bar opens its tooltips above it, not over a tool. */
  tooltipSide?: "top" | "right" | "bottom" | "left";
}

export const DesignToolbarButton = React.forwardRef<
  HTMLButtonElement,
  DesignToolbarButtonProps
>(function DesignToolbarButton(
  {
    label,
    tooltip,
    shortcut,
    pressed,
    tool = false,
    tooltipSide,
    className,
    children,
    ...props
  },
  ref,
) {
  return (
    <Tooltip
      label={tooltip ?? label}
      shortcut={shortcut}
      side={tooltipSide}
      disabled={
        props["aria-expanded"] === true || props["aria-expanded"] === "true"
      }
    >
      <button
        ref={ref}
        type="button"
        aria-label={label}
        aria-pressed={
          props["aria-expanded"] === undefined ? pressed : undefined
        }
        data-tool={tool ? "" : undefined}
        className={cn("zd-canvas-tool", className)}
        {...props}
      >
        {children}
      </button>
    </Tooltip>
  );
});

// --- POPOVER ESCAPE ---

/** Escape inside a popover's text field reverts that field first (its own
 * handler blurs it); only an Escape outside a field dismisses the popover.
 * Radix hears Escape in the document capture phase, before the field does,
 * so the focused element still identifies an in-progress edit here. */
export function keepDesignPopoverWhileEditing(event: KeyboardEvent): boolean {
  const active = document.activeElement;
  const editing =
    active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
  if (editing) event.preventDefault();
  return editing;
}

/** A property popover opened by pointer keeps the canvas feel: no field
 * grabs focus (and paints its ring); the surface itself takes focus so
 * Escape and Tab still work. Keyboard openings focus the first control. */
export function focusDesignPopoverSurface(event: Event): void {
  if (getLastInputModality() !== "pointer") return;
  event.preventDefault();
  if (event.target instanceof HTMLElement)
    event.target.focus({ preventScroll: true });
}

// --- POPOVER PLACEMENT ---

/** Anchors a property popover beside the inspector rather than over it. The
 * anchor is a zero-width edge placed 12px left of the (positioned) row that
 * renders it — the inspector's content edge, or a parent popover's — so
 * `side="left" align="start"` lands every popover 8px clear of the panel,
 * level with the row that opened it. */
/** The calm rows of the new Design tab: its small style card, or the full
 * panel at the side. False in today's panel. */
export type DesignCalmForm = "card" | "panel" | false;
export const DesignCardContext = React.createContext<DesignCalmForm>(false);

/** The card's popovers open at its other side, away from the frame it stands
 * at; the panel's over the canvas. */
export const useDesignPopoverSide = (): "left" | "right" => React.useContext(DesignCardContext) === "card" ? "right" : "left";

/** From the keyboard a card starts at its first value, not at its cross. */
function focusDesignBesideCard(event: Event): void {
  focusDesignPopoverSurface(event);
  if (event.defaultPrevented || !(event.target instanceof HTMLElement)) return;
  const first = event.target.querySelector<HTMLElement>('.zd-card-body :is(button, input, [tabindex="0"]):not(:disabled, [tabindex="-1"])');
  if (!first) return;
  event.preventDefault();
  first.focus({ preventScroll: true });
}

interface DesignPropertyPopoverProps extends Omit<PopoverContentProps, "title" | "surface" | "container" | "padding"> {
  /** The property it edits. Without one the panel shows no header. */
  title?: string;
  /** Its name as a card, which always has a head. */
  cardTitle?: string;
  actions?: React.ReactNode;
  /** As a card: what takes this property off the layer again. The panel has
   * that beside the row. */
  onRemove?: () => void;
  disabled?: boolean;
  /** As a card its children are rows like those of the style card. */
  rows?: boolean;
  /** As a card: what opened it, for one without a trigger. */
  opener?: () => Element | null;
}

/** What a property opens: a popover beside today's panel, or from the calm rows
 * a card of its own beside theirs. */
export function DesignPropertyPopover({
  title, cardTitle = title, actions, onRemove, disabled, rows = false, opener, side = "left", children, onInteractOutside, ...props
}: DesignPropertyPopoverProps) {
  const cards = React.useContext(DesignBesideCardsContext);
  const cardRef = React.useRef<HTMLDivElement>(null);
  const shared = { "data-design-popover": "", onOpenAutoFocus: cards ? focusDesignBesideCard : focusDesignPopoverSurface, ...props };
  if (!cards) {
    return (
      <PopoverContent {...shared} side={side} align={props.align ?? "start"} sideOffset={8} padding="none" onInteractOutside={onInteractOutside}>
        <div className="zd-popover">
          {title ? (
            <div className="zd-popover-header">
              <span className="zd-popover-title">{title}</span>
              {actions}
            </div>
          ) : null}
          {children}
        </div>
      </PopoverContent>
    );
  }
  return (
    <PopoverContent {...shared} ref={cardRef} surface="placed" container={cards.outlet} data-design-card="beside" data-aside="" data-entering=""
      className="zd-design-card bg-bg1 absolute flex flex-col overflow-hidden" aria-label={props["aria-label"] ?? cardTitle}
      onInteractOutside={(event) => {
        if (designBesideCardStays(cardRef.current, event)) event.preventDefault();
        else onInteractOutside?.(event);
      }}>
      <DesignBesideCardPlace opener={opener} />
      <PanelHeader size="panel" divider={false} data-design-card-head="">
        <PanelHeaderTitle>{cardTitle}</PanelHeaderTitle>
        <PanelHeaderActions>
          {actions}
          {onRemove ? (
            <Tooltip label="Remove">
              <PopoverClose asChild>
                <IconButton label={`Remove ${cardTitle?.toLocaleLowerCase()}`} disabled={disabled} onClick={onRemove}><Minus /></IconButton>
              </PopoverClose>
            </Tooltip>
          ) : null}
          <PopoverClose asChild>
            <IconButton label="Close"><X /></IconButton>
          </PopoverClose>
        </PanelHeaderActions>
      </PanelHeader>
      <DesignCardContext.Provider value="card">
        <div className={cn("zd-card-body", rows ? "zd-card-rows" : "zd-popover")}>{children}</div>
      </DesignCardContext.Provider>
    </PopoverContent>
  );
}

/** A calm row: its name and one or more values. A single number
 * is a field of its own with `row`, whose name scrubs. */
export function DesignCardRow({ label, children, ...rest }: { label: string; children: React.ReactNode } & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div {...rest} className="zd-card-row" data-design-card-row={label}>
      <span className="zd-card-name">{label}</span>
      <div className="zd-card-values">{children}</div>
    </div>
  );
}

export function InspectorPopoverAnchor() {
  if (React.useContext(DesignBesideCardsContext)) return null;
  return (
    <PopoverAnchor asChild>
      <span aria-hidden="true" className="zd-popover-edge-anchor" />
    </PopoverAnchor>
  );
}
