// ============================================
// COMPONENT: DesignStyleEditor
// PURPOSE: Figma-grade element styling over authored CSS, one section per
//          concern in designStyleSectionOrder. An empty section is one row
//          with a plus; Typography on a non-text layer and Transform are
//          added from Add property
// USED IN: DesignInspector for the exact selected data-oid
// ============================================

import React, { useContext, useState } from "react";
import { Blend, Minus, Plus } from "./design-icons";

import type { DesignStyleClient } from "./design-workspace-client";
import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Button,
  Popover,
  PopoverTrigger,
  toast,
} from "../../shared/ui/primitives";
import { cn } from "../../shared/ui/cn";
import { DesignColorField, requestDesignPaintPicker } from "./design-color-picker";
import {
  DesignEffectsSection,
  DesignTransformSection,
} from "./design-effect-editor";
import { DesignAdvancedStyleSection } from "./design-advanced-style-section";
import { DESIGN_OBJECT_FIT_TAGS } from "./design-style-advanced";
import {
  DesignAddableSections,
  DesignAddPropertyRow,
  useDesignAddedRow,
  useDesignSectionHidden,
} from "./design-addable-sections";
import { DesignAutoLayoutControls } from "./design-auto-layout-controls";
import { designAutoLayoutFlow } from "./design-auto-layout-values";
import { designWorkspaceView } from "./state/design-workspace-ui";
import { useOfferedDesignCommands } from "./state/design-offered-commands";
import {
  designArrangeCommands,
  DesignArrangeRows,
  DesignLayoutArrangeMenu,
  DesignPositionRows,
  DesignPositionSection,
} from "./design-layout-controls";
import { designLayoutChildrenSummary } from "./design-layout-children";
import { designFillIsEmpty, DesignFillEditor } from "./design-fill-editor";
import { parseDesignGradient } from "./design-fill-values";
import {
  DesignCardContext,
  DesignCardRow,
  DesignPropertyPopover,
  InspectorGlyph,
  InspectorGroup,
  InspectorIconButton,
  InspectorSection,
  InspectorSelect,
} from "./design-inspector-kit";
import { designRuntimeLayerLabel } from "./design-layer-label";
import {
  type DesignLayoutAction,
  type DesignLayoutFieldOptions,
} from "./design-layout-values";
import { DesignStrokeSection } from "./design-stroke-editor";
import {
  designPaintRemovalStyles,
  isDesignRuntimeStylePropertyAuthored,
  isDesignRuntimeStylePropertyDirectlyAuthored,
  readDesignComputedStyle,
} from "./design-style-values";
import { DesignPanelAddRow, DesignPanelGroup, DesignPanelMark } from "./design-style-panel";
import { DesignTypographyGroup, DesignTypographyRows, DesignTypographySection } from "./design-typography-editor";
import { useDesignStyleToken } from "./design-style-provenance";
import { useDesignLivePreviewValue } from "./state/design-live-preview";
import {
  designStyleSectionOrder,
  type DesignStyleSectionId,
} from "./design-style-sections";
import { designMixedSelect, designStyleMixed } from "./design-style-mixed";

interface DesignLivePreviewOwner {
  workspaceId: string;
  frame: string;
  nodeId: string;
}

interface DesignStyleEditorProps extends DesignStyleClient {
  details: DesignRuntimeNodeDetails;
  /** `size`: an instance is sized from outside, never styled. `look`: what
   * layers in different frames share, so neither place nor size. */
  only?: "size" | "look";
  /** An axis a control drives shows that control in Size. */
  boundSize?: { x?: React.ReactNode; y?: React.ReactNode };
  livePreviewOwner?: DesignLivePreviewOwner;
  renderField: (
    label: string,
    property: string,
    value: string,
    options?: DesignLayoutFieldOptions,
  ) => React.ReactNode;
  frameSelected?: boolean;
  componentMainSelected?: boolean;
  /** Every selected layer whose details are loaded. */
  layoutParents?: readonly DesignRuntimeNodeDetails[];
  /** How many layers are selected, loaded or not. */
  selectionCount?: number;
  disabled?: boolean;
  active?: boolean;
  /** Whether a change is taken right now: not while a new selection settles. */
  ready?: () => boolean;
}

const BLEND_MODES = [
  ["normal", "Normal"],
  ["darken", "Darken"],
  ["multiply", "Multiply"],
  ["color-burn", "Color burn"],
  ["lighten", "Lighten"],
  ["screen", "Screen"],
  ["color-dodge", "Color dodge"],
  ["overlay", "Overlay"],
  ["soft-light", "Soft light"],
  ["hard-light", "Hard light"],
  ["difference", "Difference"],
  ["exclusion", "Exclusion"],
  ["hue", "Hue"],
  ["saturation", "Saturation"],
  ["color", "Color"],
  ["luminosity", "Luminosity"],
] as const;

