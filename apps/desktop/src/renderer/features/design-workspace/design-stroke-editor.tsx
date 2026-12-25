// ============================================
// COMPONENT: DesignStrokeSection
// PURPOSE: Figma-style strokes over CSS: an Inside stroke is the border, an
//          Outside stroke is the outline. Each stroke is a weight / sides row
//          and a color row; position and style are in Stroke settings.
// USED IN: DesignStyleEditor
// ============================================

import React, { useContext, useState } from "react";
import { Ellipsis, Minus, Plus } from "./design-icons";

import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";

import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../../shared/ui/primitives";
import { useDesignAddedRow, useDesignSectionHidden } from "./design-addable-sections";
import { DesignColorField, requestDesignPaintPicker } from "./design-color-picker";
import { useDesignStyleToken } from "./design-style-provenance";
import { DesignPanelAddRow, DesignPanelMark } from "./design-style-panel";
import {
  DesignCardContext,
  DesignCardRow,
  DesignPropertyPopover,
  InspectorIconButton,
  InspectorSection,
  InspectorSegmented,
  InspectorSelect,
  keepDesignPopoverWhileEditing,
  focusDesignPopoverSurface,
  InspectorPopoverAnchor,
  useDesignPopoverSide,
} from "./design-inspector-kit";
import {
  DESIGN_MIXED_VALUE,
  designMixedSegment,
  designMixedSelect,
  designStyleMixed,
  designValuesMixed,
} from "./design-style-mixed";
import type { DesignLayoutFieldOptions } from "./design-layout-values";
import {
  designPaintRemovalStyles,
  readDesignComputedStyle,
} from "./design-style-values";

type StrokeKind = "border" | "outline";

interface DesignStrokeSectionProps {
  details: DesignRuntimeNodeDetails;
  /** Every selected layer whose details are loaded, for Mixed readings. */
  selection?: readonly DesignRuntimeNodeDetails[];
  selectionCount?: number;
  disabled?: boolean;
  /** One row of the small card per stroke, and none without one. */
  card?: boolean;
  renderField: (
    label: string,
    property: string,
    value: string,
    options?: DesignLayoutFieldOptions,
  ) => React.ReactNode;
  onPreview?: (styles: Record<string, string | null>) => void;
  onCancelPreview?: () => void;
  onCommit: (styles: Record<string, string | null>, label: string) => void | Promise<unknown>;
}

const STROKE_STYLES = [
  { value: "solid", label: "Solid" },
  { value: "dashed", label: "Dashed" },
  { value: "dotted", label: "Dotted" },
  { value: "double", label: "Double" },
] as const;

const BORDER_SIDES = [
  ["Top", "border-top-width"],
  ["Right", "border-right-width"],
  ["Bottom", "border-bottom-width"],
  ["Left", "border-left-width"],
] as const;

const DEFAULT_STROKE_COLOR = "#000000"; // check:ui ignore-line -- authored CSS default for a new stroke.

export type DesignStrokeSides = "all" | "top" | "right" | "bottom" | "left" | "custom";

const SIDE_OPTIONS = [
  { value: "all", label: "All" },
  { value: "top", label: "Top" },
  { value: "right", label: "Right" },
  { value: "bottom", label: "Bottom" },
  { value: "left", label: "Left" },
] as const;

/** Which sides a border draws: all four at one weight, one side alone, or a
 * custom mix that Stroke settings edits side by side. */
export function designStrokeSides(details: DesignRuntimeNodeDetails): DesignStrokeSides {
  const widths = BORDER_SIDES.map(([, property]) => Number.parseFloat(style(details, property)) || 0);
  if (widths.every((width) => width > 0 && width === widths[0])) return "all";
  const drawn = widths.flatMap((width, index) => (width > 0 ? [index] : []));
  if (drawn.length === 1)
    return (["top", "right", "bottom", "left"] as const)[drawn[0]!]!;
  return "custom";
}

