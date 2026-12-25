import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { designComponentSlotOf, type DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";

import type { DesignCanvasFrameWire } from "../../platform/git";
import { cn } from "../../shared/ui/cn";
import { Button, IconButton, toast } from "../../shared/ui/primitives";
import { DESIGN_CARD_FLOWS, DesignCardGap } from "./design-auto-layout-controls";
import { designAutoLayoutAlignment, designAutoLayoutFlow, designAutoLayoutFlowStyles, type DesignAutoLayoutFlow } from "./design-auto-layout-values";
import {
  DesignFieldOriginsContext, designFieldOrigins, designFieldOriginsWithControls, designResetStyles, type DesignFieldOrigins,
} from "./design-field-origins";
import { ChevronDown, FlowColumn, FlowRow, Grid2X2 } from "./design-icons";
import { DesignCardRow, InspectorSelect } from "./design-inspector-kit";
import { designRuntimeLayerDisplayName } from "./design-layer-label";
import type { DesignLayoutFieldOptions } from "./design-layout-values";
import { DesignShowCodeContext } from "./design-show-code";
import { DesignFieldOverlays } from "./design-style-card";
import type { DesignStyleOriginsContext } from "./design-style-origins";
import { designDetachedStyles } from "./design-style-provenance";
import { designAuthoredLength, designStyleFieldValue, isDesignRuntimeStylePropertyAuthored, readDesignComputedStyle } from "./design-style-values";
import { tellDesignValueChange } from "./design-value-change";
import { errorMessage } from "./design-workspace-error";
import { paintDesignInspectorPreviewDetails } from "./design-workspace-overlays";
import { setDesignCardAroundOpen, useDesignCardAroundOpen } from "./state/design-cards";
import { designControlLabels, designLayerBoundStyles } from "./state/design-component-bindings";
import { isDesignComponentPartNodeId } from "./state/design-component-parts";
import { commitDesignLayoutOwnerStyles } from "./state/design-layout-owner-commit";
import { designLayoutToolsKey, publishDesignLayoutToolsLive } from "./state/design-layout-tools-live";
import { publishDesignLivePreviewStyles, useDesignLivePreviewStyles } from "./state/design-live-preview";
import { useDesignRuntimeStore } from "./state/design-runtime-store";
import {
  clearDesignNodeStylePreviewTransient, hoverDesignNode, inspectDesignNode, previewDesignNodeGeometry,
} from "./state/design-selection";

type Styles = Record<string, string | null>;

const FLOW_GLYPHS = { none: FlowColumn, column: FlowColumn, row: FlowRow, grid: Grid2X2 };
const FLOWS = DESIGN_CARD_FLOWS.filter(({ value }) => value !== "none");
const readsFlow = (property: string): boolean => ["display", "flex-direction", "flex-wrap", "justify-content"].includes(property);

/** The layer whose layout places this one, or null: a free layer has none, and
 * what a component draws inside a copy is its main's to lay out. */
export function designLayoutAround(
  node: Pick<DesignRuntimeNodeDetails, "oid" | "layout" | "styles"> | null,
  frame: Pick<DesignCanvasFrameWire, "instances"> | null,
): string | null {
  const parentId = node?.layout?.parentId;
  if (!node || !parentId || isDesignComponentPartNodeId(node.oid) || isDesignComponentPartNodeId(parentId) || designComponentSlotOf(parentId)) return null;
  if (["absolute", "fixed"].includes(node.styles.position ?? "")) return null;
  if (!/flex|grid/.test(node.layout?.parentDisplay ?? "")) return null;
  return frame?.instances && Object.hasOwn(frame.instances.hosts, parentId) ? null : parentId;
}

let ahead: { workspaceId: string; file: string; details: DesignRuntimeNodeDetails } | null = null;
/** After this long the card turns to a new layer with what it has. */
const LONGEST_READ_MS = 120;

/** Reads a newly selected layer and the one around it before the card turns
 * to them, so that all of the card changes in one picture. */
export async function readDesignCardAhead({ workspaceId, frame, nodeId }: { workspaceId: string; frame: DesignCanvasFrameWire; nodeId: string }): Promise<void> {
  const read = async () => {
    const parentId = designLayoutAround(await inspectDesignNode({ workspaceId, frame, nodeId }), frame);
    const details = parentId ? await inspectDesignNode({ workspaceId, frame, nodeId: parentId }) : null;
    ahead = details && { workspaceId, file: frame.file, details };
  };
  await Promise.race([read().catch(() => {}), new Promise((resolve) => window.setTimeout(resolve, LONGEST_READ_MS))]);
}

const readAhead = (workspaceId: string, frame: DesignCanvasFrameWire, nodeId: string): DesignRuntimeNodeDetails | null =>
  ahead?.workspaceId === workspaceId && ahead.file === frame.file && ahead.details.oid === nodeId &&
  ahead.details.sourceVersion === frame.sourceVersion ? ahead.details : null;

/** Details as they read once these styles are saved. */
function withStyles(details: DesignRuntimeNodeDetails, written: Styles): DesignRuntimeNodeDetails {
  const styles = { ...details.styles }, authoredStyles = { ...details.authoredStyles };
  for (const [property, value] of Object.entries(written)) {
    if (value === null) continue;
    styles[property.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())] = styles[property] = value;
    if (authoredStyles[property]) authoredStyles[property] = { ...authoredStyles[property], value, tokens: undefined };
  }
  return { ...details, styles, authoredStyles };
}