/** Menu groups mirror Figma's: normal, darken, lighten, contrast, compare,
 * component. A divider precedes each group's first mode. */
const BLEND_GROUP_STARTS = new Set([
  "darken",
  "lighten",
  "overlay",
  "difference",
  "hue",
]);

const EASINGS = [
  { value: "linear", label: "Linear" },
  { value: "ease", label: "Ease" },
  { value: "ease-in", label: "Ease in" },
  { value: "ease-out", label: "Ease out" },
  { value: "ease-in-out", label: "Ease in out" },
] as const;

/** A new frame fill starts white, as in Figma. Authored CSS, not chrome. */
const NEW_FILL_COLOR = "#FFFFFF"; // check:ui ignore-line -- authored CSS default
const FILL = ["fill"] as const, NO_FILL: readonly "fill"[] = [];

/** 0.2s as 200ms, as its own page shows it. */
const milliseconds = (duration: string) => duration.replace(/(-?[\d.]+)s\b/g, (_, seconds: string) => `${Math.round(Number(seconds) * 1_000)}ms`);

const CORNERS = [
  ["Top left", "border-top-left-radius", "radius-tl"],
  ["Top right", "border-top-right-radius", "radius-tr"],
  ["Bottom left", "border-bottom-left-radius", "radius-bl"],
  ["Bottom right", "border-bottom-right-radius", "radius-br"],
] as const;

function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "The style could not be updated.";
}

function styleValue(
  details: DesignRuntimeNodeDetails,
  property: string,
  fallback = "",
): string {
  return readDesignComputedStyle(details.styles, property) || fallback;
}

function LiveTransformSection(
  props: Omit<React.ComponentProps<typeof DesignTransformSection>, "value"> & {
    owner?: DesignLivePreviewOwner;
    confirmed: string;
    active: boolean;
  },
) {
  const { owner, confirmed, active, ...rest } = props;
  const liveValue = useDesignLivePreviewValue(
    owner?.workspaceId ?? "",
    owner?.frame ?? "",
    owner?.nodeId ?? "",
    "transform",
    active,
  );
  return (
    <DesignTransformSection
      {...rest}
      value={
        owner && liveValue !== undefined ? (liveValue ?? "none") : confirmed
      }
    />
  );
}