export function designStrokeSideStyles(
  side: Exclude<DesignStrokeSides, "custom">,
  width: string,
): Record<string, string> {
  if (side === "all") return { "border-width": width };
  return Object.fromEntries(
    BORDER_SIDES.map(([label, property]) => [
      property,
      label.toLocaleLowerCase() === side ? width : "0px",
    ]),
  );
}

/** What a just-added stroke reads as until its save lands: the runtime's
 * camelCase computed keys, per side as a border reports them. */
function addedStrokeStyles(kind: StrokeKind): Record<string, string> {
  if (kind === "outline")
    return { outlineWidth: "1px", outlineStyle: "solid", outlineColor: DEFAULT_STROKE_COLOR, outlineOffset: "0px" };
  const styles: Record<string, string> = { borderWidth: "1px", borderStyle: "solid", borderColor: DEFAULT_STROKE_COLOR };
  for (const side of ["Top", "Right", "Bottom", "Left"])
    Object.assign(styles, { [`border${side}Width`]: "1px", [`border${side}Style`]: "solid", [`border${side}Color`]: DEFAULT_STROKE_COLOR });
  return styles;
}

function style(details: DesignRuntimeNodeDetails, property: string): string {
  return readDesignComputedStyle(details.styles, property);
}

/** The first token of a possibly per-side shorthand ("solid none" → solid). */
function firstToken(value: string): string {
  return value.trim().split(/\s+/)[0] ?? "";
}

function hasWidth(value: string): boolean {
  return value
    .trim()
    .split(/\s+/)
    .some((part) => (Number.parseFloat(part) || 0) > 0);
}

function borderPresent(details: DesignRuntimeNodeDetails): boolean {
  const styles = style(details, "border-style");
  return (
    styles
      .split(/\s+/)
      .some((part) => part && part !== "none" && part !== "hidden") &&
    hasWidth(style(details, "border-width"))
  );
}

function outlinePresent(details: DesignRuntimeNodeDetails): boolean {
  const value = style(details, "outline-style");
  return (
    Boolean(value) &&
    value !== "none" &&
    hasWidth(style(details, "outline-width"))
  );
}