/** What a field of the layer around needs to be the inspector's own field. */
export interface DesignAroundField {
  nodeId: string;
  label: string;
  property: string;
  value: string;
  computedValue: string;
  options?: DesignLayoutFieldOptions;
  details: DesignRuntimeNodeDetails;
  disabled: boolean;
  applied: boolean;
  onPreviewStyles: (styles: Styles) => Promise<void>;
  onCancelPreview: () => Promise<void>;
  onCommitStyles: (styles: Styles) => Promise<void>;
  onDetachToken: (properties: readonly string[]) => void;
}

/** The end of the style card: the layer around the selected one, with its
 * layout and its gap. The name selects it, the arrow folds its rows away. */
export function DesignCardAround({
  workspaceId, folder, frame, parentId, selectedId, frameName, originsContext, active, disabled, renderField, onFlow, onSelect, onAskAgent,
}: {
  workspaceId: string;
  folder: string;
  frame: DesignCanvasFrameWire;
  parentId: string;
  /** The layer the card is about, whose outline follows a preview. */
  selectedId: string;
  /** The name where the layer around is the frame itself. */
  frameName: string | null;
  originsContext: DesignStyleOriginsContext;
  active: boolean;
  disabled: boolean;
  renderField: (field: DesignAroundField) => ReactNode;
  onFlow: (flow: DesignAutoLayoutFlow) => Promise<void>;
  onSelect: () => void;
  onAskAgent: (properties: readonly string[], origins: DesignFieldOrigins) => void;
}) {
  const file = frame.file;
  const rootRef = useRef<HTMLElement | null>(null);
  const open = useDesignCardAroundOpen();
  const showCode = useContext(DesignShowCodeContext);
  const [read, setRead] = useState(() => readAhead(workspaceId, frame, parentId));
  // A saved value shows until the layer has read back at its new source.
  const [written, setWritten] = useState<{ sourceVersion: string; styles: Styles } | null>(null);
  const live = useDesignLivePreviewStyles(workspaceId, file, parentId, readsFlow, active);
  const turn = useRef(0);

  const snapshot = useDesignRuntimeStore((state) => state.byWorkspace[workspaceId]?.frames[file]?.snapshot);
  useEffect(() => {
    if (!active) return;
    let gone = false;
    const asked = turn.current;
    void inspectDesignNode({ workspaceId, frame, nodeId: parentId }).then((details) => {
      // What reads back under a preview is that preview, not the layer.
      if (gone || !details || asked !== turn.current) return;
      setRead(details);
      // Undo brings back the source of before, but not what was written then.
      setWritten((kept) => kept?.sourceVersion === details.sourceVersion ? kept : null);
    }, () => {});
    return () => { gone = true; };
  }, [active, frame, parentId, snapshot, workspaceId]);

  const details = useMemo(() => {
    const saved = read && written?.sourceVersion === read.sourceVersion ? withStyles(read, written.styles) : read;
    return saved && live ? withStyles(saved, live) : saved;
  }, [live, read, written]);
  const bound = designLayerBoundStyles(workspaceId, frame, parentId);
  const own = useMemo(() => designFieldOrigins(details ? [details] : [], originsContext, null), [details, originsContext]);
  const origins = details ? designFieldOriginsWithControls(own, {
    nodeId: parentId,
    layer: details.name,
    controls: Object.fromEntries(Object.entries(bound).map(([property, names]) => [property, designControlLabels(frame, parentId, names)])),
    openControls: false,
  }) : own;

  if (!details) return null;
  const flow = designAutoLayoutFlow(details);
  if (flow === "none") return null;
  const name = frameName ?? designRuntimeLayerDisplayName(details);
  const { auto, column } = designAutoLayoutAlignment(details);
  const gap = Number.parseFloat(readDesignComputedStyle(details.styles, column ? "row-gap" : "column-gap")) || 0;
  const Glyph = FLOW_GLYPHS[flow];

  /** The outline of the selected layer follows what its surroundings do to it. */
  const follow = async (asked: number) => {
    const selected = await previewDesignNodeGeometry({ workspaceId, frame, nodeId: selectedId });
    if (asked === turn.current) paintDesignInspectorPreviewDetails(workspaceId, file, selected);
  };
  const preview = async (styles: Styles) => {
    const asked = ++turn.current;
    publishDesignLivePreviewStyles(workspaceId, file, parentId, styles);
    const geometry = await previewDesignNodeGeometry({ workspaceId, frame, nodeId: parentId, styles, children: true });
    if (asked === turn.current) publishDesignLayoutToolsLive(designLayoutToolsKey(workspaceId, file, parentId), { geometry });
    await follow(asked);
  };
  const cancel = async () => {
    const asked = ++turn.current;
    const restored = await clearDesignNodeStylePreviewTransient({ workspaceId, frame: file, sourceVersion: frame.sourceVersion, nodeId: parentId });
    if (asked === turn.current) setRead(restored);
    await follow(asked);
  };
  const keep = async (styles: Styles, save: () => Promise<void>) => {
    const asked = ++turn.current;
    setWritten({ sourceVersion: details.sourceVersion, styles });
    try {
      await save();
    } catch (error) {
      if (asked === turn.current) setWritten(null);
      throw error;
    }
  };
  const commit = (styles: Styles) => keep(styles, () => commitDesignLayoutOwnerStyles({ workspaceId, frame, nodeId: parentId, styles }));
  const write = (styles: Styles) => {
    void preview(styles).catch(() => {});
    void commit(styles).catch((error) => {
      void cancel().catch(() => {});
      toast.error(`Couldn’t change ${name}`, { description: errorMessage(error) });
    });
  };
  const detach = (properties: readonly string[]) => {
    const [plain] = designDetachedStyles([parentId], properties, (_, property) => readDesignComputedStyle(details.styles, property));
    if (plain) write(plain.styles);
  };
  const point = (nodeId: string | null) =>
    void hoverDesignNode({ workspaceId, folder, frame: file, sourceVersion: frame.sourceVersion, nodeId, ...(nodeId ? { details } : {}) });

  return (
    <section ref={rootRef} className="zd-card-around" aria-label={`In ${name}`} data-design-card-around={parentId} data-design-fields-owner="">
      <div className="zd-card-around-head">
        <Button variant="ghost" size="compact" className="zd-card-around-name"
          onClick={() => { point(null); onSelect(); }} onPointerEnter={() => point(parentId)} onPointerLeave={() => point(null)}>
          <Glyph className="text-fg3" />
          <span className="min-w-0 flex-1 truncate text-left">In {name}</span>
          {open ? null : <span className="text-fg3">{`${flow}, gap ${auto ? "auto" : Math.round(gap * 100) / 100}`}</span>}
        </Button>
        <IconButton size="compact" label={open ? `Fold ${name}` : `Unfold ${name}`} aria-expanded={open} data-design-card-fold=""
          onClick={() => setDesignCardAroundOpen(!open)}>
          <ChevronDown className={cn("transition-transform duration-base ease-move motion-reduce:transition-none", !open && "-rotate-90")} />
        </IconButton>
      </div>
      {open ? (
        <DesignFieldOriginsContext.Provider value={origins}>
          <DesignFieldOverlays rootRef={rootRef} active={active} ownerKey={`${file}:${parentId}:${selectedId}`} origins={origins} disabled={disabled}
            onChooseToken={(properties, token) => write(Object.fromEntries(properties.map((property) => [property, `var(${token})`])))}
            onReset={(properties) => {
              const [reset] = designResetStyles([details], originsContext, properties);
              if (reset) write(reset.styles);
              else toast("Nothing to reset");
            }}
            onShowCode={showCode ? (property) => {
              const written = origins.written(property);
              if (written) showCode({ frame: file, nodeId: written.nodeId, style: written });
            } : undefined}
            onAskAgent={(properties) => onAskAgent(properties, origins)}>
            <DesignCardRow label="Layout">
              <InspectorSelect label={`Layout of ${name}`} value={flow} options={FLOWS} disabled={disabled}
                onChange={(next) => {
                  const styles = designAutoLayoutFlowStyles(details, next);
                  void keep(styles, () => onFlow(next)).catch((error) =>
                    toast.error(`Couldn’t change ${name}`, { description: errorMessage(error) }));
                }} />
            </DesignCardRow>
            <DesignCardGap details={details} disabled={disabled} onCommit={write} renderField={(label, property, value, options) => renderField({
              nodeId: parentId, label, property, options, details, disabled,
              value: designAuthoredLength(details, property) ?? designStyleFieldValue(details.authoredStyleProperties, property, value),
              computedValue: value,
              applied: isDesignRuntimeStylePropertyAuthored(details.authoredStyleProperties, property, value),
              onPreviewStyles: (styles) => { tellDesignValueChange(workspaceId, "tried"); return preview(styles); },
              onCancelPreview: () => { tellDesignValueChange(workspaceId, "settled"); return cancel(); },
              onCommitStyles: (styles) => { tellDesignValueChange(workspaceId, "settled"); return commit(styles); },
              onDetachToken: detach,
            })} />
          </DesignFieldOverlays>
        </DesignFieldOriginsContext.Provider>
      ) : null}
    </section>
  );
}