export function DesignStyleEditor({
  details,
  only,
  boundSize,
  livePreviewOwner,
  renderField,
  onPreviewStyles,
  onCancelStylePreview,
  onCommitStyles,
  onLayoutAction,
  frameSelected,
  componentMainSelected,
  layoutParents,
  selectionCount = 1,
  ready,
  disabled = false,
  active = true,
}: DesignStyleEditorProps) {
  // The small card has the rows of this kind of layer, and of the rest only
  // what is in use; the full panel has them all.
  const form = useContext(DesignCardContext), card = form === "card";
  const commit = (styles: Record<string, string | null>, label: string) => {
    // Selects and segmented controls do not emit a separate drag/change
    // preview. Mirror their choice into the mounted runtime immediately while
    // the ordered source mutation persists in the background.
    void onPreviewStyles?.(styles).catch(() => {});
    const task = onCommitStyles(styles);
    void task.catch((error) => {
      toast.error(`Couldn’t update ${label.toLocaleLowerCase()}`, {
        description: errorMessage(error),
      });
    });
    return task;
  };
  const preview = (styles: Record<string, string | null>) =>
    void onPreviewStyles?.(styles).catch(() => {});
  const cancelPreview = () => void onCancelStylePreview?.().catch(() => {});
  const isAuthored = (property: string) =>
    isDesignRuntimeStylePropertyAuthored(
      details.authoredStyleProperties,
      property,
      styleValue(details, property),
    );

  const textLayer = designRuntimeLayerLabel(details) === "Text";
  const radii = CORNERS.map(([, property]) =>
    styleValue(details, property, "0px"),
  );
  const [cornersOpen, setCornersOpen] = useState(false);
  const cornersDiffer = radii.some((radius) => radius !== radii[0]);
  const independentCorners = cornersOpen || cornersDiffer;
  const blendMode = styleValue(details, "mix-blend-mode", "normal");

  const fillImage = styleValue(details, "background-image", "none");
  const authoredFillImage = details.authoredStyles?.["background-image"]?.value;
  const editableFillImage =
    authoredFillImage && parseDesignGradient(authoredFillImage)
      ? authoredFillImage
      : fillImage;
  const fillProperty = textLayer ? "color" : "background-color";
  const fillToken = useDesignStyleToken(details, fillProperty);
  const selection = layoutParents ?? [details];
  const textBackgroundMixed = designStyleMixed(
    selection,
    selectionCount,
    "background-color",
  );
  const textBackgroundColor = styleValue(
    details,
    "background-color",
    "transparent",
  );
  const textBackgroundToken = useDesignStyleToken(details, "background-color");
  const textBackgroundSet =
    details.authoredStyles?.["background-color"] !== undefined ||
    isDesignRuntimeStylePropertyDirectlyAuthored(
      details.authoredStyleProperties,
      "background-color",
    ) ||
    !designFillIsEmpty(textBackgroundColor, "none");
  const textBackgroundVisible =
    textLayer && details.textEditable === true && !textBackgroundMixed && textBackgroundSet;
  const confirmedFillColor = styleValue(
    details,
    fillProperty,
    textLayer ? "currentColor" : "transparent",
  );
  const [pendingFill, showAddedFill] = useDesignAddedRow(
    details.oid, designFillIsEmpty(textBackgroundColor, editableFillImage) ? NO_FILL : FILL,
  );
  const fillAdding = !textLayer && pendingFill !== null;
  const fillColor = fillAdding ? NEW_FILL_COLOR : confirmedFillColor;
  const fillMixed = designStyleMixed(
    selection,
    selectionCount,
    textLayer ? ["color"] : ["background-color", "background-image"],
  );
  // A fill the user authored stays a row even at 0% (so a popover editing it
  // stays open); only an unauthored, fully transparent background is empty.
  // Differing fills are one Mixed row, even when the first layer has none.
  const fillEmpty =
    !fillAdding &&
    !textLayer &&
    !fillMixed &&
    designFillIsEmpty(fillColor, editableFillImage) &&
    !isAuthored("background-color") &&
    !isAuthored("background-image");
  // Until fills are a true stack, Add appears only where the write cannot
  // replace an authored or visible solid fill on any selected layer.
  const fillCanAdd =
    !textLayer &&
    selection.every((node) => {
      const color = styleValue(node, "background-color", "transparent");
      return (
        designFillIsEmpty(color, "none") &&
        !isDesignRuntimeStylePropertyAuthored(
          node.authoredStyleProperties,
          "background-color",
          color,
        )
      );
    });

  const addFill = () => {
    if (fillEmpty) requestDesignPaintPicker("background-color");
    const save = commit({ "background-color": NEW_FILL_COLOR }, "fill");
    if (fillEmpty) showAddedFill("fill", save);
  };

  // The ground under a text's words, as a button or a badge has one.
  const groundAdding = textLayer && pendingFill !== null;
  const groundEmpty = textLayer && !groundAdding && !textBackgroundSet && !textBackgroundMixed && designFillIsEmpty(textBackgroundColor, editableFillImage);
  const addGround = () => {
    requestDesignPaintPicker("background-color");
    showAddedFill("fill", commit({ "background-color": NEW_FILL_COLOR }, "background"));
  };

  const removeFill = () => commit(designPaintRemovalStyles("fill", details.authoredStyleProperties), "fill");

  // What the card leaves out is offered by the plus in its head.
  const rows = card && only !== "size";
  const radiusMixed = designStyleMixed(selection, selectionCount, CORNERS.map(([, property]) => property));
  const radiusUnused = radii.every((radius) => radius === "0px") && !radiusMixed
    && !isAuthored("border-top-left-radius") && !DESIGN_OBJECT_FIT_TAGS.has(details.tag);
  const opacityUnused = styleValue(details, "opacity", "1") === "1" && !designStyleMixed(selection, selectionCount, "opacity");
  useDesignSectionHidden(rows && fillCanAdd ? { id: "fill", written: true, onAdd: addFill } : undefined, fillEmpty, "Fill");
  useDesignSectionHidden(rows && textLayer ? { id: "background", written: true, onAdd: addGround } : undefined, groundEmpty, "Background");
  const radiusHidden = useDesignSectionHidden(rows ? { id: "radius", field: "border-radius" } : undefined, radiusUnused, "Radius");
  const opacityHidden = useDesignSectionHidden(rows ? { id: "opacity", field: "opacity" } : undefined, opacityUnused, "Opacity");

  const transitionDuration = styleValue(details, "transition-duration", "0s");
  const transitionActive =
    isAuthored("transition-property") ||
    isAuthored("transition-duration") ||
    transitionDuration
      .split(",")
      .some((duration) => (Number.parseFloat(duration) || 0) > 0);

  const addTransition = () =>
    commit(
      {
        "transition-property": "all",
        "transition-duration": "200ms",
        "transition-timing-function": "ease-out",
      },
      "transition",
    );

  const layoutAction = (action: DesignLayoutAction) => {
    void onLayoutAction(action).catch((error) =>
      toast.error("Couldn’t update layout", {
        description: errorMessage(error),
      }),
    );
  };
  // The panel shows one frame; what is selected in another one stays as it is.
  const oneFrame = () => !livePreviewOwner || designWorkspaceView(livePreviewOwner.workspaceId).selectedTargets.every(({ frame }) => frame === livePreviewOwner.frame);
  useOfferedDesignCommands(form !== false && active && !disabled && !only, () =>
    (oneFrame() ? designArrangeCommands({ details, layoutParents, frameSelected }) : []).map(({ label, action }) => ({
      id: `arrange-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, label, selection: true, keywords: ["arrange", "position"], run: () => layoutAction(action),
    })), ready);
  const layoutProps = {
    boundSize, details, livePreviewOwner, renderField, disabled, active, frameSelected, componentMainSelected, layoutParents, selectionCount,
    onAction: layoutAction,
  };
  const arrangeMenu = (
    <DesignLayoutArrangeMenu
      details={details}
      disabled={disabled}
      frameSelected={frameSelected}
      autoLayout={designAutoLayoutFlow(details) !== "none"}
      childrenLayout={
        layoutParents
          ? designLayoutChildrenSummary(layoutParents)
          : details.childrenLayout
      }
      canDistribute={layoutParents?.some(
        (parent) => (parent.childrenLayout?.nodeIds.length ?? 0) >= 3,
      )}
      onAction={layoutAction}
    />
  );
  const fitSelect = (
    <InspectorSelect
      label="Fit"
      value={styleValue(details, "object-fit", "fill")}
      disabled={disabled}
      options={[
        { value: "fill", label: "Stretch" },
        { value: "contain", label: "Fit" },
        { value: "cover", label: "Fill" },
        { value: "none", label: "None" },
        { value: "scale-down", label: "Scale down" },
      ]}
      onChange={(value) =>
        commit({ "object-fit": value }, "object fit")
      }
    />
  );
  const removeTransition = () =>
    commit(
      {
        "transition-property": null,
        "transition-duration": null,
        "transition-delay": null,
        "transition-timing-function": null,
      },
      "transition",
    );
  const easingSelect = (
    <InspectorSelect
      label="Easing"
      value={styleValue(details, "transition-timing-function", "ease")}
      disabled={disabled}
      options={EASINGS}
      onChange={(value) =>
        commit({ "transition-timing-function": value }, "easing")
      }
    />
  );
  const row = (label: string, property: string, fallback: string, options?: DesignLayoutFieldOptions) =>
    renderField(label, property, styleValue(details, property, fallback), { compact: true, row: true, ...options });
  const calm = {
    details, selection, selectionCount, disabled, textLayer, renderField, card: true, onPreview: preview, onCancelPreview: cancelPreview, onCommit: commit,
  };
  const fillEditor = textLayer ? null : (
    <DesignFillEditor color={fillColor} image={fillImage} editableImage={editableFillImage} {...fillToken}
      position={styleValue(details, "background-position", "0% 0%")} size={styleValue(details, "background-size", "auto")}
      repeat={styleValue(details, "background-repeat", "repeat")} disabled={disabled} mixed={fillMixed} onRemove={() => void removeFill()}
      onPreview={preview} onCancelPreview={cancelPreview} onCommit={(styles) => commit(styles, "fill")} />
  );
  const ground = (
    <DesignFillEditor color={groundAdding ? NEW_FILL_COLOR : textBackgroundColor} image={fillImage} editableImage={editableFillImage} {...textBackgroundToken}
      position={styleValue(details, "background-position", "0% 0%")} size={styleValue(details, "background-size", "auto")}
      repeat={styleValue(details, "background-repeat", "repeat")} disabled={disabled} mixed={textBackgroundMixed} onRemove={() => void removeFill()} name="Background"
      onPreview={preview} onCancelPreview={cancelPreview}
      // A color replaces a gradient. Where there is none, it alone is written.
      onCommit={({ "background-image": painted, ...styles }) => commit(painted === undefined || painted === "none" && fillImage === "none" ? styles : { ...styles, "background-image": painted }, "background")} />
  );
  if (form === "panel") {
    const layout = <DesignAutoLayoutControls {...layoutProps} only={only === "size" ? "panel-size" : "panel"} arrange={arrangeMenu} onCommit={(styles) => commit(styles, "layout")} />;
    if (only === "size") return <div data-design-style-editor="" className="contents">{layout}</div>;
    const blend = (property: string) => designMixedSelect<string>(designStyleMixed(selection, selectionCount, property), styleValue(details, property, "normal"),
      BLEND_MODES.map(([value, label]) => ({ value, label })));
    const text = <DesignTypographyGroup {...calm} isAuthored={isAuthored} />;
    const corner = ([label, property, icon]: (typeof CORNERS)[number]) => (
      <React.Fragment key={property}>{row(`${label} radius`, property, "0px", { whole: true, row: false, icon })}</React.Fragment>
    );
    const corners = (
      <InspectorIconButton label="Independent corners" tooltip={independentCorners ? "One radius" : "Each corner for itself"} pressed={independentCorners} disabled={disabled}
        onClick={() => {
          if (cornersDiffer) commit({ "border-radius": radii[0] ?? "0px" }, "radius");
          setCornersOpen(!independentCorners);
        }}>
        <InspectorGlyph name="corners" />
      </InspectorIconButton>
    );
    return (
      <div data-design-style-editor="" className="contents">
        {selectionCount > 1 && !only ? <DesignArrangeRows selection={selection} disabled={disabled} onAction={layoutAction} /> : null}
        {textLayer ? text : null}
        {DESIGN_OBJECT_FIT_TAGS.has(details.tag) ? (
          <DesignPanelGroup title="Picture">
            <DesignCardRow label="Fit">{fitSelect}</DesignCardRow>
            {row("Shows", "object-position", "50% 50%")}
          </DesignPanelGroup>
        ) : null}
        {only ? null : (
          <>
            {layout}
            <DesignPositionRows details={details} renderField={renderField} disabled={disabled} frameSelected={frameSelected} layoutParents={layoutParents} onAction={layoutAction} />
          </>
        )}
        <DesignPanelGroup title="Look" data-design-appearance-section="">
          {textLayer ? groundEmpty ? <DesignPanelAddRow label="Background" disabled={disabled} onAdd={addGround} /> : (
            <DesignCardRow label="Background">
              {ground}
              <DesignPanelMark kind="remove" label="Background" disabled={disabled} onClick={() => void removeFill()} />
            </DesignCardRow>
          ) : fillEmpty ? <DesignPanelAddRow label="Fill" disabled={disabled || !fillCanAdd} onAdd={addFill} /> : (
            <DesignCardRow label="Fill">
              {fillEditor}
              {/* A color can still go under a gradient. */}
              {fillCanAdd && !fillAdding && !fillMixed ? <DesignPanelMark kind="add" label="Fill" disabled={disabled} onClick={addFill} /> : null}
              <DesignPanelMark kind="remove" label="Fill" disabled={disabled} onClick={() => void removeFill()} />
            </DesignCardRow>
          )}
          {!textLayer && blend("background-blend-mode").value !== "normal" ? (
            <DesignCardRow label="Fill blend">
              <InspectorSelect label="Fill blend" {...blend("background-blend-mode")} disabled={disabled} onChange={(value) => commit({ "background-blend-mode": value }, "fill blend")} />
            </DesignCardRow>
          ) : null}
          {independentCorners ? (
            <>
              <DesignCardRow label="Radius">{CORNERS.slice(0, 2).map(corner)}{corners}</DesignCardRow>
              <DesignCardRow label="">{CORNERS.slice(2).map(corner)}<span className="w-6 shrink-0" aria-hidden="true" /></DesignCardRow>
            </>
          ) : <DesignCardRow label="Radius">{row("Radius", "border-radius", "0px", { whole: true, row: false, shortLabel: "" })}{corners}</DesignCardRow>}
          <DesignStrokeSection {...calm} />
          <DesignEffectsSection {...calm} group="shadow" isAuthored={isAuthored} />
          <DesignEffectsSection {...calm} group="blur" isAuthored={isAuthored} />
          {row("Opacity", "opacity", "1", { percentage: true })}
          <DesignCardRow label="Blend">
            <InspectorSelect label="Blend mode" {...blend("mix-blend-mode")} disabled={disabled}
              onChange={(value) => commit({ "mix-blend-mode": value }, "blend mode")} />
          </DesignCardRow>
        </DesignPanelGroup>
        {textLayer ? null : text}
        <DesignPanelGroup title="Motion">
          <LiveTransformSection owner={livePreviewOwner} active={active} confirmed={styleValue(details, "transform", "none")} details={details} disabled={disabled}
            isAuthored={isAuthored} renderField={renderField} onPreview={preview} onCancelPreview={cancelPreview} onCommit={commit} />
          {transitionActive ? (
            <DesignCardRow label="Transition" data-design-transition-section="">
              <Popover>
                <PopoverTrigger asChild>
                  <Button variant="ghost" size="compact" className="zd-field zd-card-word" disabled={disabled} aria-label="Edit transition">{milliseconds(transitionDuration)}</Button>
                </PopoverTrigger>
                <DesignPropertyPopover title="Transition" rows onRemove={() => void removeTransition()} disabled={disabled}>
                  {row("Property", "transition-property", "all")}
                  {row("Duration", "transition-duration", "0s")}
                  {row("Delay", "transition-delay", "0s")}
                  <DesignCardRow label="Easing">{easingSelect}</DesignCardRow>
                </DesignPropertyPopover>
              </Popover>
              <DesignPanelMark kind="remove" label="Transition" disabled={disabled} onClick={() => void removeTransition()} />
            </DesignCardRow>
          ) : <DesignPanelAddRow label="Transition" disabled={disabled} onAdd={() => void addTransition()} />}
        </DesignPanelGroup>
        <DesignAdvancedStyleSection details={details} renderField={renderField} onCommit={commit} disabled={disabled} />
      </div>
    );
  }
  if (card) {
    return (
      <div data-design-style-editor="" className="contents">
        {selectionCount > 1 && !only ? <DesignArrangeRows selection={selection} disabled={disabled} onAction={layoutAction} /> : null}
        {textLayer && only !== "size" ? <DesignTypographyRows {...calm} /> : null}
        {only === "look" ? null : (
          <DesignAutoLayoutControls {...layoutProps} only={only === "size" ? "card-size" : "card"} onCommit={(styles) => commit(styles, "layout")} />
        )}
        {only === "size" ? null : (
          <>
            {textLayer ? (
              <DesignCardRow label="Color">
                <DesignColorField value={fillColor} label="Color" property="color" disabled={disabled} {...fillToken} mixed={fillMixed}
                  onPreview={(color) => preview({ color })} onCancelPreview={cancelPreview} onCommit={(color) => commit({ color }, "text fill")} />
              </DesignCardRow>
            ) : fillEmpty ? null : (
              <DesignCardRow label="Fill">{fillEditor}</DesignCardRow>
            )}
            {groundEmpty || !textLayer ? null : <DesignCardRow label="Background">{ground}</DesignCardRow>}
            {radiusHidden ? null
              : cornersDiffer ? (
                <DesignCardRow label="Radius">
                  {CORNERS.map(([label, property]) => (
                    <React.Fragment key={property}>
                      {row(`${label} radius`, property, "0px", { whole: true, row: false, shortLabel: "" })}
                    </React.Fragment>
                  ))}
                </DesignCardRow>
              ) : row("Radius", "border-radius", "0px", { whole: true })}
            <DesignStrokeSection {...calm} />
            <DesignEffectsSection {...calm} group="shadow" isAuthored={isAuthored} />
            <DesignEffectsSection {...calm} group="blur" isAuthored={isAuthored} />
            {opacityHidden ? null : row("Opacity", "opacity", "1", { percentage: true })}
          </>
        )}
      </div>
    );
  }
  if (only === "size") {
    return (
      <InspectorSection title="Size" data-design-size-section="">
        <DesignAutoLayoutControls
          only="size"
          {...layoutProps}
          onCommit={(styles) => commit(styles, "size")}
        />
      </InspectorSection>
    );
  }
  const sections: Partial<Record<DesignStyleSectionId, React.ReactNode>> = {};
  sections.position = (
    <DesignPositionSection
      details={details}
      renderField={renderField}
      disabled={disabled}
      frameSelected={frameSelected}
      layoutParents={layoutParents}
      onAction={layoutAction}
    />
  );
  sections.layout = (
      <InspectorSection
        title="Layout"
        data-design-layout-section=""
        actions={arrangeMenu}
      >
        <DesignAutoLayoutControls
          {...layoutProps}
          onCommit={(styles) => commit(styles, "layout")}
        />
        {DESIGN_OBJECT_FIT_TAGS.has(details.tag) ? (
          <div className="grid grid-cols-2 gap-2">
            {fitSelect}
            {renderField(
              "Object",
              "object-position",
              styleValue(details, "object-position", "50% 50%"),
            )}
          </div>
        ) : null}
      </InspectorSection>
  );
  sections.appearance = (
      <InspectorSection
        title="Appearance"
        data-design-appearance-section=""
        actions={
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <InspectorIconButton
                label="Blend mode"
                tooltip={`Blend · ${
                  BLEND_MODES.find(([value]) => value === blendMode)?.[1] ??
                  blendMode
                }`}
                pressed={blendMode !== "normal"}
                disabled={disabled}
              >
                <Blend />
              </InspectorIconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              <DropdownMenuLabel>Blend mode</DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={blendMode}
                onValueChange={(value) =>
                  commit({ "mix-blend-mode": value }, "blend mode")
                }
              >
                {BLEND_MODES.map(([value, label]) => (
                  <React.Fragment key={value}>
                    {BLEND_GROUP_STARTS.has(value) ? (
                      <DropdownMenuSeparator />
                    ) : null}
                    <DropdownMenuRadioItem value={value}>
                      {label}
                    </DropdownMenuRadioItem>
                  </React.Fragment>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        }
      >
        <div className="grid grid-cols-2 items-start gap-2">
          <InspectorGroup label="Opacity">
            {renderField(
              "Opacity",
              "opacity",
              styleValue(details, "opacity", "1"),
              { percentage: true, compact: true, icon: "opacity" },
            )}
          </InspectorGroup>
          {!textLayer ? (
            <InspectorGroup label="Corner radius">
              <div className="grid grid-cols-[minmax(0,1fr)_28px] gap-1">
                {renderField(
                  "Radius",
                  "border-radius",
                  cornersDiffer
                    ? ""
                    : styleValue(details, "border-radius", "0px"),
                  {
                    compact: true,
                    icon: "radius",
                    whole: true,
                    placeholder: cornersDiffer ? "Mixed" : undefined,
                  },
                )}
                <InspectorIconButton
                  label="Independent corners"
                  tooltip="Independent corners"
                  size="row"
                  pressed={independentCorners}
                  disabled={disabled}
                  onClick={() => {
                    if (cornersDiffer) {
                      commit({ "border-radius": radii[0] ?? "0px" }, "radius");
                      setCornersOpen(false);
                      return;
                    }
                    setCornersOpen((current) => !current);
                  }}
                >
                  <InspectorGlyph name="corners" />
                </InspectorIconButton>
              </div>
            </InspectorGroup>
          ) : null}
        </div>
        {!textLayer && independentCorners ? (
          <div className="grid grid-cols-2 gap-2">
            {CORNERS.slice(0, 2).map(([label, property, glyph]) => (
              <React.Fragment key={property}>
                {renderField(
                  label,
                  property,
                  styleValue(details, property, "0px"),
                  {
                    compact: true,
                    whole: true,
                    icon: glyph,
                  },
                )}
              </React.Fragment>
            ))}
            {CORNERS.slice(2).map(([label, property, glyph]) => (
              <React.Fragment key={property}>
                {renderField(
                  label,
                  property,
                  styleValue(details, property, "0px"),
                  {
                    compact: true,
                    whole: true,
                    icon: glyph,
                  },
                )}
              </React.Fragment>
            ))}
          </div>
        ) : null}
      </InspectorSection>
  );
  sections.fill = (
      <InspectorSection
        title="Fill"
        empty={fillEmpty}
        data-design-fill-section=""
        actions={
          fillCanAdd ? (
            <InspectorIconButton
              label="Add fill"
              disabled={disabled}
              onClick={addFill}
            >
              <Plus />
            </InspectorIconButton>
          ) : null
        }
      >
        <div
          className={cn(
            "grid min-w-0 items-center gap-1",
            textLayer
              ? "grid-cols-[minmax(0,1fr)_auto]"
              : "grid-cols-[minmax(0,1fr)_auto]",
          )}
        >
          {textLayer ? (
            <DesignColorField
              value={fillColor}
              label="Fill"
              property="color"
              disabled={disabled}
              {...fillToken}
              mixed={fillMixed}
              onPreview={(color) => preview({ color })}
              onCancelPreview={cancelPreview}
              onCommit={(color) => commit({ color }, "text fill")}
            />
          ) : (
            <DesignFillEditor
              color={fillColor}
              image={fillImage}
              editableImage={editableFillImage}
              {...fillToken}
              position={styleValue(details, "background-position", "0% 0%")}
              size={styleValue(details, "background-size", "auto")}
              repeat={styleValue(details, "background-repeat", "repeat")}
              disabled={disabled}
              mixed={fillMixed}
              onPreview={preview}
              onCancelPreview={cancelPreview}
              onCommit={(styles) => commit(styles, "fill")}
            />
          )}
          <div className="flex items-center">
            {!textLayer ? (
              <InspectorIconButton
                label="Remove fill"
                disabled={disabled}
                onClick={removeFill}
              >
                <Minus />
              </InspectorIconButton>
            ) : null}
          </div>
        </div>
        {textBackgroundVisible ? (
          <div className="grid min-w-0 grid-cols-[24px_minmax(0,1fr)_auto] items-center gap-1">
            <span className="zd-field-label w-6" aria-hidden="true">
              Bg
            </span>
            <DesignColorField
              value={textBackgroundColor}
              label="Background"
              property="background-color"
              disabled={disabled}
              {...textBackgroundToken}
              onPreview={(color) => preview({ "background-color": color })}
              onCancelPreview={cancelPreview}
              onCommit={(color) =>
                commit({ "background-color": color }, "background")
              }
            />
            <InspectorIconButton
              label="Remove background"
              disabled={disabled}
              onClick={() =>
                commit(
                  designPaintRemovalStyles(
                    "background-color",
                    details.authoredStyleProperties,
                  ),
                  "background",
                )
              }
            >
              <Minus />
            </InspectorIconButton>
          </div>
        ) : null}
        {!textLayer &&
        styleValue(details, "background-blend-mode", "normal") !== "normal" ? (
          <InspectorSelect
            label="Fill blend"
            value={styleValue(details, "background-blend-mode", "normal")}
            disabled={disabled}
            options={BLEND_MODES.map(([value, label]) => ({ value, label }))}
            onChange={(value) =>
              commit({ "background-blend-mode": value }, "fill blend")
            }
          />
        ) : null}
      </InspectorSection>
  );
  sections.stroke = (
      <DesignStrokeSection
        details={details}
        selection={selection}
        selectionCount={selectionCount}
        disabled={disabled}
        renderField={renderField}
        onPreview={preview}
        onCancelPreview={cancelPreview}
        onCommit={commit}
      />
  );
  for (const group of ["shadow", "blur"] as const)
    sections[group] = (
      <DesignEffectsSection
        group={group}
        details={details}
        textLayer={textLayer}
        disabled={disabled}
        isAuthored={isAuthored}
        renderField={renderField}
        onPreview={preview}
        onCancelPreview={cancelPreview}
        onCommit={commit}
      />
    );
  sections.typography = (
      <DesignTypographySection
        details={details}
        selection={layoutParents}
        selectionCount={selectionCount}
        textLayer={textLayer}
        disabled={disabled}
        isAuthored={isAuthored}
        renderField={renderField}
        onPreview={preview}
        onCancelPreview={cancelPreview}
        onCommit={commit}
      />
  );
  sections.transform = (
      <LiveTransformSection
        owner={livePreviewOwner}
        active={active}
        confirmed={styleValue(details, "transform", "none")}
        details={details}
        disabled={disabled}
        isAuthored={isAuthored}
        renderField={renderField}
        onPreview={preview}
        onCancelPreview={cancelPreview}
        onCommit={commit}
      />
  );
  sections.transition = (
      <InspectorSection
        title="Transition"
        empty={!transitionActive}
        data-design-transition-section=""
        actions={
          transitionActive ? (
            <InspectorIconButton
              label="Remove transition"
              disabled={disabled}
              onClick={removeTransition}
            >
              <Minus />
            </InspectorIconButton>
          ) : (
            <InspectorIconButton
              label="Add transition"
              disabled={disabled}
              onClick={addTransition}
            >
              <Plus />
            </InspectorIconButton>
          )
        }
      >
        {renderField(
          "Property",
          "transition-property",
          styleValue(details, "transition-property", "all"),
        )}
        <div className="grid grid-cols-2 gap-2">
          {renderField("Duration", "transition-duration", transitionDuration)}
          {renderField(
            "Delay",
            "transition-delay",
            styleValue(details, "transition-delay", "0s"),
          )}
        </div>
        {easingSelect}
      </InspectorSection>
  );
  sections["more-styles"] = (
      <DesignAdvancedStyleSection
        details={details}
        renderField={renderField}
        onCommit={commit}
        disabled={disabled}
      />
  );

  return (
    <DesignAddableSections selectionKey={details.oid} active={active}>
    <div data-design-style-editor className="flex flex-col">
      {designStyleSectionOrder(textLayer ? "text" : "other").map((id) =>
        sections[id] ? (
          <React.Fragment key={id}>{sections[id]}</React.Fragment>
        ) : null,
      )}
      <DesignAddPropertyRow disabled={disabled} />
    </div>
    </DesignAddableSections>
  );
}