export function DesignStrokeSection({
  details,
  selection = [details],
  selectionCount = 1,
  disabled,
  card = false,
  renderField,
  onPreview,
  onCancelPreview,
  onCommit,
}: DesignStrokeSectionProps) {
  const confirmed: StrokeKind[] = [
    ...(borderPresent(details) ? (["border"] as const) : []),
    ...(outlinePresent(details) ? (["outline"] as const) : []),
  ];
  const [pending, showAdded] = useDesignAddedRow(details.oid, confirmed);
  const strokes: StrokeKind[] = pending ? (["border", "outline"] as const).filter((kind) => kind === pending || confirmed.includes(kind)) : confirmed;
  const shown = pending ? { ...details, styles: { ...details.styles, ...addedStrokeStyles(pending) } } : details;
  const clear = (kind: StrokeKind) =>
    designPaintRemovalStyles(kind, details.authoredStyleProperties);

  const remove = (kind: StrokeKind) =>
    onCommit(clear(kind), "stroke");

  const panel = useContext(DesignCardContext) === "panel";
  const add = (kind: StrokeKind = strokes.includes("border") ? "outline" : "border") => {
    if (!card) requestDesignPaintPicker(`${kind}-color`);
    showAdded(kind, Promise.resolve(addStroke(kind)));
  };
  const addStroke = (kind: StrokeKind) => {
    if (kind === "border") {
      return onCommit(
        {
          "border-width": "1px",
          "border-style": "solid",
          "border-color": DEFAULT_STROKE_COLOR,
        },
        "stroke",
      );
    }
    return onCommit(
      {
        "outline-width": "1px",
        "outline-style": "solid",
        "outline-color": DEFAULT_STROKE_COLOR,
        "outline-offset": "0px",
      },
      "stroke",
    );
  };

  useDesignSectionHidden(card ? { id: "stroke", written: true, field: "border-width", onAdd: () => add() } : undefined, strokes.length === 0, "Stroke");

  /** Moving a stroke between Inside and Outside rewrites it onto the other
   * CSS property in one transaction, keeping its weight, style and color. */
  const move = (kind: StrokeKind) => {
    const width = firstToken(style(details, `${kind}-width`)) || "1px";
    const lineStyle = firstToken(style(details, `${kind}-style`)) || "solid";
    const color = style(details, `${kind}-color`) || DEFAULT_STROKE_COLOR;
    if (kind === "border") {
      onCommit(
        {
          ...clear("border"),
          "outline-width": width,
          "outline-style": lineStyle,
          "outline-color": color,
          "outline-offset": "0px",
        },
        "stroke position",
      );
    } else {
      onCommit(
        {
          ...clear("outline"),
          "border-width": width,
          "border-style": lineStyle,
          "border-color": color,
        },
        "stroke position",
      );
    }
  };

  if (card) {
    return (["border", "outline"] as const).map((kind) => strokes.includes(kind) ? (
      <StrokeCardRow key={kind} kind={kind} details={shown} selection={selection} selectionCount={selectionCount} disabled={disabled} canMove={strokes.length < 2}
        renderField={renderField} onPreview={onPreview} onCancelPreview={onCancelPreview} onCommit={onCommit} onMove={() => move(kind)} onRemove={() => remove(kind)} />
    ) : panel ? <DesignPanelAddRow key={kind} label={strokeName(kind)} disabled={disabled} onAdd={() => add(kind)} /> : null);
  }
  return (
    <InspectorSection
      title="Stroke"
      empty={strokes.length === 0}
      data-design-stroke-section=""
      actions={
        <InspectorIconButton
          label="Add stroke"
          disabled={disabled || strokes.length >= 2}
          onClick={() => add()}
        >
          <Plus />
        </InspectorIconButton>
      }
    >
      {strokes.map((kind) => (
        <StrokeRows
          key={kind}
          kind={kind}
          details={shown}
          selection={selection}
          selectionCount={selectionCount}
          disabled={disabled}
          canMove={strokes.length < 2}
          renderField={renderField}
          onPreview={onPreview}
          onCancelPreview={onCancelPreview}
          onCommit={onCommit}
          onMove={() => move(kind)}
          onRemove={() => remove(kind)}
        />
      ))}
    </InspectorSection>
  );
}

const strokeName = (kind: StrokeKind) => kind === "border" ? "Stroke" : "Outline";

interface StrokeRowProps extends Omit<DesignStrokeSectionProps, "card" | "selection" | "selectionCount"> {
  kind: StrokeKind;
  /** One stroke can go from the inside to the outside; a second one is there. */
  canMove: boolean;
  onMove: () => void;
  onRemove: () => void;
  selection: readonly DesignRuntimeNodeDetails[];
  selectionCount: number;
}

