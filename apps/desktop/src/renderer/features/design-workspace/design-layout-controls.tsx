import React from "react";
import {
  AlignHorizontalJustifyStart,
  AlignHorizontalJustifyCenter,
  AlignHorizontalJustifyEnd,
  AlignVerticalJustifyStart,
  AlignVerticalJustifyCenter,
  AlignVerticalJustifyEnd,
  RotateQuarter,
  FlipHorizontal,
  FlipVertical,
  Ellipsis,
  AlignHorizontalDistributeCenter,
  AlignVerticalDistributeCenter,
  Maximize,
  Minimize,
  Shrink,
} from "./design-icons";
import type {
  DesignRuntimeChildrenLayout,
  DesignRuntimeNodeDetails,
} from "@zeros/protocol/design-runtime";

import { cn } from "../../shared/ui/cn";
import {
  Tooltip,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "../../shared/ui/primitives";
import {
  DesignCardRow,
  InspectorCheckboxRow,
  InspectorIconButton,
  InspectorSection,
  InspectorSegment,
  InspectorSelect,
  type InspectorGlyphName,
} from "./design-inspector-kit";
import { DesignSideRows } from "./design-auto-layout-controls";
import { DesignPanelGroup, DesignPanelSwitch } from "./design-style-panel";
import {
  designLayoutAbsolutePosition,
  designLayoutConstraint,
  designLayoutFieldValue,
  designLayoutPlacedByParent,
  type DesignLayoutAction,
  type DesignLayoutAxis,
  type DesignLayoutConstraint,
  type DesignLayoutFieldOptions,
} from "./design-layout-values";
import { designAutoLayoutFlow } from "./design-auto-layout-values";
import { readDesignComputedStyle } from "./design-style-values";

type RenderField = (
  label: string,
  property: string,
  value: string,
  options?: DesignLayoutFieldOptions,
) => React.ReactNode;

const ALIGNMENTS = [
  ["x", "start", "Align left", AlignHorizontalJustifyStart],
  ["x", "center", "Align horizontal centers", AlignHorizontalJustifyCenter],
  ["x", "end", "Align right", AlignHorizontalJustifyEnd],
  ["y", "start", "Align top", AlignVerticalJustifyStart],
  ["y", "center", "Align vertical centers", AlignVerticalJustifyCenter],
  ["y", "end", "Align bottom", AlignVerticalJustifyEnd],
] as const;

const ROTATE_AND_FLIP = [
  ["Rotate 90° clockwise", RotateQuarter, { type: "rotate", delta: 90 }],
  ["Flip horizontal", FlipHorizontal, { type: "flip", axis: "x" }],
  ["Flip vertical", FlipVertical, { type: "flip", axis: "y" }],
] as const;

const CONSTRAINT_LABELS: Record<
  DesignLayoutAxis,
  Record<Exclude<DesignLayoutConstraint, "stretch">, string> & { stretch: string }
> = {
  x: { start: "Left", end: "Right", center: "Center", stretch: "Left and right", scale: "Scale" },
  y: { start: "Top", end: "Bottom", center: "Center", stretch: "Top and bottom", scale: "Scale" },
};

const CONSTRAINT_ORDER: readonly DesignLayoutConstraint[] = [
  "start",
  "end",
  "center",
  "stretch",
  "scale",
];

/** One shared value for a multi-selection, else "mixed". */
function shared<T>(values: readonly T[]): T | "mixed" {
  const [first] = values;
  return values.every((value) => value === first) ? (first as T) : "mixed";
}

function PinnedEdges({
  x,
  y,
}: {
  x: DesignLayoutConstraint | "mixed";
  y: DesignLayoutConstraint | "mixed";
}) {
  // Which parent edges the layer keeps its distance from; Scale keeps none
  // fixed, so its pins show at both ends as shares of the parent.
  const on = (axis: DesignLayoutAxis, side: "start" | "end" | "center") => {
    const value = axis === "x" ? x : y;
    if (value === "mixed") return false;
    if (side === "center") return value === "center";
    return value === side || value === "stretch" || value === "scale";
  };
  const pinned = [
    on("x", "start") && "left",
    on("x", "end") && "right",
    on("y", "start") && "top",
    on("y", "end") && "bottom",
    (on("x", "center") || on("y", "center")) && "center",
  ].filter(Boolean);
  return (
    <div
      role="img"
      aria-label={`Pinned edges: ${pinned.length ? pinned.join(", ") : "none"}`}
      className="zd-constraint-pad relative grid size-16 shrink-0 grid-cols-3 grid-rows-3 rounded-lg"
    >
      <span
        aria-hidden="true"
        className="zd-constraint-box pointer-events-none absolute inset-5 rounded-sm"
      />
      {(
        [
          ["x", "start", "col-start-1 row-start-2"],
          ["x", "end", "col-start-3 row-start-2"],
          ["y", "start", "col-start-2 row-start-1"],
          ["y", "end", "col-start-2 row-start-3"],
        ] as const
      ).map(([axis, side, position]) => (
        <span
          key={`${axis}:${side}`}
          aria-hidden="true"
          className={cn(
            "zd-constraint-pin",
            position,
            on(axis, side) && "zd-constraint-pin-on",
          )}
        >
          <span
            className={cn(
              "rounded-full bg-current",
              axis === "x" ? "h-0.5 w-2.5" : "h-2.5 w-0.5",
            )}
          />
        </span>
      ))}
      <span
        aria-hidden="true"
        className="zd-constraint-pin col-start-2 row-start-2"
      >
        <span className="relative flex size-2.5 items-center justify-center">
          <span
            className={cn(
              "absolute h-0.5 w-2.5 rounded-full bg-current",
              on("x", "center") && "zd-constraint-pin-on",
            )}
          />
          <span
            className={cn(
              "absolute h-2.5 w-0.5 rounded-full bg-current",
              on("y", "center") && "zd-constraint-pin-on",
            )}
          />
        </span>
      </span>
    </div>
  );
}

/** Buttons that each do something once, in one ground. */
function ActionGroup({ label, disabled, actions, onAction }: {
  label: string; disabled: boolean;
  actions: readonly (readonly [string, React.ComponentType, DesignLayoutAction])[];
  onAction: (action: DesignLayoutAction) => void;
}) {
  return (
    <div role="group" aria-label={label} className="zd-segmented">
      {actions.map(([name, Icon, action]) => (
        <InspectorSegment key={name} label={name} tooltip={name} disabled={disabled} onClick={() => onAction(action)}>
          <Icon />
        </InspectorSegment>
      ))}
    </div>
  );
}

const alignActions = (axis: DesignLayoutAxis) => ALIGNMENTS.filter(([own]) => own === axis)
  .map(([, value, label, Icon]) => [label, Icon, { type: "align", axis, value, target: "self" } as const] as const);
const DISTRIBUTE = [
  ["Distribute horizontally", AlignHorizontalDistributeCenter, { type: "distribute", axis: "x", target: "self" }],
  ["Distribute vertically", AlignVerticalDistributeCenter, { type: "distribute", axis: "y", target: "self" }],
] as const;

/** What the rows of the full panel and its menu do with the selected layers, as
 * commands for ⌘K. */
export function designArrangeCommands({ details, layoutParents, frameSelected }: {
  details: DesignRuntimeNodeDetails; layoutParents?: readonly DesignRuntimeNodeDetails[]; frameSelected?: boolean;
}): { label: string; action: DesignLayoutAction }[] {
  const selection = layoutParents?.length ? layoutParents : [details], { loose, blocked } = arrangementOf(selection);
  const alone = selection.length === 1 && !frameSelected && loose.length === 1;
  const rows = [
    ...(alone || (loose.length > 1 && !blocked) ? [...alignActions("x"), ...alignActions("y")] : []),
    ...(loose.length > 2 && !blocked ? DISTRIBUTE : []),
    ...ROTATE_AND_FLIP,
    ...(!frameSelected && selection.every((node) => node.layout?.parentId) ? [["Resize to fill", Maximize, { type: "resize-fill" }] as const] : []),
  ];
  return rows.map(([label, , action]) => ({ label, action }));
}

/** Which selected layers can be aligned or spread: those their parent doesn't
 * place, together in one parent. */
function arrangementOf(selection: readonly DesignRuntimeNodeDetails[]) {
  const loose = selection.filter((node) => node.visible && node.layout?.parentId && !designLayoutPlacedByParent(node));
  const mixedParents = loose.length > 1 && new Set(loose.map((node) => node.layout?.parentId)).size > 1;
  return { loose, blocked: selection.length > 1 && (loose.length < 2 || mixedParents) };
}

/** Align and spread for several selected layers, on top of the card and the
 * full panel. */
export function DesignArrangeRows({ selection, disabled, onAction }: {
  selection: readonly DesignRuntimeNodeDetails[]; disabled: boolean; onAction: (action: DesignLayoutAction) => void;
}) {
  const { loose, blocked } = arrangementOf(selection);
  return loose.length < 2 ? null : <DesignArrangeActionRows spread={loose.length >= 3} disabled={disabled || blocked} onAction={onAction} />;
}

export function DesignArrangeActionRows({ spread, disabled, onAction }: {
  spread: boolean; disabled: boolean; onAction: (action: DesignLayoutAction) => void;
}) {
  return (
    <>
      <DesignCardRow label="Align" data-design-position-align="">
        <ActionGroup label="Align horizontally" disabled={disabled} actions={alignActions("x")} onAction={onAction} />
        <ActionGroup label="Align vertically" disabled={disabled} actions={alignActions("y")} onAction={onAction} />
      </DesignCardRow>
      {spread ? (
        <DesignCardRow label="Spread" data-design-position-distribute="">
          <ActionGroup label="Spread evenly" disabled={disabled} actions={DISTRIBUTE} onAction={onAction} />
        </DesignCardRow>
      ) : null}
    </>
  );
}

/** Position in the full panel: where the layer sits and what keeps it there. */
export function DesignPositionRows({ details, renderField, onAction, disabled, frameSelected, layoutParents }: {
  details: DesignRuntimeNodeDetails;
  renderField: RenderField;
  onAction: (action: DesignLayoutAction) => void;
  disabled: boolean;
  frameSelected?: boolean;
  layoutParents?: readonly DesignRuntimeNodeDetails[];
}) {
  const selection = layoutParents?.length ? layoutParents : [details];
  const placed = !frameSelected && selection.some(designLayoutPlacedByParent);
  const free = !frameSelected && !placed && selection.every((node) => node.layout?.parentId);
  const absolute = frameSelected ? null : designLayoutAbsolutePosition(selection);
  const field = (label: string, property: string, extra: DesignLayoutFieldOptions = {}) =>
    renderField(label, property, designLayoutFieldValue(details, property), { whole: true, compact: true, geometry: true, ...extra });
  const value = (property: string, fallback = "") => readDesignComputedStyle(details.styles, property) || fallback;
  return (
    <DesignPanelGroup title="Position" data-design-position-section="">
      {absolute ? (
        <DesignPanelSwitch label="Free in its frame" checked={absolute === "on"} mixed={absolute === "mixed"} disabled={disabled}
          data-design-position-absolute={absolute}
          onChange={() => onAction({ type: absolute === "on" ? "join-auto-layout" : "place-freely" })} />
      ) : null}
      {free && selection.length === 1 ? (
        <DesignCardRow label="Align" data-design-position-align="">
          <ActionGroup label="Align horizontally" disabled={disabled} actions={alignActions("x")} onAction={onAction} />
          <ActionGroup label="Align vertically" disabled={disabled} actions={alignActions("y")} onAction={onAction} />
        </DesignCardRow>
      ) : null}
      {placed ? null : <DesignCardRow label="Place">{field("X", "left")}{field("Y", "top")}</DesignCardRow>}
      <DesignCardRow label="Turn">
        {field("Rotation", "rotate")}
        <ActionGroup label="Rotate and flip" disabled={disabled} actions={ROTATE_AND_FLIP} onAction={onAction} />
      </DesignCardRow>
      {free ? (
        <>
          <DesignCardRow label="Stays at" data-design-layout-constraints="">
            {(["x", "y"] as const).map((axis) => {
              const kept = shared(selection.map((node) => designLayoutConstraint(node, axis)));
              return (
                <InspectorSelect key={axis} label={axis === "x" ? "Horizontal constraint" : "Vertical constraint"}
                  value={kept === "mixed" ? "" : kept} placeholder="Mixed" disabled={disabled}
                  options={CONSTRAINT_ORDER.map((constraint) => ({ value: constraint, label: CONSTRAINT_LABELS[axis][constraint] }))}
                  onChange={(next) => onAction({ type: "constraint", axis, value: next, target: "self" })} />
              );
            })}
          </DesignCardRow>
          {renderField("Order", "z-index", value("z-index", "auto"), { compact: true, whole: true, row: true })}
        </>
      ) : null}
      {frameSelected ? null : (
        <DesignSideRows name="Margin" property="margin" value={value} disabled={disabled}
          field={(label, property, fallback = "0px", linkedProperties, icon?: InspectorGlyphName, mixed = false) =>
            renderField(label, property, mixed ? "" : value(property, fallback), { linkedProperties, whole: true, compact: true, icon, placeholder: mixed ? "Mixed" : undefined })} />
      )}
    </DesignPanelGroup>
  );
}

/** Position: where the selected layer sits and what it keeps when its parent
 * resizes. Every action acts on the selected layers themselves; a layer of an
 * auto layout parent offers Absolute position, and its X and Y lock while
 * auto layout places it. */
export function DesignPositionSection({
  details,
  renderField,
  onAction,
  disabled,
  frameSelected,
  layoutParents,
}: {
  details: DesignRuntimeNodeDetails;
  renderField: RenderField;
  onAction: (action: DesignLayoutAction) => void;
  disabled: boolean;
  /** The frame's root: the canvas places it, so it has no pins. */
  frameSelected?: boolean;
  layoutParents?: readonly DesignRuntimeNodeDetails[];
}) {
  const selection = layoutParents?.length ? layoutParents : [details];
  const placed = !frameSelected && selection.some(designLayoutPlacedByParent);
  const free = !frameSelected && !placed && selection.every((node) => node.layout?.parentId);
  const { loose: arrangementSelection, blocked } = arrangementOf(selection);
  const arrangementDisabled = disabled || blocked;
  const absolute = frameSelected ? null : designLayoutAbsolutePosition(selection);
  const field = (label: string, property: string, extra: DesignLayoutFieldOptions = {}) =>
    renderField(label, property, designLayoutFieldValue(details, property), {
      whole: true,
      compact: true,
      geometry: true,
      ...extra,
    });
  const x = shared(selection.map((node) => designLayoutConstraint(node, "x")));
  const y = shared(selection.map((node) => designLayoutConstraint(node, "y")));
  // Fit to content sizes a free-layout container to its children; with auto
  // layout, Hug does that.
  const fits =
    (details.childrenLayout?.count ?? 0) > 0 && designAutoLayoutFlow(details) === "none";
  return (
    <InspectorSection
      title="Position"
      data-design-position-section=""
      actions={
        fits ? (
          <InspectorIconButton
            label="Fit to content"
            tooltip="Fit to content"
            disabled={disabled}
            onClick={() => onAction({ type: "resize-fit" })}
          >
            <Shrink />
          </InspectorIconButton>
        ) : null
      }
    >
      {absolute ? (
        <div
          data-design-position-absolute={absolute}
          {...(absolute === "off" ? { "data-design-position-placed": "" } : {})}
        >
          <InspectorCheckboxRow
            label="Absolute position"
            checked={absolute === "on"}
            mixed={absolute === "mixed"}
            disabled={disabled}
            title={absolute === "on"
              ? "Placed freely. Untick to let the parent's auto layout place it."
              : "Placed by its parent's auto layout. Tick to place it freely."}
            onChange={() => onAction({ type: absolute === "on" ? "join-auto-layout" : "place-freely" })}
          />
        </div>
      ) : null}
      {free || arrangementSelection.length >= 2 ? (
        <div
          data-design-position-align=""
          className="grid grid-cols-2 gap-2"
        >
          {(["x", "y"] as const).map((axis) => (
            <div
              key={axis}
              role="group"
              aria-label={axis === "x" ? "Align horizontally" : "Align vertically"}
              className="zd-segmented grid-cols-3"
            >
              {ALIGNMENTS.filter(([alignAxis]) => alignAxis === axis).map(
                ([, value, label, Icon]) => (
                  <Tooltip key={label} label={label}>
                    <button
                      type="button"
                      className="zd-segment"
                      aria-label={label}
                      disabled={arrangementDisabled}
                      onClick={() =>
                        onAction({ type: "align", axis, value, target: "self" })
                      }
                    >
                      <Icon />
                    </button>
                  </Tooltip>
                ),
              )}
            </div>
          ))}
        </div>
      ) : null}
      {(free ? selection.length >= 3 : arrangementSelection.length >= 3) ? (
        <div
          data-design-position-distribute=""
          className="grid grid-cols-2 gap-2"
        >
          {([
            ["x", "Distribute horizontally", AlignHorizontalDistributeCenter],
            ["y", "Distribute vertically", AlignVerticalDistributeCenter],
          ] as const).map(([axis, label, Icon]) => (
            <InspectorIconButton
              key={label}
              label={label}
              tooltip={label}
              disabled={arrangementDisabled}
              onClick={() =>
                onAction({ type: "distribute", axis, target: "self" })
              }
            >
              <Icon />
            </InspectorIconButton>
          ))}
        </div>
      ) : null}
      <div
        data-design-layout-geometry=""
        className="grid grid-cols-2 gap-2"
      >
        {field("X", "left", placed ? { disabled: true } : {})}
        {field("Y", "top", placed ? { disabled: true } : {})}
        {field("Rotation", "rotate")}
        <div
          className="zd-segmented grid-cols-3"
          role="group"
          aria-label="Rotate and flip"
        >
          {ROTATE_AND_FLIP.map(([label, Icon, action]) => (
            <Tooltip key={label} label={label}>
              <button
                type="button"
                className="zd-segment"
                aria-label={label}
                disabled={disabled}
                onClick={() => onAction(action)}
              >
                <Icon />
              </button>
            </Tooltip>
          ))}
        </div>
      </div>
      {free ? (
        <div
          data-design-layout-constraints=""
          className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2"
        >
          <PinnedEdges x={x} y={y} />
          <div className="flex min-w-0 flex-col gap-2">
            {(["x", "y"] as const).map((axis) => {
              const value = axis === "x" ? x : y;
              return (
                <InspectorSelect
                  key={axis}
                  label={axis === "x" ? "Horizontal constraint" : "Vertical constraint"}
                  value={value}
                  disabled={disabled}
                  options={[
                    ...(value === "mixed"
                      ? [{ value: "mixed", label: "Mixed", disabled: true }]
                      : []),
                    ...CONSTRAINT_ORDER.map((constraint) => ({
                      value: constraint,
                      label: CONSTRAINT_LABELS[axis][constraint],
                    })),
                  ]}
                  onChange={(next) =>
                    onAction({
                      type: "constraint",
                      axis,
                      value: next as DesignLayoutConstraint,
                      target: "self",
                    })
                  }
                />
              );
            })}
          </div>
        </div>
      ) : null}
      {free
        ? renderField(
            "Stacking order",
            "z-index",
            readDesignComputedStyle(details.styles, "z-index") || "auto",
            { compact: true, whole: true, shortLabel: "Z" },
          )
        : null}
    </InspectorSection>
  );
}

/** Layout's ⋯ menu: what acts on the selected container's children (align,
 * distribute, resize to fit) and Resize to fill on the layer itself. */
export function DesignLayoutArrangeMenu({
  details,
  onAction,
  disabled,
  frameSelected,
  autoLayout,
  childrenLayout = details.childrenLayout,
  canDistribute = (childrenLayout?.nodeIds.length ?? 0) >= 3,
}: {
  details: DesignRuntimeNodeDetails;
  onAction: (action: DesignLayoutAction) => void;
  disabled: boolean;
  frameSelected?: boolean;
  autoLayout: boolean;
  childrenLayout?: DesignRuntimeChildrenLayout;
  canDistribute?: boolean;
}) {
  // Auto layout already places the children; aligning them by hand there is
  // the Alignment pad's job, and Hug sizes the container to them.
  const showChildren = (childrenLayout?.count ?? 0) > 0 && !autoLayout;
  const fillable = !frameSelected && !!details.layout?.parentId;
  // A canvas frame has nothing to fill; beside its children's actions the
  // item stays, disabled, so the menu reads the same for every container.
  if (!showChildren && !fillable) return null;
  const unavailable = childrenLayout?.truncated
    ? "Select a smaller frame to arrange its children together"
    : showChildren && childrenLayout?.nodeIds.length === 0
      ? "Show a child layer to arrange it"
      : null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <InspectorIconButton
          label="More layout actions"
          tooltip={unavailable ?? "Arrange"}
          disabled={disabled}
        >
          <Ellipsis />
        </InspectorIconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-52">
        {showChildren ? (
          <>
            <DropdownMenuLabel>Children</DropdownMenuLabel>
            {ALIGNMENTS.map(([axis, value, label, Icon]) => (
              <DropdownMenuItem
                key={label}
                disabled={Boolean(unavailable)}
                onSelect={() => onAction({ type: "align", axis, value })}
              >
                <Icon />
                {label.replace("Align ", "Align children ")}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={Boolean(unavailable) || !canDistribute}
              onSelect={() => onAction({ type: "distribute", axis: "y" })}
            >
              <AlignVerticalDistributeCenter /> Distribute vertically
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={Boolean(unavailable) || !canDistribute}
              onSelect={() => onAction({ type: "distribute", axis: "x" })}
            >
              <AlignHorizontalDistributeCenter /> Distribute horizontally
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={Boolean(unavailable)}
              onSelect={() => onAction({ type: "resize-fit" })}
            >
              <Minimize /> Resize to fit
            </DropdownMenuItem>
          </>
        ) : null}
        {fillable || showChildren ? (
          <>
            {showChildren ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem
              disabled={!fillable}
              onSelect={() => onAction({ type: "resize-fill" })}
            >
              <Maximize /> Resize to fill
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
