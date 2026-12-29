import { useEffect, useMemo, useRef, useState } from "react";
import { designComponentSlotOf, type DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";
import { useShallow } from "zustand/react/shallow";

import { IconButton, PanelHeader, PanelHeaderActions, PanelHeaderTitle, ScrollArea, Tooltip, toast } from "../../shared/ui/primitives";
import { popoverBoundaryProps } from "../../shared/ui/popover-boundary";
import { DesignAddableSections, DesignCardAdd } from "./design-addable-sections";
import { DesignBesideCards } from "./design-card-beside";
import { DesignColorField } from "./design-color-picker";
import { DesignFieldOriginsContext, designFieldOrigins, designFieldOriginsWithControls, designResetStyles, useDesignStyleOriginsContext } from "./design-field-origins";
import { StylePanel } from "./design-icons";
import { InspectorStyleField } from "./design-inspector";
import { DesignCardContext, DesignCardRow, type DesignCalmForm } from "./design-inspector-kit";
import { DesignPanelClose, DesignSelectionHeader } from "./design-inspector-tabs";
import { designRuntimeLayerLabel } from "./design-layer-label";
import type { DesignLayoutFieldOptions } from "./design-layout-values";
import { designUniformRadiusStyles } from "./design-layout-tools";
import { designSelectionTargetKey, type DesignSelectionTarget } from "./design-selected-targets";
import { DesignFieldOverlays } from "./design-style-card";
import { DesignStyleEditor } from "./design-style-editor";
import { designFieldMixed, designValuesMixed } from "./design-style-mixed";
import { DesignStyleOriginLabelContext, designDetachedStyles, designStyleTokenDisplay, useDesignStyleOriginLabel, useDesignStyleToken } from "./design-style-provenance";
import { designAuthoredLength, designStyleFieldValue, isDesignRuntimeStylePropertyAuthored, readDesignComputedStyle } from "./design-style-values";
import { DesignTokenCatalogContext, DesignTokenDetachContext, useDesignFrameTokenCatalog } from "./design-token-context";
import { tellDesignValueChange } from "./design-value-change";
import { errorMessage } from "./design-workspace-error";
import { cancelDesignLayersAcross, previewDesignLayersAcross, saveDesignLayersAcross, type DesignLayerStyles } from "./state/design-across-change";
import { designControlLabels, designLayerBoundStyles } from "./state/design-component-bindings";
import { isDesignComponentPartNodeId } from "./state/design-component-parts";
import { designComponentCopyCapture, useDesignComponentVariantStore } from "./state/design-component-variants";
import { designPresentedFrame, isPreparedDesignFrame, type DesignFrameView } from "./state/design-frame-view";
import { useDesignRuntimeStore } from "./state/design-runtime-store";
import { readDesignTargetsBeside } from "./state/design-selection";
import { useDesignWorkspaceUiStore } from "./state/design-workspace-ui";

type Styles = Record<string, string | null>;
type LayerTarget = Required<DesignSelectionTarget>;

const isText = (details: DesignRuntimeNodeDetails): boolean => designRuntimeLayerLabel(details) === "Text";
/** What people call the color of a layer. */
const colorOf = (details: DesignRuntimeNodeDetails): string => isText(details) ? "color" : "background-color";

/** A copy's look belongs to its main, and a state's to that state. */
function ownedByComponent(workspaceId: string, frames: readonly DesignFrameView[], { frame: file, nodeId }: LayerTarget): boolean {
  const frame = designPresentedFrame(frames.find((view) => view.file === file));
  return isDesignComponentPartNodeId(nodeId) || designComponentSlotOf(nodeId) !== null ||
    !!frame && (Object.hasOwn(frame.instances?.hosts ?? {}, nodeId) || designComponentCopyCapture(workspaceId, frame).statePreview);
}

/** Selected layers in different frames: the look they share, changed in all of
 * them at once. Place and size belong to a frame, so they are not here. */
export function DesignAcrossInspector({ workspaceId, targets, frames, active, form }: {
  workspaceId: string;
  /** The one clicked last comes first. */
  targets: readonly DesignSelectionTarget[];
  frames: readonly DesignFrameView[];
  active: boolean;
  form: DesignCalmForm;
}) {
  const layers = targets.filter((target): target is LayerTarget => target.nodeId !== undefined);
  const files = [...new Set(targets.map(({ frame }) => frame))];
  const owned = useDesignComponentVariantStore(() => layers.some((layer) => ownedByComponent(workspaceId, frames, layer)));
  const withFrame = layers.length < targets.length;
  const title = withFrame ? `${targets.length} selected` : <>{layers.length} layers <span className="text-fg3 font-normal">in {files.length} frames</span></>;
  const refusal = withFrame ? "Select only layers, or only frames." : owned ? "Parts of components change one at a time." : null;
  const selectionKey = targets.map(designSelectionTargetKey).join();
  return (
    <DesignCardContext.Provider value={form}>
      <DesignAddableSections selectionKey={selectionKey} active={form === "card"}>
        <aside data-design-inspector="" data-design-across-inspector="" data-design-inspector-view={form || undefined}
          className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <DesignBesideCards workspaceId={workspaceId}>
            <div {...(form === "panel" ? popoverBoundaryProps : null)} className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl">
              {form === "card" ? (
                <PanelHeader size="panel" divider={false} data-design-card-head="" data-design-inspector-header="">
                  <PanelHeaderTitle data-design-inspector-title="">{title}</PanelHeaderTitle>
                  <PanelHeaderActions>
                    {refusal ? null : <DesignCardAdd disabled={!active} />}
                    <Tooltip label="All properties" shortcut="⇧S">
                      <IconButton label="All properties" onClick={() => useDesignWorkspaceUiStore.getState().setPanels(workspaceId, { propertiesOpen: true })}>
                        <StylePanel />
                      </IconButton>
                    </Tooltip>
                  </PanelHeaderActions>
                </PanelHeader>
              ) : (
                <DesignSelectionHeader type="Layers">
                  <span data-design-inspector-title="" className="text-fg1 min-w-0 flex-1 truncate text-xs font-medium">{title}</span>
                  <DesignPanelClose workspaceId={workspaceId} />
                </DesignSelectionHeader>
              )}
              <ScrollArea className="min-h-0 flex-1">
                <div className="zd-card-rows">
                  {refusal ? <p className="text-fg3 text-xs">{refusal}</p>
                    : <AcrossFields key={selectionKey} workspaceId={workspaceId} layers={layers} files={files} frames={frames} active={active} ownerKey={selectionKey} />}
                </div>
              </ScrollArea>
            </div>
          </DesignBesideCards>
        </aside>
      </DesignAddableSections>
    </DesignCardContext.Provider>
  );
}

const READING_MS = 400;

/** A layer can only be read while its frame is on the canvas. */
function OutOfView() {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setLate(true), READING_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return late ? <p className="text-fg3 text-xs">Bring all of them into view.</p> : null;
}

/** One color for texts and boxes together. */
function SharedColorRow({ details, mixed, disabled, onPreview, onCancelPreview, onCommit }: {
  details: DesignRuntimeNodeDetails;
  mixed: boolean;
  disabled: boolean;
  onPreview: (styles: Styles) => void;
  onCancelPreview: () => void;
  onCommit: (styles: Styles) => void;
}) {
  const property = colorOf(details);
  return (
    <DesignCardRow label="Color">
      <DesignColorField label="Color" property={property} value={readDesignComputedStyle(details.styles, property)} disabled={disabled} mixed={mixed}
        {...useDesignStyleToken(details, property)} onPreview={(value) => onPreview({ [property]: value })} onCancelPreview={onCancelPreview}
        onCommit={(value) => onCommit({ [property]: value })} />
    </DesignCardRow>
  );
}

function AcrossFields({ workspaceId, layers, files, frames, active, ownerKey }: {
  workspaceId: string;
  layers: readonly LayerTarget[];
  files: readonly string[];
  frames: readonly DesignFrameView[];
  active: boolean;
  ownerKey: string;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const originsContext = useDesignStyleOriginsContext(workspaceId);
  const originLabel = useDesignStyleOriginLabel(workspaceId);
  const [beside] = useState(() => files.slice(1));
  const tokens = useDesignFrameTokenCatalog(workspaceId, files[0], beside);
  const current = useDesignRuntimeStore(useShallow((state) =>
    layers.map(({ frame, nodeId }) => state.byWorkspace[workspaceId]?.frames[frame]?.detailsByNode[nodeId])));
  // While a saved frame reads back, its layers keep what they had.
  const lastRef = useRef<readonly (DesignRuntimeNodeDetails | undefined)[]>([]);
  const read = useMemo(() => current.map((details, index) => details ?? lastRef.current[index]), [current]);
  lastRef.current = read;
  /** Copies of a frame have layers with the same ids, so here each goes by its
   * frame and its id. */
  const selection = useMemo(() => read.flatMap((details, index) => details ? [{ ...details, oid: designSelectionTargetKey(layers[index]!) }] : []), [layers, read]);
  const origins = useMemo(() => layers.reduce((shown, { frame: file, nodeId }, index) => {
    const details = read[index], frame = designPresentedFrame(frames.find((view) => view.file === file));
    const bound = frame && details ? designLayerBoundStyles(workspaceId, frame, nodeId) : {};
    return !frame || !details ? shown : designFieldOriginsWithControls(shown, {
      nodeId: designSelectionTargetKey(layers[index]!), layer: details.name, openControls: false,
      controls: Object.fromEntries(Object.entries(bound).map(([property, names]) => [property, designControlLabels(frame, nodeId, names)])),
    });
  }, designFieldOrigins(selection, originsContext, null)), [frames, layers, originsContext, read, selection, workspaceId]);

  // The selection reads the layers of its first frame only.
  const missing = selection.length < layers.length;
  useEffect(() => {
    if (!missing) return;
    for (const frame of frames) if (files.includes(frame.file) && isPreparedDesignFrame(frame)) readDesignTargetsBeside(workspaceId, frame);
  }, [files, frames, missing, workspaceId]);

  const { frame: file, nodeId } = layers[0]!, details = read[0];
  if (!details || missing) return <OutOfView />;
  const alike = read.every((other) => isText(other!) === isText(details));

  /** Each layer's own part of a change. The color of a text is the fill of a box. */
  const own = (styles: Styles, perNode?: (id: string) => Styles): DesignLayerStyles[] => layers.flatMap((layer, index) => {
    const given = { ...(perNode ? perNode(designSelectionTargetKey(layer)) : styles) }, shown = read[index], shared = colorOf(details);
    if (!alike && shown && shared in given && colorOf(shown) !== shared) {
      given[colorOf(shown)] = given[shared]!;
      delete given[shared];
    }
    if (typeof given["border-radius"] === "string") Object.assign(given, { ...designUniformRadiusStyles(given["border-radius"]), ...given });
    return Object.keys(given).length ? [{ ...layer, styles: given }] : [];
  });
  const preview = (styles: Styles, perNode?: (id: string) => Styles) => {
    tellDesignValueChange(workspaceId, "tried");
    return previewDesignLayersAcross(workspaceId, own(styles, perNode));
  };
  const cancel = () => {
    tellDesignValueChange(workspaceId, "settled");
    return cancelDesignLayersAcross(workspaceId, layers);
  };
  const commit = (styles: Styles, perNode?: (id: string) => Styles) => {
    tellDesignValueChange(workspaceId, "settled");
    return saveDesignLayersAcross(workspaceId, own(styles, perNode));
  };
  const write = (failure: string, styles: Styles, perNode?: (id: string) => Styles) => {
    void previewDesignLayersAcross(workspaceId, own(styles, perNode));
    void commit(styles, perNode).catch((error) => toast.error(failure, { description: errorMessage(error) }));
  };
  const writeEach = (failure: string, updates: readonly { nodeId: string; styles: Styles }[]) => {
    const byLayer = new Map(updates.map((update) => [update.nodeId, update.styles]));
    write(failure, Object.assign({}, ...byLayer.values()), (id) => byLayer.get(id) ?? {});
  };
  const detach = (properties: readonly string[]) => {
    const byLayer = new Map(selection.map((layer) => [layer.oid, layer]));
    writeEach("Couldn’t detach the token", designDetachedStyles([...byLayer.keys()], properties,
      (id, property) => readDesignComputedStyle(byLayer.get(id)!.styles, property)));
  };
  const field = (label: string, property: string, value: string, options?: DesignLayoutFieldOptions) => {
    const mixed = designFieldMixed(selection, layers.length, property, options) ||
      designValuesMixed(selection.map((layer) => designStyleTokenDisplay(layer, property, originLabel)?.name ?? ""), layers.length);
    return (
      <InspectorStyleField
        key={`${ownerKey}:${property}`}
        workspaceId={workspaceId}
        frame={file}
        nodeId={nodeId}
        label={label}
        property={property}
        value={mixed ? "" : designAuthoredLength(details, property) ?? designStyleFieldValue(details.authoredStyleProperties, property, value)}
        computedValue={value}
        options={mixed ? { ...options, mixed } : options}
        details={details}
        selection={selection}
        originLabel={originLabel}
        disabled={!active}
        active={active}
        applied={isDesignRuntimeStylePropertyAuthored(details.authoredStyleProperties, property, value)}
        onPreviewStyles={preview}
        onCancelPreview={cancel}
        onCommitStyles={commit}
        onDetachToken={detach}
      />
    );
  };
  return (
    <div ref={rootRef} className="contents" data-design-fields-owner="">
      <DesignStyleOriginLabelContext.Provider value={originLabel}>
        <DesignFieldOriginsContext.Provider value={origins}>
          <DesignTokenCatalogContext.Provider value={tokens}>
            <DesignTokenDetachContext.Provider value={detach}>
              <DesignFieldOverlays rootRef={rootRef} active={active} ownerKey={ownerKey} origins={origins} disabled={!active}
                onChooseToken={(properties, name, companion) =>
                  write("Couldn’t use the token", { ...companion, ...Object.fromEntries(properties.map((property) => [property, `var(${name})`])) })}
                onReset={(properties) => {
                  const updates = designResetStyles(selection, originsContext, properties);
                  if (updates.length) writeEach("Couldn’t reset the value", updates);
                  else toast("Nothing to reset");
                }}>
                {alike ? (
                  <DesignStyleEditor only="look" details={details} livePreviewOwner={{ workspaceId, frame: file, nodeId }} renderField={field}
                    layoutParents={selection} selectionCount={layers.length} active={active} disabled={!active}
                    onLayoutAction={() => Promise.resolve()} onPreviewStyles={preview} onCancelStylePreview={cancel} onCommitStyles={commit} />
                ) : (
                  <>
                    <SharedColorRow details={details} disabled={!active}
                      mixed={designValuesMixed(selection.map((layer) => readDesignComputedStyle(layer.styles, colorOf(layer))), layers.length)}
                      onPreview={(styles) => void preview(styles)} onCancelPreview={() => void cancel()}
                      onCommit={(styles) => write("Couldn’t update the color", styles)} />
                    {field("Opacity", "opacity", readDesignComputedStyle(details.styles, "opacity") || "1", { compact: true, row: true, percentage: true })}
                  </>
                )}
              </DesignFieldOverlays>
            </DesignTokenDetachContext.Provider>
          </DesignTokenCatalogContext.Provider>
        </DesignFieldOriginsContext.Provider>
      </DesignStyleOriginLabelContext.Provider>
    </div>
  );
}