function StrokeCardRow({
  kind, details, selection, selectionCount, disabled, canMove, renderField, onPreview, onCancelPreview, onCommit, onMove, onRemove,
}: StrokeRowProps) {
  const name = strokeName(kind), color = `${kind}-color`;
  const panel = useContext(DesignCardContext) === "panel";
  return (
    <DesignCardRow label={name}>
      <DesignColorField
        value={style(details, color) || DEFAULT_STROKE_COLOR}
        label={name}
        property={color}
        disabled={disabled}
        {...useDesignStyleToken(details, color)}
        mixed={designStyleMixed(selection, selectionCount, color)}
        onRemove={onRemove}
        onPreview={(value) => onPreview?.({ [color]: value })}
        onCancelPreview={onCancelPreview}
        onCommit={async (value) => {
          await onCommit({ [color]: value }, `${name} color`);
        }}
      />
      {renderField(`${name} weight`, `${kind}-width`, firstToken(style(details, `${kind}-width`)) || "0px", { compact: true, shortLabel: "" })}
      {panel ? (
        <>
          <Popover>
            <PopoverTrigger asChild>
              <InspectorIconButton label={`${name} settings`} disabled={disabled}><Ellipsis /></InspectorIconButton>
            </PopoverTrigger>
            <DesignPropertyPopover title={`${name} settings`} cardTitle={name} rows onEscapeKeyDown={keepDesignPopoverWhileEditing}>
              <DesignCardRow label="Place"><StrokePlaceSelect {...{ kind, name, selection, selectionCount, disabled, canMove, onMove }} /></DesignCardRow>
              <DesignCardRow label="Style"><StrokeStyleSelect {...{ kind, name, details, selection, selectionCount, disabled, onPreview, onCommit }} /></DesignCardRow>
              {kind === "border" ? (
                <>
                  <DesignCardRow label="Sides"><StrokeSidesSelect {...{ kind, name, details, selection, selectionCount, disabled, onPreview, onCommit }} /></DesignCardRow>
                  {BORDER_SIDES.map(([label, property]) => (
                    <React.Fragment key={property}>{renderField(label, property, style(details, property) || "0px", { whole: true, compact: true, row: true })}</React.Fragment>
                  ))}
                </>
              ) : renderField("Offset", "outline-offset", style(details, "outline-offset") || "0px", { compact: true, row: true })}
            </DesignPropertyPopover>
          </Popover>
          <DesignPanelMark kind="remove" label={name} disabled={disabled} onClick={onRemove} />
        </>
      ) : null}
    </DesignCardRow>
  );
}

type StrokeChoiceProps = Pick<StrokeRowProps, "kind" | "details" | "selection" | "selectionCount" | "disabled" | "onPreview" | "onCommit"> & { name: string };

/** Which sides a border draws, at the weight it has. */
function StrokeSidesSelect({ name, details, selection, selectionCount, disabled, onPreview, onCommit }: StrokeChoiceProps) {
  const sides = designStrokeSides(details);
  return (
    <InspectorSelect
      label={`${name} sides`}
      filterCompanion
      {...designMixedSelect(designValuesMixed(selection.map(designStrokeSides), selectionCount), sides,
        [...SIDE_OPTIONS, ...(sides === "custom" ? [{ value: "custom" as const, label: "Custom", disabled: true }] : [])])}
      disabled={disabled}
      onChange={(next) => {
        if (next === "custom" || next === DESIGN_MIXED_VALUE) return;
        const weight = BORDER_SIDES.map(([, property]) => Number.parseFloat(style(details, property)) || 0)
          .reduce((largest, width) => Math.max(largest, width), 0);
        const styles = designStrokeSideStyles(next as Exclude<DesignStrokeSides, "custom">, `${weight || 1}px`);
        onPreview?.(styles);
        onCommit(styles, `${name} sides`);
      }}
    />
  );
}

/** Inside is the border, outside the outline. */
function StrokePlaceSelect({ kind, name, selection, selectionCount, disabled, canMove, onMove }:
  Pick<StrokeRowProps, "kind" | "selection" | "selectionCount" | "disabled" | "canMove" | "onMove"> & { name: string }) {
  return (
    <InspectorSelect
      label={`${name} position`}
      {...designMixedSelect(designValuesMixed(selection.map((node) => (borderPresent(node) ? "border" : "outline")), selectionCount),
        kind === "border" ? "inside" : "outside", [{ value: "inside", label: "Inside" }, { value: "outside", label: "Outside" }])}
      disabled={disabled || !canMove}
      onChange={(value) => {
        if (value === DESIGN_MIXED_VALUE) return;
        if ((value === "outside") === (kind === "border")) onMove();
      }}
    />
  );
}

function StrokeStyleSelect({ kind, name, details, selection, selectionCount, disabled, onPreview, onCommit }: StrokeChoiceProps) {
  const property = `${kind}-style`;
  return (
    <InspectorSelect label={`${name} style`} disabled={disabled}
      {...designMixedSelect<string>(designStyleMixed(selection, selectionCount, property), firstToken(style(details, property)) || "solid", STROKE_STYLES)}
      onChange={(value) => {
        if (value === DESIGN_MIXED_VALUE) return;
        onPreview?.({ [property]: value });
        onCommit({ [property]: value }, `${name} style`);
      }} />
  );
}

function StrokeRows({
  kind,
  details,
  selection,
  selectionCount,
  disabled,
  canMove,
  renderField,
  onPreview,
  onCancelPreview,
  onCommit,
  onMove,
  onRemove,
}: StrokeRowProps) {
  const popoverSide = useDesignPopoverSide();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const name = strokeName(kind);
  const colorProperty = `${kind}-color`;
  const colorToken = useDesignStyleToken(details, colorProperty);
  const lineStyle = firstToken(style(details, `${kind}-style`)) || "solid";
  const mixed = (property: string) =>
    designStyleMixed(selection, selectionCount, property);
  return (
    <Popover open={settingsOpen} onOpenChange={setSettingsOpen}>
      <div
        className="relative flex min-w-0 flex-col gap-2"
        data-design-stroke={kind}
      >
        <div
          className={
            kind === "border"
              ? "grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_24px_24px] items-center gap-1"
              : "grid grid-cols-[minmax(0,1fr)_24px_24px] items-center gap-1"
          }
        >
          {renderField(
            `${name} weight`,
            `${kind}-width`,
            firstToken(style(details, `${kind}-width`)) || "0px",
            { icon: "stroke-weight" },
          )}
          {kind === "border" ? (
            <StrokeSidesSelect {...{ kind, name, details, selection, selectionCount, disabled, onPreview, onCommit }} />
          ) : null}
          <PopoverTrigger asChild>
            <InspectorIconButton label={`${name} settings`} disabled={disabled}>
              <Ellipsis />
            </InspectorIconButton>
          </PopoverTrigger>
          <InspectorIconButton
            label={`Remove ${name.toLocaleLowerCase()}`}
            disabled={disabled}
            onClick={onRemove}
          >
            <Minus />
          </InspectorIconButton>
          <InspectorPopoverAnchor />
        </div>
        <DesignColorField
          value={style(details, colorProperty) || DEFAULT_STROKE_COLOR}
          label={name}
          property={colorProperty}
          disabled={disabled}
          {...colorToken}
          mixed={mixed(colorProperty)}
          onPreview={(value) => onPreview?.({ [colorProperty]: value })}
          onCancelPreview={onCancelPreview}
          onCommit={async (value) => {
            await onCommit({ [colorProperty]: value }, `${name} color`);
          }}
        />
      </div>
      <PopoverContent
        data-design-popover=""
        onOpenAutoFocus={focusDesignPopoverSurface}
        side={popoverSide}
        align="start"
        sideOffset={8}
        padding="none"
        className="w-60"
        onEscapeKeyDown={keepDesignPopoverWhileEditing}
      >
        <div className="zd-popover">
          <div className="zd-popover-header">
            <span className="zd-popover-title">{name} settings</span>
          </div>
          <StrokePlaceSelect {...{ kind, name, selection, selectionCount, disabled, canMove, onMove }} />
          <InspectorSegmented
            label={`${name} style`}
            value={designMixedSegment(mixed(`${kind}-style`), lineStyle)}
            options={STROKE_STYLES}
            disabled={disabled}
            onChange={(value) => {
              const styles = { [`${kind}-style`]: value };
              onPreview?.(styles);
              onCommit(styles, `${name} style`);
            }}
          />
          {kind === "border" ? (
            <div className="grid grid-cols-2 gap-2">
              {BORDER_SIDES.map(([label, property]) =>
                renderField(
                  label,
                  property,
                  style(details, property) || "0px",
                  {
                    shortLabel: label[0],
                    whole: true,
                  },
                ),
              )}
            </div>
          ) : (
            renderField(
              "Offset",
              "outline-offset",
              style(details, "outline-offset") || "0px",
            )
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
