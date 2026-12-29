// ──────────────────────────────────────────────────────────
// Live design selection workflows
// ──────────────────────────────────────────────────────────
//
// Canvas, Layers, inspector, and future design integrations converge here. Visible
// frame+node identity is one atomic workspace-store update; async runtime
// readback uses a per-workspace generation so A → B races cannot republish A
// after the user has already selected B.

import { designShownComponentVariant } from "./design-component-variants";
import { designPartSelectable, designSelectablePartLayers } from "./design-component-bindings";
import { designComponentPartHost, isDesignComponentPartNodeId } from "./design-component-parts";
import { designBackgroundWork } from "./design-background-work";
import { keepDesignLayerVisibility } from "./design-kept-visibility";
import { designFrameViews, isPreparedDesignFrame, type DesignFrameView } from "./design-frame-view";
import type {
  DesignRuntimeNodeDetails,
  DesignRuntimeNodeGeometry,
  DesignRuntimeHitMode,
  DesignRuntimeRect,
  DesignRuntimeScreenshot,
  DesignRuntimeSnapshot,
  DesignRuntimeTreeNode,
} from "@zeros/protocol/design-runtime";
import {
  DESIGN_RUNTIME_DOCUMENT_BODY_ID,
  DESIGN_RUNTIME_GEOMETRY_CHILD_LIMIT,
  DESIGN_SELECTION_NODE_LIMIT,
  DESIGN_RUNTIME_AUDIT_WARNING_LIMIT,
  DESIGN_RUNTIME_TREE_NODE_LIMIT,
  DESIGN_RUNTIME_TREE_DEPTH_LIMIT,
} from "@zeros/protocol/design-runtime";
import { toast } from "../../../shared/ui/primitives/elements/toast";
import type { DesignStyleProvenance } from "@zeros/design-web";

import {
  designSetScreenshot,
  designSetSelection,
  designSetRuntimeAudit,
  designProvenance,
  type DesignCanvasFrameWire,
  type DesignWorkspaceSnapshotWire,
} from "../../../platform/git";
import {
  designFrameRuntime,
  type DesignFrameRuntimeConnection,
} from "../../../platform/bridge/design-frame-runtime";
import {
  designRuntimeFrameState,
  useDesignRuntimeStore,
} from "./design-runtime-store";
import {
  clearDesignLivePreview,
  clearDesignLivePreviewSettledBy,
  publishDesignLivePreviewStyles,
} from "./design-live-preview";
import {
  captureDesignPageOwner,
  designWorkspaceView,
  isCurrentDesignPageOwner,
  isValidDesignNodeId,
  normalizeDesignSelectedTargets,
  useDesignWorkspaceUiStore,
  type DesignPageOwner,
} from "./design-workspace-ui";
import { requestDesignLayerReveal } from "./design-layer-disclosure";
import { designSelectionTargetKey, toggleDesignTarget, type DesignSelectionTarget } from "../design-selected-targets";
import {
  resolveDesignFrameBodyTarget,
  resolveDesignHoverTarget,
  type DesignFrameBodyIntent,
} from "../design-layer-tree";

function selectionPageOwnerIsCurrent(owner: DesignPageOwner): boolean {
  const current = designWorkspaceView(owner.workspaceId);
  return owner.pageId === undefined && owner.directoryId === undefined
    ? current.activePageId === undefined && (owner.revision === undefined || owner.revision === (current.ownerRevision ?? 0))
    : isCurrentDesignPageOwner(owner);
}

/** Open the Layers path down to a selection in the same transition that
 * publishes it, so a canvas click can never leave its row folded away, and ask
 * the Layers panel to bring that row into view — even when the selection is
 * unchanged, so clicking the same layer again finds it again. The user stays
 * free to collapse those containers afterwards: background re-selection
 * (`reconcileDesignRuntimeSnapshot`) never reveals. Ids a tree does not hold
 * yet open when the Layers panel receives a tree that does. */
function revealDesignSelectionPath(
  workspaceId: string,
  frame: DesignFrameView,
  nodeIds: readonly string[],
): void {
  const snapshot = designRuntimeFrameState(workspaceId, frame.file)?.snapshot;
  requestDesignLayerReveal({
    workspaceId,
    frame: frame.file,
    // Layers keeps an instance as one row: a part reveals its instance.
    nodeIds: nodeIds.map(designComponentPartHost),
    tree: snapshot?.tree,
    frameRowNodeId: frame.kind === "text" ? null : snapshot?.frame.oid,
  });
}

const selectionGenerationByWorkspace = new Map<string, number>();
const MAX_SELECTION_DETAIL_OWNERS = 32;
interface DesignSelectionDetailDemand {
  workspaceId: string;
  folder: string;
  directoryId: string | undefined;
  pageId: string | undefined;
  ownerRevision: number;
  frame: DesignCanvasFrameWire;
  nodeIds: readonly string[];
  generation: number;
  runtime: DesignFrameRuntimeConnection | null;
  runtimeSourceVersion: string | undefined;
  storeSourceVersion: string | undefined;
  controller: AbortController;
  read: Promise<DesignRuntimeNodeDetails[] | null>;
  reconcileQueued: boolean;
  sourceAdvanced: boolean;
  fulfilled: boolean;
  freshRead: boolean;
}
const selectionDetailDemandByWorkspace = new Map<
  string,
  DesignSelectionDetailDemand
>();
let readSelectionSnapshot: (
  workspaceId: string,
) => DesignWorkspaceSnapshotWire | undefined = () => undefined;

let selectionSave: (workspaceId: string) => Promise<void> | undefined = () => undefined;

export function setDesignSelectionSnapshotReader(
  reader: typeof readSelectionSnapshot,
  pending: typeof selectionSave = () => undefined,
): void {
  readSelectionSnapshot = reader;
  selectionSave = pending;
}

export function notifyDesignSelectionSnapshot(workspaceId: string): void {
  // A selection restored before its frame was prepared is checked once the
  // frame is: a part no control drives lands on its instance.
  const restored = designWorkspaceView(workspaceId).selectedTargets;
  if (restored.some((target) => target.nodeId && isDesignComponentPartNodeId(target.nodeId))) {
    const frames = designFrameViews(readSelectionSnapshot(workspaceId));
    const pruned = selectableDesignTargets(restored, frames);
    const changed = pruned.length !== restored.length ||
      pruned.some((target, index) => designSelectionTargetKey(target) !== designSelectionTargetKey(restored[index]!));
    if (changed) {
      void selectDesignTargets({ workspaceId, folder: useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.folder ?? "",
        targets: pruned, frames, explicit: false }).catch(() => {});
      return;
    }
  }
  const demand = selectionDetailDemandByWorkspace.get(workspaceId);
  if (demand) {
    scheduleCurrentSelectionDetailDemand(demand);
    return;
  }
  const view = designWorkspaceView(workspaceId);
  const snapshot = readSelectionSnapshot(workspaceId);
  const frame = snapshot?.frames.find(
    (candidate) => candidate.file === view.selectedFrame,
  );
  const workspace = useDesignRuntimeStore.getState().byWorkspace[workspaceId];
  const runtimeFrame = frame ? workspace?.frames[frame.file] : undefined;
  if (
    !frame ||
    !workspace ||
    !runtimeFrame ||
    !view.selectedNodeId ||
    view.selectedNodeIds.length === 0 ||
    (view.directoryId !== undefined &&
      view.directoryId !== snapshot?.directoryId) ||
    designFrameRuntime(workspaceId, frame.file)?.isActive?.() === false ||
    !view.selectedNodeIds.some(
      (nodeId) =>
        runtimeFrame.detailsByNode[nodeId]?.sourceVersion !==
        frame.sourceVersion,
    )
  )
    return;
  refreshDesignSelectionDetails({
    workspaceId,
    folder: workspace.folder,
    frame,
    nodeIds: view.selectedNodeIds,
    generation:
      selectionGenerationByWorkspace.get(workspaceId) ??
      nextGeneration(selectionGenerationByWorkspace, workspaceId),
  });
}

function currentDesignSelectionFrame(
  workspaceId: string,
  frame: DesignCanvasFrameWire,
): DesignCanvasFrameWire {
  return (
    readSelectionSnapshot(workspaceId)?.frames.find(
      (candidate) => candidate.file === frame.file,
    ) ?? frame
  );
}
const hoverGenerationByWorkspace = new Map<string, number>();
interface PendingDesignHoverRead {
  input: {
    workspaceId: string;
    folder: string;
    frame: string;
    sourceVersion: string;
    nodeId: string;
  };
  generation: number;
  resolve: () => void;
}
interface DesignHoverReadQueue {
  active: boolean;
  pending: PendingDesignHoverRead | null;
}
const hoverReadQueueByWorkspace = new Map<string, DesignHoverReadQueue>();
const runtimeAuditPublicationByFrame = new Map<
  string,
  { fingerprint: string; result: Promise<boolean | NonNullable<Awaited<ReturnType<typeof designSetRuntimeAudit>>>> }
>();
const MAX_PERSISTED_KEY_STYLES = 64;
const PERSISTED_KEY_STYLE_PRIORITY = [
  "position",
  "left",
  "top",
  "right",
  "bottom",
  "width",
  "height",
  "minWidth",
  "minHeight",
  "maxWidth",
  "maxHeight",
  "boxSizing",
  "zIndex",
  "display",
  "visibility",
  "overflow",
  "flexDirection",
  "flexWrap",
  "flexGrow",
  "flexShrink",
  "flexBasis",
  "order",
  "gap",
  "rowGap",
  "columnGap",
  "alignItems",
  "alignSelf",
  "alignContent",
  "justifyContent",
  "justifyItems",
  "justifySelf",
  "gridTemplateColumns",
  "gridTemplateRows",
  "gridAutoFlow",
  "gridColumn",
  "gridRow",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "marginTop",
  "marginRight",
  "marginBottom",
  "marginLeft",
  "backgroundColor",
  "backgroundImage",
  "backgroundPosition",
  "backgroundSize",
  "backgroundRepeat",
  "borderWidth",
  "borderStyle",
  "borderColor",
  "borderRadius",
  "color",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "lineHeight",
  "letterSpacing",
  "textAlign",
  "opacity",
  "boxShadow",
  "transform",
  "animationName",
] as const;
let selectionVersion = 0;

function nextGeneration(map: Map<string, number>, workspaceId: string): number {
  const generation = (map.get(workspaceId) ?? 0) + 1;
  map.set(workspaceId, generation);
  return generation;
}

/** Monotonic across concurrent bridge requests and newer than a renderer
 * reload's prior values under the shared desktop clock. */
function nextSelectionVersion(): number {
  selectionVersion = Math.max(selectionVersion + 1, Date.now() * 1_024);
  return selectionVersion;
}

/** Selection persistence is exact-source optimistic metadata. A local
 * mutation can advance the frame between runtime readback and the engine
 * write; the current local selection remains authoritative and the next
 * exact-generation ready event republishes it. Other failures still surface. */
function selectionPublicationLostSourceRace(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return message.includes(
    "Design selection source changed before publication:",
  );
}

async function publishDurableDesignSelection(
  workspaceId: string,
  selection: Parameters<typeof designSetSelection>[1],
  version: number,
): Promise<void> {
  try {
    await designSetSelection(workspaceId, selection, version);
  } catch (error) {
    if (!selectionPublicationLostSourceRace(error)) throw error;
  }
}

function treeContainsOid(
  nodes: readonly DesignRuntimeTreeNode[],
  oid: string,
): boolean {
  for (const node of nodes) {
    if (node.oid === oid || treeContainsOid(node.children, oid)) return true;
  }
  return false;
}

/** Whether the tree was read to its end. A layer missing from one that was cut
 * off may still exist. */
function holdsEveryLayer(snapshot: DesignRuntimeSnapshot): boolean {
  if (snapshot.warnings.length >= DESIGN_RUNTIME_AUDIT_WARNING_LIMIT || snapshot.warnings.some(warning => warning.ruleId === "layer-tree-limit")) return false;
  const pending = snapshot.tree.map(node => ({ node, depth: 0 }));
  let nodeCount = 0;
  while (pending.length) {
    const { node, depth } = pending.pop()!;
    nodeCount++;
    if (depth >= DESIGN_RUNTIME_TREE_DEPTH_LIMIT || nodeCount + pending.length + node.children.length >= DESIGN_RUNTIME_TREE_NODE_LIMIT) return false;
    for (const child of node.children) pending.push({ node: child, depth: depth + 1 });
  }
  return true;
}

function selectionIsCurrent(
  workspaceId: string,
  frame: string,
  nodeId: string | null,
  generation: number,
): boolean {
  const view = designWorkspaceView(workspaceId);
  return (
    selectionGenerationByWorkspace.get(workspaceId) === generation &&
    view.selectedFrame === frame &&
    view.selectedNodeId === nodeId
  );
}

function selectionDetailDemandIsCurrent(
  demand: DesignSelectionDetailDemand,
): boolean {
  const view = designWorkspaceView(demand.workspaceId);
  const snapshot = readSelectionSnapshot(demand.workspaceId);
  const workspace =
    useDesignRuntimeStore.getState().byWorkspace[demand.workspaceId];
  const sourceVersion = workspace?.frames[demand.frame.file]?.sourceVersion;
  return (
    selectionDetailDemandByWorkspace.get(demand.workspaceId) === demand &&
    !demand.controller.signal.aborted &&
    view.activePageId === demand.pageId &&
    (view.ownerRevision ?? 0) === demand.ownerRevision &&
    selectionIsCurrent(
      demand.workspaceId,
      demand.frame.file,
      demand.nodeIds[0] ?? null,
      demand.generation,
    ) &&
    (snapshot?.directoryId ?? view.directoryId) === demand.directoryId &&
    (view.directoryId === undefined ||
      view.directoryId === demand.directoryId) &&
    (!snapshot ||
      snapshot.frames.some(
        (frame) =>
          frame.file === demand.frame.file &&
          frame.sourceVersion === demand.frame.sourceVersion,
      )) &&
    view.selectedNodeIds.join("\u0000") === demand.nodeIds.join("\u0000") &&
    (!workspace || workspace.folder === demand.folder) &&
    (sourceVersion === undefined ||
      sourceVersion === demand.frame.sourceVersion) &&
    (!demand.runtime ||
      (designFrameRuntime(demand.workspaceId, demand.frame.file) ===
        demand.runtime &&
        demand.runtime.isActive?.() !== false &&
        (demand.runtime.sourceVersion === undefined ||
          demand.runtime.sourceVersion === demand.frame.sourceVersion)))
  );
}

function clearSelectionDetailDemand(workspaceId: string): void {
  const demand = selectionDetailDemandByWorkspace.get(workspaceId);
  selectionDetailDemandByWorkspace.delete(workspaceId);
  demand?.controller.abort();
}

function requestDesignSelectionDetails(input: {
  workspaceId: string;
  folder: string;
  frame: DesignCanvasFrameWire;
  nodeIds: readonly string[];
  generation: number;
  details?: readonly DesignRuntimeNodeDetails[];
  forceRuntimeRead?: boolean;
  tolerateReadErrors?: boolean;
}): DesignSelectionDetailDemand {
  clearSelectionDetailDemand(input.workspaceId);
  const runtime = designFrameRuntime(input.workspaceId, input.frame.file);
  const demand: DesignSelectionDetailDemand = {
    workspaceId: input.workspaceId,
    folder: input.folder,
    pageId: designWorkspaceView(input.workspaceId).activePageId,
    ownerRevision: designWorkspaceView(input.workspaceId).ownerRevision ?? 0,
    directoryId:
      readSelectionSnapshot(input.workspaceId)?.directoryId ??
      designWorkspaceView(input.workspaceId).directoryId,
    frame: input.frame,
    nodeIds: input.nodeIds,
    generation: input.generation,
    runtime,
    runtimeSourceVersion: runtime?.sourceVersion,
    storeSourceVersion: designRuntimeFrameState(
      input.workspaceId,
      input.frame.file,
    )?.sourceVersion,
    controller: new AbortController(),
    read: Promise.resolve(null),
    reconcileQueued: false,
    sourceAdvanced: false,
    fulfilled: false,
    freshRead: true,
  };
  selectionDetailDemandByWorkspace.set(input.workspaceId, demand);
  while (selectionDetailDemandByWorkspace.size > MAX_SELECTION_DETAIL_OWNERS) {
    const oldest = selectionDetailDemandByWorkspace.keys().next().value;
    if (oldest === undefined) break;
    clearSelectionDetailDemand(oldest);
  }
  const supplied = new Map(
    input.details?.map((details) => [details.oid, details]),
  );
  const cached = designRuntimeFrameState(
    input.workspaceId,
    input.frame.file,
  )?.detailsByNode;
  const read = Promise.all(
    input.nodeIds.map(async (nodeId) => {
      const provided = supplied.get(nodeId);
      const candidate =
        provided ??
        (!input.forceRuntimeRead ? cached?.[nodeId] : undefined);
      if (candidate?.sourceVersion === input.frame.sourceVersion) {
        if (!provided) demand.freshRead = false;
        return candidate;
      }
      if (
        !demand.runtime ||
        demand.controller.signal.aborted ||
        demand.runtime.isActive?.() === false
      )
        return null;
      try {
        return await demand.runtime.getNodeDetails(
          nodeId,
          demand.controller.signal,
        );
      } catch (error) {
        if (demand.controller.signal.aborted || input.tolerateReadErrors)
          return null;
        throw error;
      }
    }),
  ).then((resolved) => {
    if (
      !selectionDetailDemandIsCurrent(demand) ||
      resolved.some(
        (details, index) =>
          !details ||
          details.oid !== input.nodeIds[index] ||
          details.sourceVersion !== input.frame.sourceVersion,
      )
    )
      return null;
    return resolved as DesignRuntimeNodeDetails[];
  });
  demand.read = new Promise((resolve, reject) => {
    const signal = demand.controller.signal;
    const cancel = () => resolve(null);
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    void read.then(
      (value) => {
        signal.removeEventListener("abort", cancel);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", cancel);
        reject(error);
      },
    );
  });
  scheduleCurrentSelectionDetailDemand(demand);
  return demand;
}

/** What a refreshed layer's source holds per property: the winner as
 * written, else the computed value. */
function designRefreshedAuthoredValues(details: DesignRuntimeNodeDetails): Record<string, string | undefined> {
  const values: Record<string, string | undefined> = { ...details.styles };
  for (const [property, winner] of Object.entries(details.authoredStyles ?? {})) values[property] = winner.value;
  return values;
}

function refreshDesignSelectionDetails(
  input: Parameters<typeof requestDesignSelectionDetails>[0],
): DesignSelectionDetailDemand {
  const version = nextSelectionVersion();
  const demand = requestDesignSelectionDetails({
    ...input,
    tolerateReadErrors: true,
  });
  void demand.read
    .then(async (details) => {
      if (!details || !selectionDetailDemandIsCurrent(demand)) return;
      demand.fulfilled = true;
      for (const candidate of details) {
        useDesignRuntimeStore
          .getState()
          .publishNodeDetails(
            input.workspaceId,
            input.folder,
            input.frame.file,
            candidate,
            input.frame.sourceVersion,
          );
        clearDesignLivePreviewSettledBy(
          input.workspaceId,
          input.frame.file,
          candidate.oid,
          designRefreshedAuthoredValues(candidate),
        );
      }
      await publishDurableDesignSelection(
        input.workspaceId,
        multiElementSelection(input.frame, details),
        version,
      );
      if (!selectionDetailDemandIsCurrent(demand)) return;
      void captureDesignRuntimeScreenshot(
        input.workspaceId,
        input.folder,
        input.frame.file,
        input.frame.sourceVersion,
        details[0]!.oid,
        1,
      ).catch(() => {});
    })
    .catch(() => {});
  return demand;
}

function scheduleCurrentSelectionDetailDemand(
  demand: DesignSelectionDetailDemand,
): void {
  if (demand.reconcileQueued) return;
  demand.reconcileQueued = true;
  queueMicrotask(() => {
    demand.reconcileQueued = false;
    if (selectionDetailDemandByWorkspace.get(demand.workspaceId) !== demand)
      return;
    const view = designWorkspaceView(demand.workspaceId);
    const snapshot = readSelectionSnapshot(demand.workspaceId);
    const frame = snapshot?.frames.find(
      (candidate) => candidate.file === demand.frame.file,
    );
    const workspace =
      useDesignRuntimeStore.getState().byWorkspace[demand.workspaceId];
    const storeSourceVersion =
      workspace?.frames[demand.frame.file]?.sourceVersion;
    const sourceVersion = frame?.sourceVersion ?? storeSourceVersion;
    const runtime = designFrameRuntime(demand.workspaceId, demand.frame.file);
    const directoryId = snapshot?.directoryId ?? view.directoryId;
    const directoryChanged = directoryId !== demand.directoryId;
    const generationChanged = sourceVersion !== demand.frame.sourceVersion;
    const availabilityChanged =
      directoryChanged ||
      runtime !== demand.runtime ||
      runtime?.sourceVersion !== demand.runtimeSourceVersion ||
      storeSourceVersion !== demand.storeSourceVersion;
    if (
      !sourceVersion ||
      (snapshot && !frame) ||
      storeSourceVersion !== sourceVersion ||
      (!snapshot && generationChanged && !demand.sourceAdvanced) ||
      (!generationChanged && (demand.fulfilled || !availabilityChanged)) ||
      workspace?.folder !== demand.folder ||
      (directoryChanged && demand.directoryId !== undefined) ||
      (view.directoryId !== undefined && view.directoryId !== directoryId) ||
      !selectionIsCurrent(
        demand.workspaceId,
        demand.frame.file,
        demand.nodeIds[0] ?? null,
        demand.generation,
      ) ||
      !runtime ||
      runtime.isActive?.() === false ||
      runtime.sourceVersion !== sourceVersion
    )
      return;
    refreshDesignSelectionDetails({
      workspaceId: demand.workspaceId,
      folder: demand.folder,
      frame: frame ?? { ...demand.frame, sourceVersion },
      nodeIds: view.selectedNodeIds,
      generation: demand.generation,
      forceRuntimeRead: directoryChanged,
    });
  });
}

/** Frame generations are content-addressed: undo and redo return a frame to
 * bytes it had before, and, as in Figma, the selection that state had comes
 * back with it. The last node selection seen in each recent generation. */
const HISTORY_SELECTION_MS = 5_000;
const SELECTION_GENERATIONS_PER_FRAME = 32;
const SELECTION_GENERATION_FRAMES = 256;
const selectionByGeneration = new Map<string, Map<string, readonly DesignSelectionTarget[]>>();
/** What was selected, and in whose tab, when an undo or redo was asked for. */
interface DesignHistoryAsked { readonly selectionEvent?: number; readonly ownerRevision?: number }
const historySelectionByWorkspace = new Map<string, DesignHistoryAsked & { until: number; frame: string }>();

function rememberSelectionGeneration(workspaceId: string, frame: string, sourceVersion: string,
  targets: readonly DesignSelectionTarget[]): void {
  if (!targets.length) return;
  const key = `${workspaceId}\u0000${frame}`;
  const generations = selectionByGeneration.get(key) ?? new Map<string, readonly DesignSelectionTarget[]>();
  selectionByGeneration.delete(key);
  selectionByGeneration.set(key, generations);
  generations.delete(sourceVersion);
  generations.set(sourceVersion, targets);
  while (generations.size > SELECTION_GENERATIONS_PER_FRAME) generations.delete(generations.keys().next().value!);
  while (selectionByGeneration.size > SELECTION_GENERATION_FRAMES) selectionByGeneration.delete(selectionByGeneration.keys().next().value!);
}

function rememberCurrentSelection(workspaceId: string, frame: string, snapshot: DesignRuntimeSnapshot,
  targets: readonly DesignSelectionTarget[]): void {
  // The frame itself is remembered as a selection too, so an undo to this
  // generation never brings back a layer selected before it.
  const selected = targets.filter(target => target.frame === frame && (!target.nodeId || target.nodeId !== snapshot.frame.oid));
  if (selected.every(target => !target.nodeId || treeContainsOid(snapshot.tree, target.nodeId)))
    rememberSelectionGeneration(workspaceId, frame, snapshot.sourceVersion, selected);
}

/** An edit is leaving `sourceVersion`: the selection it is made with belongs
 * to that generation, which an undo back to it brings back, even when the
 * runtime had not shown that generation yet when the selection changed. */
export function rememberDesignEditSelection(workspaceId: string, frame: string, sourceVersion: string,
  made?: readonly DesignSelectionTarget[]): void {
  const root = designRuntimeFrameState(workspaceId, frame)?.snapshot?.frame.oid;
  const selected = (made ?? useDesignWorkspaceUiStore.getState().byWorkspace[workspaceId]?.selectedTargets ?? [])
    .filter(target => target.frame === frame && (!target.nodeId || target.nodeId !== root));
  rememberSelectionGeneration(workspaceId, frame, sourceVersion, selected);
}

/** An undo or redo is being applied; its reply names the frame it changed.
 * The next one can be asked for before that, so each keeps its own request. */
export function beginDesignHistorySelection(workspaceId: string): DesignHistoryAsked {
  const view = useDesignWorkspaceUiStore.getState().byWorkspace[workspaceId];
  historySelectionByWorkspace.delete(workspaceId);
  return { selectionEvent: view?.selectionEvent, ownerRevision: view?.ownerRevision };
}

/** The engine named the frame a history step changed, or none for a step
 * that restores its own frame selection. Until a bounded deadline, the first
 * runtime snapshot of that frame at a remembered generation whose selection
 * differs restores it, whether that snapshot came before or after the reply. */
export function settleDesignHistorySelection(workspaceId: string, frame: string | null, asked: DesignHistoryAsked): void {
  if (frame === null) {
    historySelectionByWorkspace.delete(workspaceId);
    return;
  }
  historySelectionByWorkspace.set(workspaceId, { ...asked, until: performance.now() + HISTORY_SELECTION_MS, frame });
  afterPresses(workspaceId, "history", () => restoreHistorySelection(workspaceId, frame));
}

function restoreHistorySelection(workspaceId: string, frame: string): void {
  const view = designWorkspaceView(workspaceId);
  const runtime = designFrameRuntime(workspaceId, frame);
  // After a deletion, undo can briefly wake the document that still shows
  // the deletion. Like a frame showing only its picture, it can go idle
  // without sending another tree. The saved source identifies the selection.
  const useSaved = !runtime || runtime.isActive?.() === false || (view.selectionRemoved && view.selectedFrame === frame);
  const sourceVersion = useSaved ? readSelectionSnapshot(workspaceId)?.frames.find(({ file }) => file === frame)?.sourceVersion : undefined;
  const snapshot = sourceVersion ? { sourceVersion } : designRuntimeFrameState(workspaceId, frame)?.snapshot;
  const restored = snapshot && (!("tree" in snapshot) || holdsEveryLayer(snapshot)) ? historySelectionFor(workspaceId, frame, snapshot, view.selectedTargets) : null;
  if (restored) void selectDesignTargets({ workspaceId, folder: useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.folder ?? "",
    targets: restored, explicit: false }).catch(() => {});
}

/** Until the frame shows what the last undo or redo brought back, and that is
 * selected again. */
export async function designHistorySelectionShown(workspaceId: string): Promise<void> {
  const pending = historySelectionByWorkspace.get(workspaceId), view = designWorkspaceView(workspaceId);
  if (!pending || view.selectionEvent !== pending.selectionEvent) return;
  const saved = readSelectionSnapshot(workspaceId)?.frames.find(({ file }) => file === pending.frame)?.sourceVersion;
  const wanted = saved && selectionByGeneration.get(`${workspaceId}\u0000${pending.frame}`)?.get(saved);
  const keys = (targets: readonly DesignSelectionTarget[]) => targets.filter(({ frame }) => frame === pending.frame).map(designSelectionTargetKey).join();
  if (!wanted || keys(wanted) === keys(view.selectedTargets)) return;
  await new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); leave(); resolve(); };
    const leave = useDesignWorkspaceUiStore.subscribe(() => { if (designWorkspaceView(workspaceId).selectedTargets !== view.selectedTargets) done(); });
    const timer = setTimeout(done, 2_000);
  });
}

export interface DesignCommandLayers {
  readonly view: ReturnType<typeof designWorkspaceView>;
  /** The person has selected something else since the key: that stays selected. */
  readonly left: boolean;
}

/** The layers of a command whose key came while an undo or another command
 * still ran. That can take away the very layers that are selected and selects
 * others, so the command comes after it and is about those. What the person
 * selects after the key is for the next command. */
export async function designLayersAfter(workspaceId: string, earlier: Promise<void>,
  made: (frame: string, sourceVersion: string) => readonly string[] | undefined = () => undefined): Promise<DesignCommandLayers | null> {
  const owner = captureDesignPageOwner(workspaceId), pressed = designWorkspaceView(workspaceId), frame = pressed.selectedFrame;
  // Read now: a later selection is remembered for one of these generations too.
  const remembered = new Map(selectionByGeneration.get(`${workspaceId}\u0000${frame}`));
  await earlier;
  await designHistorySelectionShown(workspaceId);
  if (!isCurrentDesignPageOwner(owner)) return null;
  const view = designWorkspaceView(workspaceId);
  if (view.selectionEvent === pressed.selectionEvent) return { view, left: false };
  const saved = readSelectionSnapshot(workspaceId)?.frames.find(({ file }) => file === frame)?.sourceVersion;
  const shown = frame ? designRuntimeFrameState(workspaceId, frame)?.snapshot : undefined;
  const gone = (nodeId: string) => shown?.sourceVersion === saved && shown !== undefined && holdsEveryLayer(shown) && !treeContainsOid(shown.tree, nodeId);
  const targets = (saved && frame && made(frame, saved)?.map((nodeId): DesignSelectionTarget => ({ frame, nodeId })) || saved && remembered.get(saved) || pressed.selectedTargets)
    .filter((target) => target.frame === frame && (!target.nodeId || !gone(target.nodeId)));
  const nodeIds = targets.flatMap(({ nodeId }) => nodeId ? [nodeId] : []);
  return { left: true, view: { ...view, selectedFrame: frame, selectedTargets: targets, selectedNodeIds: nodeIds, selectedNodeId: nodeIds[0] ?? null, frameSelected: false } };
}

function historySelectionFor(workspaceId: string, frame: string, snapshot: Pick<DesignRuntimeSnapshot, "sourceVersion"> & Partial<Pick<DesignRuntimeSnapshot, "tree">>,
  current: readonly DesignSelectionTarget[]): readonly DesignSelectionTarget[] | null {
  const pending = historySelectionByWorkspace.get(workspaceId);
  if (!pending || pending.frame !== frame || pending.until < performance.now()) return null;
  // A selection made after the step was asked for is newer than the one it would bring back.
  const view = useDesignWorkspaceUiStore.getState().byWorkspace[workspaceId];
  if (view?.selectionEvent !== pending.selectionEvent || (view?.ownerRevision ?? 0) !== (pending.ownerRevision ?? 0)) {
    historySelectionByWorkspace.delete(workspaceId);
    return null;
  }
  const there = (target: DesignSelectionTarget) => !target.nodeId || !snapshot.tree || treeContainsOid(snapshot.tree, target.nodeId);
  // What is selected in other frames stays as well.
  const here = current.filter((target) => target.frame === frame);
  // Nothing was selected in that generation: only a layer it doesn't have goes.
  const remembered = selectionByGeneration.get(`${workspaceId}\u0000${frame}`)?.get(snapshot.sourceVersion) ?? here.filter(there);
  if (!remembered.every(there)) return null;
  const same = remembered.length === here.length &&
    remembered.every((target, index) => designSelectionTargetKey(target) === designSelectionTargetKey(here[index]!));
  if (same) return null;
  historySelectionByWorkspace.delete(workspaceId);
  return remembered;
}

useDesignWorkspaceUiStore.subscribe((state, previous) => {
  for (const [workspaceId, view] of Object.entries(state.byWorkspace)) {
    if (!view || view.selectedTargets === previous.byWorkspace[workspaceId]?.selectedTargets) continue;
    const saving = selectionSave(workspaceId);
    for (const file of new Set(view.selectedTargets.map(target => target.frame))) {
      // A click after an edit belongs to the result of that edit. Capture
      // both the click and this save before another delete or undo queues.
      if (saving) {
        void saving.then(() => {
          if (designWorkspaceView(workspaceId).directoryRevision !== view.directoryRevision) return;
          const saved = readSelectionSnapshot(workspaceId)?.frames.find(frame => frame.file === file);
          if (saved) rememberDesignEditSelection(workspaceId, file, saved.sourceVersion, view.selectedTargets);
        });
        continue;
      }
      const snapshot = designRuntimeFrameState(workspaceId, file)?.snapshot;
      if (snapshot) rememberCurrentSelection(workspaceId, file, snapshot, view.selectedTargets);
    }
  }
});

useDesignRuntimeStore.subscribe((state, previous) => {
  for (const demand of selectionDetailDemandByWorkspace.values()) {
    const frame =
      state.byWorkspace[demand.workspaceId]?.frames[demand.frame.file];
    const previousFrame =
      previous.byWorkspace[demand.workspaceId]?.frames[demand.frame.file];
    if (previousFrame && !frame) {
      clearSelectionDetailDemand(demand.workspaceId);
    } else if (frame?.sourceVersion !== previousFrame?.sourceVersion) {
      if (previousFrame?.sourceVersion === demand.frame.sourceVersion)
        demand.sourceAdvanced = true;
      scheduleCurrentSelectionDetailDemand(demand);
    }
  }
});

useDesignWorkspaceUiStore.subscribe((state) => {
  for (const demand of selectionDetailDemandByWorkspace.values()) {
    const view = state.byWorkspace[demand.workspaceId];
    if (
      !view ||
      (view.ownerRevision ?? 0) !== demand.ownerRevision ||
      view.selectedFrame !== demand.frame.file ||
      view.selectedNodeIds.join("\u0000") !== demand.nodeIds.join("\u0000")
    )
      clearSelectionDetailDemand(demand.workspaceId);
    else {
      const directoryId =
        readSelectionSnapshot(demand.workspaceId)?.directoryId ??
        view.directoryId;
      if (directoryId !== demand.directoryId) {
        if (demand.directoryId !== undefined)
          clearSelectionDetailDemand(demand.workspaceId);
        else {
          demand.controller.abort();
          scheduleCurrentSelectionDetailDemand(demand);
        }
      }
    }
  }
});

export async function settleDesignSelectionDetails(
  workspaceId: string,
  frame: string,
  sourceVersion: string,
): Promise<void> {
  for (;;) {
    let demand = selectionDetailDemandByWorkspace.get(workspaceId);
    if (
      !demand ||
      demand.frame.file !== frame ||
      demand.frame.sourceVersion !== sourceVersion
    )
      return;
    if (!demand.freshRead && selectionDetailDemandIsCurrent(demand)) {
      demand = refreshDesignSelectionDetails({
        workspaceId,
        folder: demand.folder,
        frame: demand.frame,
        nodeIds: demand.nodeIds,
        generation: demand.generation,
        forceRuntimeRead: true,
      });
    }
    await demand.read.catch(() => null);
    if (selectionDetailDemandByWorkspace.get(workspaceId) === demand) return;
  }
}

function frameSelection(frame: DesignCanvasFrameWire) {
  return {
    frame: frame.file,
    sourceVersion: frame.sourceVersion,
    updatedAt: Date.now(),
    nodeIds: [],
    breadcrumb: [frame.title],
    rects: [
      {
        x: frame.x,
        y: frame.y,
        width: frame.width,
        height: frame.height,
      },
    ],
    keyComputedStyles: {},
  };
}

/** Selection is persisted across the engine trust boundary, whose compact
 * context contract is intentionally capped at 64 properties. The inspector
 * keeps the complete runtime details locally; this projection only chooses a
 * stable, useful summary for integrations and session restoration. */
/** The engine refuses a selection whose key styles hold a long or control
 * character value (a layered background's resolved URLs); such a value is
 * left out instead, as it is only a hint. */
const persistableKeyStyle = (property: string, value: string) =>
  /^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(property) && value.length <= 512 &&
  ![...value].some((character) => {
    const code = character.charCodeAt(0);
    return code === 127 || (code < 32 && code !== 9 && code !== 10 && code !== 13);
  });

export function designPersistedKeyStyles(styles: Record<string, string>) {
  const projected: Record<string, string> = {};
  let count = 0;
  for (const property of PERSISTED_KEY_STYLE_PRIORITY) {
    if (count >= MAX_PERSISTED_KEY_STYLES) break;
    const value = styles[property];
    if (value === undefined || !persistableKeyStyle(property, value)) continue;
    projected[property] = value;
    count += 1;
  }
  for (const [property, value] of Object.entries(styles)) {
    if (count >= MAX_PERSISTED_KEY_STYLES) break;
    if (Object.hasOwn(projected, property) || !persistableKeyStyle(property, value)) continue;
    projected[property] = value;
    count += 1;
  }
  return projected;
}

function elementSelection(
  frame: DesignCanvasFrameWire,
  details: DesignRuntimeNodeDetails,
) {
  return {
    frame: frame.file,
    sourceVersion: frame.sourceVersion,
    updatedAt: Date.now(),
    // An agent is told about the instance a selected part belongs to.
    nodeIds: [designComponentPartHost(details.oid)],
    breadcrumb: details.breadcrumb,
    rects: [details.rect],
    keyComputedStyles: designPersistedKeyStyles(details.styles),
  };
}

function multiElementSelection(
  frame: DesignCanvasFrameWire,
  details: readonly DesignRuntimeNodeDetails[],
) {
  const primary = details[0]!;
  const keyComputedStyles = designPersistedKeyStyles(primary.styles);
  for (const property of Object.keys(keyComputedStyles)) {
    if (
      details.some(
        (candidate) => candidate.styles[property] !== primary.styles[property],
      )
    ) {
      delete keyComputedStyles[property];
    }
  }
  return {
    frame: frame.file,
    sourceVersion: frame.sourceVersion,
    updatedAt: Date.now(),
    nodeIds: details.map((candidate) => designComponentPartHost(candidate.oid)),
    breadcrumb: primary.breadcrumb,
    rects: details.map((candidate) => candidate.rect),
    keyComputedStyles,
  };
}

function screenshotBase64(screenshot: DesignRuntimeScreenshot): string | null {
  const match = /^data:[^;]+;base64,([A-Za-z0-9+/]+={0,2})$/.exec(
    screenshot.dataUrl,
  );
  return match?.[1] ?? null;
}

/** Capture real rendered pixels once and share the same immutable image with
 * future design integrations and screenshot tooling. */
export async function captureDesignRuntimeScreenshot(
  workspaceId: string,
  folder: string,
  frame: string,
  sourceVersion: string,
  nodeId: string | null,
  scale: number,
): Promise<DesignRuntimeScreenshot | null> {
  const runtime = designFrameRuntime(workspaceId, frame);
  if (!runtime || runtime.isActive?.() === false) return null;
  // A still is the source's picture; a variant shown is only a view of it.
  const record = readSelectionSnapshot(workspaceId)?.frames.find((candidate) => candidate.file === frame);
  if (record?.component && designShownComponentVariant(workspaceId, record)) return null;
  const screenshot = await designBackgroundWork.schedule(
    `capture:${workspaceId}\0${frame}\0${nodeId ?? ""}`,
    async () => {
      if (
        runtime.isActive?.() === false ||
        designFrameRuntime(workspaceId, frame) !== runtime ||
        (runtime.sourceVersion !== undefined &&
          runtime.sourceVersion !== sourceVersion)
      )
        return null;
      return runtime.captureScreenshot(nodeId, scale, undefined, nodeId ? "visible" : "nearby");
    },
  );
  if (
    !screenshot ||
    runtime.isActive?.() === false ||
    designFrameRuntime(workspaceId, frame) !== runtime
  )
    return null;
  if (screenshot.sourceVersion !== sourceVersion) return null;
  const data = screenshotBase64(screenshot);
  if (!data) return null;
  const currentFrame = designRuntimeFrameState(workspaceId, frame);
  if (
    currentFrame?.sourceVersion !== undefined &&
    currentFrame.sourceVersion !== sourceVersion
  ) {
    return null;
  }
  const capturedAt = Date.now();
  // The renderer already validated the runtime generation and image payload.
  // Publish those confirmed pixels synchronously before the durable bridge
  // write so an unavoidable document navigation can use them as its cover
  // even when engine persistence is briefly back-pressured.
  useDesignRuntimeStore
    .getState()
    .publishScreenshot(workspaceId, folder, frame, screenshot, sourceVersion);
  await designSetScreenshot(workspaceId, {
    frame,
    nodeId,
    mimeType: screenshot.mimeType,
    data,
    width: screenshot.width,
    height: screenshot.height,
    scale: screenshot.scale,
    capturedAt,
    sourceVersion,
  });
  return screenshot;
}

/** Make a frame the workspace's active frame, clearing any node selection.
 * `options.selected` marks the frame itself as the selection target (label
 * click, Layers row, Escape from a root child); without it the frame is only
 * activated — the Figma-like "nothing selected" resting state. */
export async function selectDesignFrame(
  workspaceId: string,
  frame: DesignFrameView | null,
  options?: {
    selected?: boolean;
    additive?: boolean;
    explicit?: boolean;
    targets?: readonly DesignSelectionTarget[];
    /** A user gesture on the canvas: bring the frame's Layers row into view.
     * Off by default, because the resting activation republishes on every
     * snapshot and must not pull the list away from where the user left it. */
    reveal?: boolean;
    /** What was selected is gone; nobody cleared the selection. */
    removed?: boolean;
    owner?: DesignPageOwner;
  },
): Promise<void> {
  const owner = options?.owner ?? captureDesignPageOwner(workspaceId);
  if (owner.workspaceId !== workspaceId || !selectionPageOwnerIsCurrent(owner) ||
    (frame?.pageId && owner.pageId && frame.pageId !== owner.pageId)) return;
  if (frame && options?.additive) {
    const current = designWorkspaceView(workspaceId);
    const target = { frame: frame.file };
    const selected = current.selectedTargets.some(candidate => designSelectionTargetKey(candidate) === designSelectionTargetKey(target));
    await selectDesignTargets({ workspaceId, folder: useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.folder ?? "", owner,
      frames: [frame, ...designFrameViews(readSelectionSnapshot(workspaceId))],
      targets: selected ? current.selectedTargets.filter(candidate => designSelectionTargetKey(candidate) !== designSelectionTargetKey(target)) : [target, ...current.selectedTargets] });
    return;
  }
  clearSelectionDetailDemand(workspaceId);
  const version = nextSelectionVersion();
  if (!frame) {
    nextGeneration(selectionGenerationByWorkspace, workspaceId);
    if (designWorkspaceView(workspaceId).selectedFrame !== null) {
      useDesignWorkspaceUiStore.getState().setSelectedFrame(workspaceId, null, owner);
    }
    await designSetSelection(workspaceId, null, version);
    return;
  }
  const frameSelected = options?.selected === true;
  const current = designWorkspaceView(workspaceId);
  if (
    options?.explicit !== false ||
    options?.targets ||
    current.selectedFrame !== frame.file ||
    current.selectedNodeId !== null ||
    current.frameSelected !== frameSelected
  ) {
    // A passive refresh of the same frame must not cancel a pending hit test.
    nextGeneration(selectionGenerationByWorkspace, workspaceId);
    const store = useDesignWorkspaceUiStore.getState();
    if (options?.targets) store.setSelectedTargets(workspaceId, options.targets, { owner, activeFrame: frame.file, explicit: options.explicit });
    else store.setSelection(workspaceId, frame.file, null, undefined, {
        frameSelected,
        owner,
        additive: options?.additive,
        toggle: options?.additive,
        explicit: options?.explicit,
        removed: options?.removed,
      });
  }
  if (options?.reveal) revealDesignSelectionPath(workspaceId, frame, []);
  // Metadata selection is immediate. Old pixels/runtime geometry cannot be
  // promoted to authority while current source is still being prepared.
  if (!isPreparedDesignFrame(frame)) {
    await designSetSelection(workspaceId, null, version);
    return;
  }
  await publishDurableDesignSelection(
    workspaceId,
    frameSelection(frame),
    version,
  );
}

export async function selectDesignNode(input: {
  workspaceId: string;
  folder: string;
  frame: DesignCanvasFrameWire;
  nodeId: string;
  details?: DesignRuntimeNodeDetails;
  /** Runtime revisions can change computed values without changing source. */
  forceRuntimeRead?: boolean;
  /** Exact-source local selection is ready; engine persistence may still wait. */
  onLocalSelection?: (details: DesignRuntimeNodeDetails) => void;
  /** Open and scroll to the Layers row (default). Background re-selection of
   * an unchanged node passes false so the user's folds and scroll survive. */
  reveal?: boolean;
  /** The transfer already published this selection before the destination painted. */
  explicit?: boolean;
  owner?: DesignPageOwner;
  targets?: readonly DesignSelectionTarget[];
}): Promise<DesignRuntimeNodeDetails | null> {
  const { workspaceId, folder, nodeId } = input;
  const owner = input.owner ?? captureDesignPageOwner(workspaceId);
  if (owner.workspaceId !== workspaceId || !selectionPageOwnerIsCurrent(owner) ||
    (input.frame.pageId && owner.pageId && input.frame.pageId !== owner.pageId)) return null;
  const frame = currentDesignSelectionFrame(workspaceId, input.frame);
  const generation = nextGeneration(
    selectionGenerationByWorkspace,
    workspaceId,
  );
  const version = nextSelectionVersion();
  const current = designWorkspaceView(workspaceId);
  const explicit = input.explicit ?? input.reveal !== false;
  if (
    explicit || input.targets ||
    current.selectedFrame !== frame.file ||
    current.selectedNodeId !== nodeId ||
    current.selectedNodeIds.length !== 1 ||
    current.selectedNodeIds[0] !== nodeId
  ) {
    const store = useDesignWorkspaceUiStore.getState();
    if (input.targets) store.setSelectedTargets(workspaceId, input.targets, { owner, explicit });
    else store.setSelection(workspaceId, frame.file, nodeId, undefined, { owner, explicit });
  }
  if (input.reveal !== false) {
    revealDesignSelectionPath(workspaceId, frame, [nodeId]);
  }

  const demand = requestDesignSelectionDetails({
    workspaceId,
    folder,
    frame,
    nodeIds: [nodeId],
    generation,
    details: input.details ? [input.details] : undefined,
    forceRuntimeRead: input.forceRuntimeRead,
  });
  const details = (await demand.read)?.[0];
  if (
    !selectionPageOwnerIsCurrent(owner) || !details ||
    details.sourceVersion !== frame.sourceVersion ||
    !selectionIsCurrent(workspaceId, frame.file, nodeId, generation) ||
    !selectionDetailDemandIsCurrent(demand)
  ) {
    return null;
  }

  demand.fulfilled = true;
  useDesignRuntimeStore
    .getState()
    .publishNodeDetails(
      workspaceId,
      folder,
      frame.file,
      details,
      frame.sourceVersion,
    );
  clearDesignLivePreview(workspaceId, frame.file, nodeId);
  input.onLocalSelection?.(details);
  await publishDurableDesignSelection(
    workspaceId,
    elementSelection(frame, details),
    version,
  );
  if (
    !selectionIsCurrent(workspaceId, frame.file, nodeId, generation) ||
    !selectionDetailDemandIsCurrent(demand)
  ) {
    return null;
  }
  void captureDesignRuntimeScreenshot(
    workspaceId,
    folder,
    frame.file,
    frame.sourceVersion,
    nodeId,
    1,
  ).catch(() => {
    // Selection and computed readback remain useful when raster capture fails.
  });
  return details;
}

/** Publish a primary-first additive selection as one renderer+engine state
 * transition. A valid requested primary is retained when the group exceeds the
 * shared limit; overflow is removed from the tail of the remaining members.
 * Runtime reads resolve in parallel and the existing generation guard prevents
 * an older group from replacing a newer click. */
export async function selectDesignNodes(input: {
  workspaceId: string;
  folder: string;
  frame: DesignCanvasFrameWire;
  nodeIds: readonly string[];
  primaryNodeId?: string;
  details?: readonly DesignRuntimeNodeDetails[];
  /** Runtime revisions can change computed values without changing source. */
  forceRuntimeRead?: boolean;
  /** Open and scroll to the primary Layers row (default); see selectDesignNode. */
  reveal?: boolean;
  explicit?: boolean;
  owner?: DesignPageOwner;
  targets?: readonly DesignSelectionTarget[];
}): Promise<DesignRuntimeNodeDetails[] | null> {
  const owner = input.owner ?? captureDesignPageOwner(input.workspaceId);
  if (owner.workspaceId !== input.workspaceId || !selectionPageOwnerIsCurrent(owner) ||
    (input.frame.pageId && owner.pageId && input.frame.pageId !== owner.pageId)) return null;
  const frame = currentDesignSelectionFrame(input.workspaceId, input.frame);
  const unique = [...new Set(input.nodeIds.filter(isValidDesignNodeId))];
  const primary =
    (input.primaryNodeId && unique.includes(input.primaryNodeId)
      ? input.primaryNodeId
      : unique[0]) ?? null;
  if (!primary) {
    await selectDesignFrame(input.workspaceId, frame, { owner });
    return [];
  }
  const nodeIds = [
    primary,
    ...unique
      .filter((nodeId) => nodeId !== primary)
      .slice(0, DESIGN_SELECTION_NODE_LIMIT - 1),
  ];
  const generation = nextGeneration(
    selectionGenerationByWorkspace,
    input.workspaceId,
  );
  const version = nextSelectionVersion();
  const store = useDesignWorkspaceUiStore.getState(), explicit = input.explicit ?? input.reveal !== false;
  if (input.targets) store.setSelectedTargets(input.workspaceId, input.targets, { owner, explicit });
  else store.setSelection(input.workspaceId, frame.file, primary, nodeIds, { owner, explicit });
  if (input.reveal !== false) {
    revealDesignSelectionPath(input.workspaceId, frame, nodeIds);
  }

  const demand = requestDesignSelectionDetails({
    ...input,
    frame,
    nodeIds,
    generation,
    tolerateReadErrors: true,
  });
  const resolved = await demand.read;
  const current = designWorkspaceView(input.workspaceId);
  if (
    !resolved ||
    !selectionDetailDemandIsCurrent(demand) ||
    selectionGenerationByWorkspace.get(input.workspaceId) !== generation ||
    current.selectedFrame !== frame.file ||
    current.selectedNodeId !== primary ||
    current.selectedNodeIds.join("\u0000") !== nodeIds.join("\u0000") ||
    resolved.some(
      (details) => !details || details.sourceVersion !== frame.sourceVersion,
    )
  ) {
    return null;
  }
  const details = resolved as DesignRuntimeNodeDetails[];
  demand.fulfilled = true;
  for (const candidate of details) {
    useDesignRuntimeStore
      .getState()
      .publishNodeDetails(
        input.workspaceId,
        input.folder,
        frame.file,
        candidate,
        frame.sourceVersion,
      );
    clearDesignLivePreview(input.workspaceId, frame.file, candidate.oid);
  }
  await publishDurableDesignSelection(
    input.workspaceId,
    multiElementSelection(frame, details),
    version,
  );
  if (
    selectionGenerationByWorkspace.get(input.workspaceId) !== generation ||
    !selectionDetailDemandIsCurrent(demand)
  ) {
    return null;
  }
  void captureDesignRuntimeScreenshot(
    input.workspaceId,
    input.folder,
    frame.file,
    frame.sourceVersion,
    primary,
    1,
  ).catch(() => {});
  return details;
}

export async function toggleDesignNodeSelection(input: {
  workspaceId: string;
  folder: string;
  frame: DesignCanvasFrameWire;
  nodeId: string;
  details?: DesignRuntimeNodeDetails;
  owner?: DesignPageOwner;
}): Promise<DesignRuntimeNodeDetails[] | null> {
  const current = designWorkspaceView(input.workspaceId);
  const target = { frame: input.frame.file, nodeId: input.nodeId };
  return selectDesignTargets({ ...input,
    targets: toggleDesignTarget(current.selectedTargets, target),
    frames: [input.frame, ...designFrameViews(readSelectionSnapshot(input.workspaceId))],
    details: input.details ? [input.details] : undefined,
  });
}

/** A restored or remembered selection of a part no control drives (it has
 * no row and cannot be clicked) lands on its instance; one host stands for
 * several of its parts. Other targets are unchanged. */
function selectableDesignTargets(targets: readonly DesignSelectionTarget[], frames: readonly DesignFrameView[]): readonly DesignSelectionTarget[] {
  if (!targets.some((target) => target.nodeId && isDesignComponentPartNodeId(target.nodeId))) return targets;
  const seen = new Set<string>();
  const next: DesignSelectionTarget[] = [];
  for (const target of targets) {
    const frame = target.nodeId && isDesignComponentPartNodeId(target.nodeId) ? frames.find((candidate) => candidate.file === target.frame) : undefined;
    const kept = frame && isPreparedDesignFrame(frame) && !designPartSelectable(frame, target.nodeId!)
      ? { ...target, nodeId: designComponentPartHost(target.nodeId!) }
      : target;
    const key = designSelectionTargetKey(kept);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(kept);
  }
  return next;
}

export async function selectDesignTargets(input: {
  workspaceId: string;
  folder: string;
  targets: readonly DesignSelectionTarget[];
  frames?: readonly DesignFrameView[];
  details?: readonly DesignRuntimeNodeDetails[];
  owner?: DesignPageOwner;
  explicit?: boolean;
}): Promise<DesignRuntimeNodeDetails[] | null> {
  const owner = input.owner ?? captureDesignPageOwner(input.workspaceId);
  if (owner.workspaceId !== input.workspaceId || !selectionPageOwnerIsCurrent(owner)) return null;
  const frames = input.frames ?? designFrameViews(readSelectionSnapshot(input.workspaceId));
  const targets = normalizeDesignSelectedTargets(selectableDesignTargets(input.targets, frames),
    input.explicit === false ? undefined : reportDesignSelectionLimit);
  const primary = targets[0];
  const frame = frames.find(candidate => candidate.file === primary?.frame);
  if (primary?.nodeId && frame && isPreparedDesignFrame(frame)) return selectDesignNodes({ ...input, targets, frame,
    nodeIds: targets.filter(target => target.frame === frame.file && target.nodeId).map(target => target.nodeId!),
    primaryNodeId: primary.nodeId, reveal: input.explicit !== false,
  });
  if (primary && frame) {
    await selectDesignFrame(input.workspaceId, frame, { selected: true, targets, owner, explicit: input.explicit, reveal: input.explicit !== false });
    return [];
  }
  clearSelectionDetailDemand(input.workspaceId);
  nextGeneration(selectionGenerationByWorkspace, input.workspaceId);
  useDesignWorkspaceUiStore.getState().setSelectedTargets(input.workspaceId, targets, { owner, explicit: input.explicit });
  await designSetSelection(input.workspaceId, null, nextSelectionVersion());
  return [];
}

export function clearDesignCanvasSelection(workspaceId: string, owner: DesignPageOwner, targets: readonly DesignSelectionTarget[]): void {
  if (owner.workspaceId !== workspaceId || !selectionPageOwnerIsCurrent(owner)) return;
  clearSelectionDetailDemand(workspaceId);
  nextGeneration(selectionGenerationByWorkspace, workspaceId);
  const current = designWorkspaceView(workspaceId);
  const removed = new Set(targets.map(designSelectionTargetKey));
  const remaining = current.selectedTargets.filter(target => !removed.has(designSelectionTargetKey(target)));
  if (remaining.length === current.selectedTargets.length) {
    notifyDesignSelectionSnapshot(workspaceId);
    return;
  }
  if (remaining.length) {
    void selectDesignTargets({ workspaceId, folder: useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.folder ?? "", targets: remaining, owner, explicit: false }).catch(() => {});
    return;
  }
  useDesignWorkspaceUiStore.getState().setSelectedTargets(workspaceId, remaining, { owner, explicit: false });
  void designSetSelection(workspaceId, null, nextSelectionVersion()).catch(() => {});
}

export async function selectDesignNodeAtLocation(input: {
  workspaceId: string;
  folder: string;
  frame: DesignCanvasFrameWire;
  x: number;
  y: number;
  mode?: DesignRuntimeHitMode;
  selectedNodeId?: string | null;
}): Promise<DesignRuntimeNodeDetails | null> {
  const owner = captureDesignPageOwner(input.workspaceId);
  const runtime = designFrameRuntime(input.workspaceId, input.frame.file);
  if (!runtime) {
    await selectDesignFrame(input.workspaceId, input.frame);
    return null;
  }
  const generation = nextGeneration(
    selectionGenerationByWorkspace,
    input.workspaceId,
  );
  const details = await runtime.getElementAtLoc(input.x, input.y, {
    mode: input.mode,
    selectedNodeId: input.selectedNodeId,
  });
  if (!selectionPageOwnerIsCurrent(owner) || selectionGenerationByWorkspace.get(input.workspaceId) !== generation) {
    return null;
  }
  if (!details) {
    await selectDesignFrame(input.workspaceId, input.frame);
    return null;
  }
  return selectDesignNode({ ...input, owner, nodeId: details.oid, details });
}

/** Presses still looking for the layer under them, by workspace. */
const pressesLooking = new Map<string, number>();
/** What settles by itself leaves the selection to such a press. */
export const designPressIsLooking = (workspaceId: string): boolean => pressesLooking.has(workspaceId);
const waitingForPresses = new Map<string, Map<string, () => void>>();
/** Runs `settle` once no press is looking any more. Only the newest one of
 * `about` still counts then. */
function afterPresses(workspaceId: string, about: string, settle: () => void): void {
  if (!designPressIsLooking(workspaceId)) return settle();
  const waiting = waitingForPresses.get(workspaceId) ?? new Map<string, () => void>();
  waitingForPresses.set(workspaceId, waiting.set(about, settle));
}

/** Canvas body selection shares the generation used by Layers, frame labels,
 * and outside clicks. A late hit can never reopen a selection they replaced.
 * Entering a frame is synchronous; only explicit nested intent needs a hit. */
export async function selectDesignFrameBodyAtLocation(
  input: DesignFrameBodyPress,
): Promise<DesignRuntimeNodeDetails | null> {
  const { workspaceId } = input;
  pressesLooking.set(workspaceId, (pressesLooking.get(workspaceId) ?? 0) + 1);
  try {
    return await selectFrameBodyAt(input);
  } finally {
    const left = pressesLooking.get(workspaceId)! - 1;
    if (left) pressesLooking.set(workspaceId, left);
    else {
      pressesLooking.delete(workspaceId);
      const waiting = waitingForPresses.get(workspaceId);
      waitingForPresses.delete(workspaceId);
      waiting?.forEach((settle) => settle());
    }
  }
}

interface DesignFrameBodyPress {
  workspaceId: string;
  folder: string;
  frame: DesignCanvasFrameWire;
  x: number;
  y: number;
  intent: DesignFrameBodyIntent;
  additive?: boolean;
  /** A press that may become a drag selects the layer under it and leaves
   * the selection alone when there is none: the frame is not its target. */
  layersOnly?: boolean;
  /** Runs the document of a frame that only shows its picture, so that a deep
   * press finds its layer there. Without it such a press selects the frame. */
  open?: (wanted: () => boolean, press: (frame: DesignCanvasFrameWire) => Promise<DesignRuntimeNodeDetails | null>) => Promise<DesignRuntimeNodeDetails | null>;
  /** The frame's file is being read again: a deep press waits for that. */
  reading?: boolean;
  /** Single-node entry can open its editor before selection persistence. */
  onLocalSelection?: (details: DesignRuntimeNodeDetails) => void;
  owner?: DesignPageOwner;
}

/** The layer a press starts from. One that an undo took away stays selected
 * until the press is over, so the one it brings back counts by then. */
function selectedLayerIn(workspaceId: string, frame: string, nodeId: string | null): string | null {
  const snapshot = designRuntimeFrameState(workspaceId, frame)?.snapshot;
  if (!nodeId || !snapshot || !holdsEveryLayer(snapshot)) return nodeId;
  const there = (id: string | null) => id !== null && treeContainsOid(snapshot.tree, designComponentPartHost(id));
  if (there(nodeId)) return nodeId;
  const remembered = selectionByGeneration.get(`${workspaceId}\u0000${frame}`)?.get(snapshot.sourceVersion);
  return remembered?.find((target) => there(target.nodeId ?? null))?.nodeId ?? nodeId;
}

async function selectFrameBodyAt(
  input: DesignFrameBodyPress,
  retries = 2,
): Promise<DesignRuntimeNodeDetails | null> {
  const { workspaceId, frame } = input;
  const owner = input.owner ?? captureDesignPageOwner(workspaceId);
  if (!selectionPageOwnerIsCurrent(owner)) return null;
  const current = designWorkspaceView(workspaceId);
  const selectedId =
    current.selectedFrame === frame.file ? selectedLayerIn(workspaceId, frame.file, current.selectedNodeId) : null;
  // Inside an entered instance (a part selected) a click picks another part;
  // a double-click on a selected instance enters it. Only a frame that
  // places instances ever asks for a part.
  const enteredHost = selectedId && frame.instances && !input.additive
    ? isDesignComponentPartNodeId(selectedId)
      ? designComponentPartHost(selectedId)
      : input.intent === "descend" && Object.hasOwn(frame.instances.hosts, selectedId) && !frame.instances.hosts[selectedId]!.missing ? selectedId : null
    : null;
  // The layers around an instance know its host, not its parts.
  const selectedNodeId = selectedId ? designComponentPartHost(selectedId) : null;
  const labeledFrame = frame.kind !== "text";
  const selectFrame = async (shown: DesignFrameView = frame) => {
    if (input.layersOnly) return null;
    // Empty-space Shift-click must not replace an existing group of layers.
    if (input.additive && current.selectedFrame === frame.file && current.selectedNodeIds.length > 0) return null;
    const selected = !(
      input.additive &&
      current.selectedFrame === frame.file &&
      current.frameSelected
    );
    // A click on the frame is a user gesture: bring its Layers row into view,
    // even when the frame was already the selection.
    await selectDesignFrame(workspaceId, shown, { selected: input.additive ? true : selected, additive: input.additive, reveal: selected, owner });
    return null;
  };
  if (labeledFrame && input.intent === "plain" && !selectedNodeId) {
    return selectFrame();
  }
  const generation = nextGeneration(
    selectionGenerationByWorkspace,
    workspaceId,
  );
  const runtime = designFrameRuntime(workspaceId, frame.file);
  if ((!runtime || input.reading) && input.intent === "deepest" && input.open) {
    if (!retries) return null;
    const wanted = () => selectionPageOwnerIsCurrent(owner) && selectionGenerationByWorkspace.get(workspaceId) === generation;
    let found = false;
    const details = await input.open(wanted, (opened) => {
      found = true;
      return selectFrameBodyAt({ ...input, owner, frame: opened, reading: false }, retries - 1);
    });
    if (found || !wanted()) return details;
    // One whose file has an error can't open.
    const shown = designFrameViews(readSelectionSnapshot(workspaceId)).find(({ file }) => file === frame.file);
    return shown ? selectFrame(shown) : null;
  }
  if (!runtime) return selectFrame();
  const isCurrent = () => {
    const state = designRuntimeFrameState(workspaceId, frame.file);
    return (
      selectionPageOwnerIsCurrent(owner) && selectionGenerationByWorkspace.get(workspaceId) === generation &&
      designFrameRuntime(workspaceId, frame.file) === runtime &&
      (runtime.sourceVersion
        ? runtime.sourceVersion === frame.sourceVersion
        : !state?.sourceVersion || state.sourceVersion === frame.sourceVersion)
    );
  };
  const retryAdoptedClick = async (): Promise<DesignRuntimeNodeDetails | null> => {
    const wanted = () => retries > 0 && selectionPageOwnerIsCurrent(owner) &&
      selectionGenerationByWorkspace.get(workspaceId) === generation;
    if (!wanted()) return null;
    // Typed words load a new document, which can take the old one's place while
    // the hit is on its way; a style's document is ahead of the save for a
    // moment. Look again once the two agree.
    const saved = () => currentDesignSelectionFrame(workspaceId, frame).sourceVersion;
    let live = designFrameRuntime(workspaceId, frame.file);
    for (let wait = 0; (!live || live.sourceVersion !== saved()) && wait < 2_000; wait += 16) {
      // After Delete the frame can return to its picture while the hit is in flight.
      // Its editor only comes back if the click opens it.
      if (!live && input.intent === "deepest" && input.open)
        return input.open(wanted, opened => selectFrameBodyAt({ ...input, owner, frame: opened, reading: false }, retries - 1));
      await new Promise((resolve) => setTimeout(resolve, 16));
      if (!wanted()) return null;
      live = designFrameRuntime(workspaceId, frame.file);
    }
    if (!live?.sourceVersion || (live === runtime && live.sourceVersion === frame.sourceVersion)) return null;
    return selectFrameBodyAt(
      { ...input, owner, frame: { ...frame, sourceVersion: live.sourceVersion } },
      retries - 1,
    );
  };
  if (runtime.sourceVersion && runtime.sourceVersion !== frame.sourceVersion)
    return retryAdoptedClick();
  try {
    let details = await runtime.getElementAtLoc(input.x, input.y, {
      mode: "deepest",
    });
    if (
      !isCurrent() ||
      (details && details.sourceVersion !== frame.sourceVersion)
    ) {
      return retryAdoptedClick();
    }
    if (!details) return selectFrame();
    // Only a part a control drives, or a slot, can be entered; without
    // bindings no part can (fail closed), and the instance stays selected.
    // A deep select (⌘/Ctrl) on an instance reaches its deepest bound part too.
    const deepHost = !enteredHost && !input.additive && input.intent === "deepest" && frame.instances && Object.hasOwn(frame.instances.hosts, details.oid) &&
      !frame.instances.hosts[details.oid]!.missing ? details.oid : null;
    const partHost = enteredHost ?? deepHost;
    const selectable = partHost ? designSelectablePartLayers(frame, partHost) : null;
    if (partHost && details.oid === partHost && runtime.supports?.("getComponentPartAtLoc") && runtime.getComponentPartAtLoc) {
      const part = await runtime.getComponentPartAtLoc(input.x, input.y, partHost, undefined, selectable ?? []);
      if (!isCurrent() || (part && part.sourceVersion !== frame.sourceVersion)) return retryAdoptedClick();
      if (part && designPartSelectable(frame, part.oid)) return selectDesignNode({ ...input, owner, nodeId: part.oid, details: part });
    }
    const snapshot = designRuntimeFrameState(workspaceId, frame.file)?.snapshot;
    const exactSnapshot =
      snapshot?.sourceVersion === frame.sourceVersion ? snapshot : null;
    const isFrameOwner = (candidate: DesignRuntimeNodeDetails) =>
      labeledFrame &&
      (candidate.oid === exactSnapshot?.frame.oid ||
        candidate.oid === DESIGN_RUNTIME_DOCUMENT_BODY_ID ||
        candidate.tag === "body" ||
        candidate.tag === "html");
    if (isFrameOwner(details)) return selectFrame();
    const intent = input.intent;
    const target = exactSnapshot
      ? resolveDesignFrameBodyTarget({
          nodes: exactSnapshot.tree,
          deepestNodeId: details.oid,
          deepestRect: details.rect,
          selectedNodeId,
          intent,
          frameSize: frame,
          rootRect: exactSnapshot.frame.rect,
          labeledFrame,
          frameRootId: exactSnapshot.frame.oid,
        })
      : { kind: "unresolved" as const };
    if (target.kind === "frame") return selectFrame();
    if (target.kind === "node" && target.nodeId !== details.oid) {
      details = await runtime.getNodeDetails(target.nodeId);
    } else if (target.kind === "unresolved" && intent !== "deepest") {
      // A semantic frame selection has no selected node. Give fallback descent
      // its runtime owner so a bounded tree cannot trap entry on that same root.
      details = await runtime.getElementAtLoc(input.x, input.y, {
        mode: intent === "plain" ? "preserve" : "descend",
        selectedNodeId:
          selectedNodeId ??
          (labeledFrame && intent === "descend"
            ? exactSnapshot?.frame.oid
            : null),
      });
    }
    if (
      !isCurrent() ||
      (details && details.sourceVersion !== frame.sourceVersion)
    ) {
      return retryAdoptedClick();
    }
    if (!details || isFrameOwner(details)) return selectFrame();
    // Any route (a deep select included) that lands on a part no control
    // drives selects its instance instead.
    if (isDesignComponentPartNodeId(details.oid) && !designPartSelectable(frame, details.oid)) {
      details = await runtime.getNodeDetails(designComponentPartHost(details.oid));
      if (!isCurrent() || details.sourceVersion !== frame.sourceVersion) return retryAdoptedClick();
    }
    if (input.additive) {
      const selection = await toggleDesignNodeSelection({
        ...input,
        nodeId: details.oid,
        details,
      });
      return (
        selection?.find((candidate) => candidate.oid === details.oid) ?? null
      );
    }
    return selectDesignNode({ ...input, owner, nodeId: details.oid, details });
  } catch (error) {
    // An in-place commit may advance the port while this hit response travels
    // back. Retry only that exact live frame; a newer selection always wins.
    if ((runtime.sourceVersion && runtime.sourceVersion !== frame.sourceVersion) || designFrameRuntime(workspaceId, frame.file) !== runtime)
      return retryAdoptedClick();
    throw error;
  }
}

/** Read the deepest hit for context-stack tooling without mutating selection. */
export async function inspectDesignNodeAtLocation(input: {
  workspaceId: string;
  frame: DesignCanvasFrameWire;
  x: number;
  y: number;
  mode?: DesignRuntimeHitMode;
  selectedNodeId?: string | null;
}): Promise<DesignRuntimeNodeDetails | null> {
  const runtime = designFrameRuntime(input.workspaceId, input.frame.file);
  if (!runtime) return null;
  const details = await runtime.getElementAtLoc(input.x, input.y, {
    mode: input.mode ?? "deepest",
    selectedNodeId: input.selectedNodeId,
  });
  return details?.sourceVersion === input.frame.sourceVersion ? details : null;
}

/** The deepest part of an instance at a place that a person can select. */
export async function inspectDesignPartAtLocation({ workspaceId, frame, host, x, y }: {
  workspaceId: string;
  frame: DesignCanvasFrameWire;
  host: string;
  x: number;
  y: number;
}): Promise<DesignRuntimeNodeDetails | null> {
  const runtime = designFrameRuntime(workspaceId, frame.file);
  const instance = frame.instances && Object.hasOwn(frame.instances.hosts, host) ? frame.instances.hosts[host] : null;
  if (!instance || instance.missing || !runtime?.supports?.("getComponentPartAtLoc") || !runtime.getComponentPartAtLoc) return null;
  const part = await runtime.getComponentPartAtLoc(x, y, host, undefined, designSelectablePartLayers(frame, host) ?? []);
  return part && part.sourceVersion === frame.sourceVersion && designPartSelectable(frame, part.oid) ? part : null;
}

export async function inspectDesignNode(input: {
  workspaceId: string;
  frame: DesignCanvasFrameWire;
  nodeId: string;
}): Promise<DesignRuntimeNodeDetails | null> {
  const runtime = designFrameRuntime(input.workspaceId, input.frame.file);
  if (!runtime) return null;
  const details = await runtime.getNodeDetails(input.nodeId);
  return details.sourceVersion === input.frame.sourceVersion ? details : null;
}

export async function inspectDesignNodesInRect(input: {
  workspaceId: string;
  frame: DesignCanvasFrameWire;
  rect: { x: number; y: number; width: number; height: number };
  scopeNodeId?: string | null;
}): Promise<DesignRuntimeNodeDetails[]> {
  const runtime = designFrameRuntime(input.workspaceId, input.frame.file);
  if (!runtime) return [];
  const runtimeSourceVersion =
    runtime.sourceVersion ?? input.frame.sourceVersion;
  const details = await runtime.getElementsInRect(
    input.rect,
    input.scopeNodeId,
  );
  return details.filter(
    (candidate) => candidate.sourceVersion === runtimeSourceVersion,
  );
}

/** A marquee claims selection before its asynchronous hit query. A newer
 * click, source generation, directory or runtime retires the entire result,
 * including an empty result that would otherwise clear the newer selection. */
export async function selectDesignNodesInRect(input: {
  workspaceId: string;
  folder: string;
  frame: DesignCanvasFrameWire;
  rect: { x: number; y: number; width: number; height: number };
  scopeNodeId?: string | null;
  additive?: boolean;
}): Promise<DesignRuntimeNodeDetails[] | null> {
  const { workspaceId } = input;
  const frame = currentDesignSelectionFrame(workspaceId, input.frame);
  const initial = designWorkspaceView(workspaceId);
  const owner = captureDesignPageOwner(workspaceId);
  const generation = nextGeneration(selectionGenerationByWorkspace, workspaceId);
  const runtime = designFrameRuntime(workspaceId, frame.file);
  if (!runtime) return null;
  const sourceVersion = runtime.sourceVersion ?? frame.sourceVersion;
  const isCurrent = () =>
    selectionGenerationByWorkspace.get(workspaceId) === generation &&
    selectionPageOwnerIsCurrent(owner) &&
    designWorkspaceView(workspaceId).directoryId === initial.directoryId &&
    designFrameRuntime(workspaceId, frame.file) === runtime &&
    runtime.isActive?.() !== false &&
    (runtime.sourceVersion ?? frame.sourceVersion) === sourceVersion;

  try {
    const details = await inspectDesignNodesInRect({ ...input, frame });
    if (!isCurrent()) return null;
    const existing =
      input.additive && initial.selectedFrame === frame.file
        ? initial.selectedNodeIds
        : [];
    const nodeIds = [...existing, ...details.map((candidate) => candidate.oid)];
    if (nodeIds.length === 0) {
      if (!input.additive) await selectDesignFrame(workspaceId, frame);
      return [];
    }
    return selectDesignNodes({
      workspaceId,
      folder: input.folder,
      frame,
      nodeIds,
      primaryNodeId: details[0]?.oid ?? existing[0],
      details,
    });
  } catch (error) {
    if (!isCurrent()) return null;
    throw error;
  }
}

export async function selectDesignTargetsInRect(input: {
  workspaceId: string;
  folder: string;
  frames: readonly DesignFrameView[];
  rect: DesignRuntimeRect;
  startFrame?: DesignCanvasFrameWire;
  scopeNodeId?: string | null;
  additive?: boolean;
  owner?: DesignPageOwner;
}): Promise<DesignRuntimeNodeDetails[] | null> {
  const owner = input.owner ?? captureDesignPageOwner(input.workspaceId);
  if (owner.workspaceId !== input.workspaceId || !selectionPageOwnerIsCurrent(owner)) return null;
  const generation = nextGeneration(selectionGenerationByWorkspace, input.workspaceId);
  const initial = designWorkspaceView(input.workspaceId);
  const overlaps = (frame: DesignFrameView) => frame.x < input.rect.x + input.rect.width && frame.y < input.rect.y + input.rect.height &&
    frame.x + frame.width > input.rect.x && frame.y + frame.height > input.rect.y;
  const frames = input.frames.filter(frame => (!frame.pageId || !owner.pageId || frame.pageId === owner.pageId) && overlaps(frame));
  const targets: DesignSelectionTarget[] = [];
  const startFrame = frames.filter(isPreparedDesignFrame).find(frame => frame.file === input.startFrame?.file);
  if (input.startFrame && !startFrame) return null;
  const runtime = startFrame ? designFrameRuntime(input.workspaceId, startFrame.file) : null;
  if (startFrame && !runtime) return null;
  const runtimeSource = runtime?.sourceVersion;
  let details: DesignRuntimeNodeDetails[] = [];
  if (startFrame) {
    details = await inspectDesignNodesInRect({ workspaceId: input.workspaceId, frame: startFrame, scopeNodeId: input.scopeNodeId,
      rect: { ...input.rect, x: input.rect.x - startFrame.x, y: input.rect.y - startFrame.y } });
    targets.push(...details.map(node => ({ frame: startFrame.file, nodeId: node.oid })));
  }
  targets.push(...frames.filter(frame => frame !== startFrame).map(frame => ({ frame: frame.file })));
  if (!selectionPageOwnerIsCurrent(owner) || selectionGenerationByWorkspace.get(input.workspaceId) !== generation ||
    (startFrame && (designFrameRuntime(input.workspaceId, startFrame.file) !== runtime || runtime?.sourceVersion !== runtimeSource || runtime?.isActive?.() === false))) return null;
  if (details.length >= DESIGN_SELECTION_NODE_LIMIT) reportDesignSelectionLimit();
  return selectDesignTargets({ ...input, owner, details, targets: input.additive ? [...targets, ...initial.selectedTargets] : targets });
}

function reportDesignSelectionLimit(): void {
  toast.info(`Selection limited to ${DESIGN_SELECTION_NODE_LIMIT} targets`, {
    id: "design-selection-limit",
    description: "Only highlighted targets are included. Narrow the marquee or deselect targets to choose others.",
  });
}

/** Everything one gesture frame paints from, in one round trip.
 *
 * The overlay, its padding hatches and its gap affordances are the only things a
 * drag repaints, and they read a dozen values. Asking for a node's whole
 * computed catalog sixty times a second is what left the element trailing the
 * outline that describes it, so gestures ask for this instead — and get an
 * answer measured in the same task the styles were applied in, with no
 * animation frame in between.
 *
 * A document painted by an older engine build has no `previewGeometry`; the
 * fallback below produces the identical shape from the calls it does have, so
 * every caller has exactly one code path. */
export async function previewDesignNodeGeometry(input: {
  workspaceId: string;
  frame: DesignCanvasFrameWire;
  nodeId: string;
  /** Omitted or null measures without authoring anything. */
  styles?: Record<string, string | null> | null;
  children?: boolean;
}): Promise<DesignRuntimeNodeGeometry> {
  if (input.styles) designBackgroundWork.touch();
  const runtime = designFrameRuntime(input.workspaceId, input.frame.file);
  if (!runtime) throw new Error("The design frame is not ready.");
  const geometry = runtime.supports("previewGeometry")
    ? await runtime.previewGeometry(input.nodeId, input.styles ?? null, {
        children: input.children === true,
      })
    : await legacyDesignNodeGeometry(runtime, input);
  if (
    designFrameRuntime(input.workspaceId, input.frame.file) !== runtime ||
    geometry.sourceVersion !==
      (runtime.sourceVersion ?? input.frame.sourceVersion)
  ) {
    throw new Error("The design frame changed before the preview was applied.");
  }
  return geometry;
}

/** The pre-`previewGeometry` shape of the same answer. */
async function legacyDesignNodeGeometry(
  runtime: NonNullable<ReturnType<typeof designFrameRuntime>>,
  input: {
    workspaceId: string;
    frame: DesignCanvasFrameWire;
    nodeId: string;
    styles?: Record<string, string | null> | null;
    children?: boolean;
  },
): Promise<DesignRuntimeNodeGeometry> {
  const details = input.styles
    ? await runtime.previewStyles(input.nodeId, input.styles)
    : await runtime.getNodeDetails(input.nodeId);
  const children = input.children
    ? await runtime.getElementsInRect(
        designNodeChildInspectionRect(details.rect),
        input.nodeId,
      )
    : [];
  return designNodeGeometryFromDetails(details, children);
}

/** Over-scan a container's own box so a child placed outside it (a negative
 * margin, an overflowing grid item) is still measured. */
export function designNodeChildInspectionRect(rect: DesignRuntimeRect) {
  const overscan = Math.max(
    256,
    Math.min(25_000, Math.max(rect.width, rect.height)),
  );
  const width = Math.min(100_000, rect.width + overscan * 2);
  const height = Math.min(100_000, rect.height + overscan * 2);
  return {
    x: rect.x - (width - rect.width) / 2,
    y: rect.y - (height - rect.height) / 2,
    width,
    height,
  };
}

/** Narrow full details down to the gesture shape, so the fallback path and the
 * lean path are indistinguishable to every caller. */
export function designNodeGeometryFromDetails(
  details: DesignRuntimeNodeDetails,
  children: readonly DesignRuntimeNodeDetails[] = [],
): DesignRuntimeNodeGeometry {
  return {
    sourceVersion: details.sourceVersion,
    oid: details.oid,
    rect: details.rect,
    box: details.box ?? {
      x: details.rect.x,
      y: details.rect.y,
      width: details.rect.width,
      height: details.rect.height,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      originX: 0.5,
      originY: 0.5,
    },
    styles: details.styles,
    children: children
      .filter(
        (child) =>
          child.visible && child.rect.width > 0 && child.rect.height > 0,
      )
      .slice(0, DESIGN_RUNTIME_GEOMETRY_CHILD_LIMIT)
      .map((child) => ({
        oid: child.oid,
        rect: child.rect,
        name: child.name,
        styles: child.styles,
      })),
  };
}

/** Resolve canvas hover through the same opaque runtime without changing the
 * durable selection. Newer pointer samples invalidate older async readback. */
export async function hoverDesignNodeAtLocation(input: {
  workspaceId: string;
  folder: string;
  frame: DesignCanvasFrameWire;
  x: number;
  y: number;
  /** The platform modifier is held: hover the deepest layer, which ⌘-click selects. */
  deepest?: boolean;
}): Promise<void> {
  const generation = nextGeneration(
    hoverGenerationByWorkspace,
    input.workspaceId,
  );
  const runtime = designFrameRuntime(input.workspaceId, input.frame.file);
  if (!runtime) return;
  let details: DesignRuntimeNodeDetails | null = null;
  const view = designWorkspaceView(input.workspaceId);
  const primaryId = view.selectedFrame === input.frame.file ? view.selectedNodeId : null;
  const selectedId = view.selectedNodeIds.length <= 1 ? primaryId : null;
  // Inside an entered instance the hover is the part under the pointer, and
  // over a selected instance it is the part a double-click would enter.
  const hosts = input.frame.instances?.hosts;
  const enteredHost = hosts && primaryId
    ? isDesignComponentPartNodeId(primaryId)
      ? designComponentPartHost(primaryId)
      : selectedId && !input.deepest && Object.hasOwn(hosts, selectedId) && !hosts[selectedId]!.missing ? selectedId : null
    : null;
  try {
    details = await runtime.getElementAtLoc(input.x, input.y, {
      mode: "deepest",
    });
    // ⌘/Ctrl outlines what a deep select would pick: an instance's deepest bound part.
    const deepHost = !enteredHost && input.deepest && details && hosts && Object.hasOwn(hosts, details.oid) && !hosts[details.oid]!.missing
      ? details.oid : null;
    const partHost = enteredHost ?? deepHost;
    if (partHost && details?.oid === partHost && runtime.supports?.("getComponentPartAtLoc") && runtime.getComponentPartAtLoc) {
      const part = await runtime.getComponentPartAtLoc(input.x, input.y, partHost, undefined,
        designSelectablePartLayers(input.frame, partHost) ?? []);
      if (part && designPartSelectable(input.frame, part.oid)) details = part;
    } else if (details) {
      const snapshot = designRuntimeFrameState(input.workspaceId, input.frame.file)?.snapshot;
      if (snapshot?.sourceVersion === input.frame.sourceVersion) {
        const targetId = resolveDesignHoverTarget({
          nodes: snapshot.tree,
          deepestNodeId: details.oid,
          selectedNodeId: selectedId ? designComponentPartHost(selectedId) : null,
          frameSelected:
            view.selectedFrame === input.frame.file &&
            view.frameSelected &&
            view.selectedNodeIds.length === 0,
          deepest: input.deepest ?? false,
          labeledFrame: input.frame.kind !== "text",
          frameRootId: snapshot.frame.oid,
        });
        if (targetId !== details.oid) {
          const cached = designRuntimeFrameState(input.workspaceId, input.frame.file)?.detailsByNode[targetId];
          details = cached?.sourceVersion === input.frame.sourceVersion
            ? cached
            : await runtime.getNodeDetails(targetId);
        }
      }
    }
  } catch {
    return;
  }
  if (hoverGenerationByWorkspace.get(input.workspaceId) !== generation) return;
  useDesignRuntimeStore
    .getState()
    .setHoveredNode(
      input.workspaceId,
      details ? input.frame.file : null,
      details?.oid ?? null,
    );
  if (!details || details.sourceVersion !== input.frame.sourceVersion) return;
  useDesignRuntimeStore
    .getState()
    .publishNodeDetails(
      input.workspaceId,
      input.folder,
      input.frame.file,
      details,
      input.frame.sourceVersion,
    );
}

export async function hoverDesignNode(input: {
  workspaceId: string;
  folder: string;
  frame: string;
  sourceVersion: string;
  nodeId: string | null;
  details?: DesignRuntimeNodeDetails;
}): Promise<void> {
  const { workspaceId, folder, frame, nodeId } = input;
  const generation = nextGeneration(hoverGenerationByWorkspace, workspaceId);
  useDesignRuntimeStore
    .getState()
    .setHoveredNode(workspaceId, nodeId ? frame : null, nodeId);
  if (!nodeId) {
    const queue = hoverReadQueueByWorkspace.get(workspaceId);
    if (queue?.pending) {
      queue.pending.resolve();
      queue.pending = null;
    }
    return;
  }
  const cachedCandidate = designRuntimeFrameState(workspaceId, frame)
    ?.detailsByNode[nodeId];
  const cached =
    cachedCandidate?.sourceVersion === input.sourceVersion
      ? cachedCandidate
      : undefined;
  const suppliedDetails = input.details ?? cached;
  if (!suppliedDetails) {
    return new Promise<void>((resolve) => {
      const entry: PendingDesignHoverRead = {
        input: {
          workspaceId,
          folder,
          frame,
          sourceVersion: input.sourceVersion,
          nodeId,
        },
        generation,
        resolve,
      };
      const queue = hoverReadQueueByWorkspace.get(workspaceId) ?? {
        active: false,
        pending: null,
      };
      hoverReadQueueByWorkspace.set(workspaceId, queue);
      if (queue.active) {
        // Pointer traversal only cares about the newest unopened row. Resolve a
        // superseded waiter immediately and retain one latest pending read.
        queue.pending?.resolve();
        queue.pending = entry;
        return;
      }
      queue.active = true;
      const drain = async (first: PendingDesignHoverRead) => {
        let current: PendingDesignHoverRead | null = first;
        while (current) {
          const request = current;
          let details: DesignRuntimeNodeDetails | null = null;
          const runtime = designFrameRuntime(
            request.input.workspaceId,
            request.input.frame,
          );
          if (runtime) {
            try {
              details = await runtime.getNodeDetails(request.input.nodeId);
            } catch {
              // Hover is speculative. A mutation may remove a row between
              // pointer entry and readback; the newest queued hover still runs.
            }
          }
          const runtimeWorkspace =
            useDesignRuntimeStore.getState().byWorkspace[
              request.input.workspaceId
            ];
          if (
            details?.sourceVersion === request.input.sourceVersion &&
            hoverGenerationByWorkspace.get(request.input.workspaceId) ===
              request.generation &&
            runtimeWorkspace?.hoveredFrame === request.input.frame &&
            runtimeWorkspace.hoveredNodeId === request.input.nodeId
          ) {
            useDesignRuntimeStore
              .getState()
              .publishNodeDetails(
                request.input.workspaceId,
                request.input.folder,
                request.input.frame,
                details,
                request.input.sourceVersion,
              );
          }
          request.resolve();
          current = queue.pending;
          queue.pending = null;
        }
      };
      void drain(entry).finally(() => {
        queue.active = false;
        if (!queue.pending) hoverReadQueueByWorkspace.delete(workspaceId);
      });
    });
  }
  const details = suppliedDetails;
  const runtimeWorkspace =
    useDesignRuntimeStore.getState().byWorkspace[workspaceId];
  if (
    !details ||
    details.sourceVersion !== input.sourceVersion ||
    hoverGenerationByWorkspace.get(workspaceId) !== generation ||
    runtimeWorkspace?.hoveredFrame !== frame ||
    runtimeWorkspace.hoveredNodeId !== nodeId
  ) {
    return;
  }
  useDesignRuntimeStore
    .getState()
    .publishNodeDetails(
      workspaceId,
      folder,
      frame,
      details,
      input.sourceVersion,
    );
}

interface DesignNodeWarmRead {
  workspaceId: string;
  folder: string;
  frame: string;
  sourceVersion: string;
  nodeId: string;
}
interface DesignNodeWarmWindow {
  cancelled: boolean;
  pending: DesignNodeWarmRequest[];
}
interface DesignNodeWarmRequest extends DesignNodeWarmRead {
  owner: DesignPageOwner;
  runtime: DesignFrameRuntimeConnection;
  window?: DesignNodeWarmWindow;
}
interface DesignNodeWarmQueue {
  running: DesignNodeWarmRequest | null;
  controller: AbortController | null;
  priority: DesignNodeWarmRequest | null;
  window: DesignNodeWarmWindow | null;
  scheduled: boolean;
}
const MAX_WARM_NODE_OWNERS = 32;
const MAX_WARM_WINDOW_NODES = 12;
const warmReadByWorkspace = new Map<string, DesignNodeWarmQueue>();

function currentDesignWarmRequest(request: DesignNodeWarmRequest): boolean {
  const workspace = useDesignRuntimeStore.getState().byWorkspace[request.workspaceId];
  const snapshot = readSelectionSnapshot(request.workspaceId);
  return !request.window?.cancelled && isCurrentDesignPageOwner(request.owner) &&
    request.runtime.isActive?.() !== false &&
    designFrameRuntime(request.workspaceId, request.frame) === request.runtime &&
    (request.runtime.sourceVersion === undefined || request.runtime.sourceVersion === request.sourceVersion) &&
    (!workspace || workspace.folder === request.folder) &&
    (!snapshot || snapshot.lint.workspacePath === request.folder);
}

function designWarmRequest(input: DesignNodeWarmRead): DesignNodeWarmRequest | null {
  const runtime = designFrameRuntime(input.workspaceId, input.frame);
  if (!runtime) return null;
  const request = { ...input, runtime, owner: captureDesignPageOwner(input.workspaceId) };
  if (!currentDesignWarmRequest(request)) return null;
  const cached = designRuntimeFrameState(input.workspaceId, input.frame)?.detailsByNode[input.nodeId];
  return cached?.sourceVersion === input.sourceVersion ? null : request;
}

function retireDesignWarmQueue(queue: DesignNodeWarmQueue): void {
  queue.priority = null;
  if (queue.window) queue.window.cancelled = true;
  queue.window = null;
  queue.controller?.abort();
}

function designWarmQueue(workspaceId: string): DesignNodeWarmQueue {
  let queue = warmReadByWorkspace.get(workspaceId);
  if (queue) return queue;
  queue = { running: null, controller: null, priority: null, window: null, scheduled: false };
  warmReadByWorkspace.set(workspaceId, queue);
  while (warmReadByWorkspace.size > MAX_WARM_NODE_OWNERS) {
    const oldest = warmReadByWorkspace.keys().next().value!;
    retireDesignWarmQueue(warmReadByWorkspace.get(oldest)!);
    warmReadByWorkspace.delete(oldest);
  }
  return queue;
}

async function readDesignWarmRequest(queue: DesignNodeWarmQueue, request: DesignNodeWarmRequest): Promise<void> {
  if (!currentDesignWarmRequest(request)) return;
  const cached = designRuntimeFrameState(request.workspaceId, request.frame)?.detailsByNode[request.nodeId];
  if (cached?.sourceVersion === request.sourceVersion) return;
  const controller = new AbortController();
  queue.controller = controller;
  queue.running = request;
  try {
    const details = await request.runtime.getNodeDetails(request.nodeId, controller.signal);
    if (!controller.signal.aborted && warmReadByWorkspace.get(request.workspaceId) === queue &&
      currentDesignWarmRequest(request) && details.sourceVersion === request.sourceVersion && details.oid === request.nodeId) {
      const view = designWorkspaceView(request.workspaceId);
      const retainNodeIds = view.selectedTargets.flatMap(target =>
        target.frame === request.frame && target.nodeId ? [target.nodeId] : []);
      const frameRoot = designRuntimeFrameState(request.workspaceId, request.frame)?.snapshot?.frame.oid;
      if (view.selectedFrame === request.frame && view.frameSelected && frameRoot) retainNodeIds.push(frameRoot);
      useDesignRuntimeStore.getState().publishNodeDetails(
        request.workspaceId, request.folder, request.frame, details, request.sourceVersion, { retainNodeIds });
    }
  } catch {
    // Speculative: a node or its exact runtime may disappear before readback.
  } finally {
    if (queue.running === request) {
      queue.running = null;
      queue.controller = null;
    }
  }
}

function pumpDesignWarmQueue(workspaceId: string, queue: DesignNodeWarmQueue): void {
  if (warmReadByWorkspace.get(workspaceId) !== queue || queue.running) return;
  if (queue.priority) {
    const request = queue.priority;
    queue.priority = null;
    void readDesignWarmRequest(queue, request).finally(() => pumpDesignWarmQueue(workspaceId, queue));
  } else if (queue.window?.pending.length) {
    if (queue.scheduled) return;
    queue.scheduled = true;
    // One node per idle admission; pointer gestures pause this existing queue.
    // Focus intent can start immediately while a window waits for admission.
    void designBackgroundWork.schedule(`node-warm:${workspaceId}`, async () => {
      if (warmReadByWorkspace.get(workspaceId) !== queue || queue.running) return;
      const request = queue.window?.pending.shift();
      if (request) await readDesignWarmRequest(queue, request);
    }, { latest: true }).finally(() => {
      queue.scheduled = false;
      pumpDesignWarmQueue(workspaceId, queue);
    });
  } else if (!queue.scheduled) {
    warmReadByWorkspace.delete(workspaceId);
  }
}

/** Keyboard focus is intent too: read a focused row's exact details into the
 * runtime cache so selecting it paints the inspector at once. Latest-only per
 * workspace; no hover state, no selection, nothing for a missing runtime. */
export function warmDesignNodeDetails(input: DesignNodeWarmRead): void {
  const request = designWarmRequest(input);
  if (!request) return;
  const queue = designWarmQueue(input.workspaceId);
  queue.priority = request;
  pumpDesignWarmQueue(input.workspaceId, queue);
}

/** Warm only the caller's visible/neighbor window. The runtime must already
 * be active; this never prepares frames or changes hover/selection. Returning
 * the cleanup from the caller's active-only effect retires held replies too. */
export function warmDesignNodeDetailsWindow(input: {
  workspaceId: string;
  folder: string;
  targets: readonly { frame: string; sourceVersion: string; nodeId: string }[];
}): () => void {
  const window: DesignNodeWarmWindow = { cancelled: false, pending: [] };
  const seen = new Set<string>();
  // Bound traversal as well as retained reads if a caller supplies a full tree.
  for (const target of input.targets.slice(0, MAX_WARM_WINDOW_NODES * 4)) {
    const key = `${target.frame}\u0000${target.sourceVersion}\u0000${target.nodeId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const request = designWarmRequest({ workspaceId: input.workspaceId, folder: input.folder, ...target });
    if (request) window.pending.push({ ...request, window });
    if (window.pending.length === MAX_WARM_WINDOW_NODES) break;
  }
  if (!window.pending.length) {
    const previous = warmReadByWorkspace.get(input.workspaceId);
    if (previous?.window) {
      previous.window.cancelled = true;
      previous.window = null;
      if (previous.running?.window) previous.controller?.abort();
      pumpDesignWarmQueue(input.workspaceId, previous);
    }
    return () => {};
  }
  const queue = designWarmQueue(input.workspaceId);
  if (queue.window) queue.window.cancelled = true;
  if (queue.running?.window) queue.controller?.abort();
  queue.window = window;
  pumpDesignWarmQueue(input.workspaceId, queue);
  return () => {
    window.cancelled = true;
    window.pending = [];
    if (queue.window === window) queue.window = null;
    if (queue.running?.window === window) queue.controller?.abort();
    pumpDesignWarmQueue(input.workspaceId, queue);
  };
}

export async function setDesignNodeVisibility(input: {
  workspaceId: string;
  folder: string;
  frame: string;
  sourceVersion: string;
  nodeId: string;
  visible: boolean;
}): Promise<DesignRuntimeNodeDetails | undefined> {
  const runtime = designFrameRuntime(input.workspaceId, input.frame);
  if (!runtime) throw new Error("The design frame is not ready.");
  // The painted document is the connected generation. While a replacement
  // iframe loads, the workspace snapshot already names the newer one, and
  // rejecting on that difference would report a landed write as a failure.
  const runtimeSourceVersion = runtime.sourceVersion ?? input.sourceVersion;
  keepDesignLayerVisibility(input.workspaceId, input.frame, input.nodeId, input.visible);
  const details = await runtime.setNodeVisibility(input.nodeId, input.visible).catch((error: unknown) => {
    // The document that takes this one's place does it as it opens.
    if (designFrameRuntime(input.workspaceId, input.frame) !== runtime) return null;
    keepDesignLayerVisibility(input.workspaceId, input.frame, input.nodeId, !input.visible);
    throw error;
  });
  if (!details) return;
  if (details.sourceVersion !== runtimeSourceVersion) {
    throw new Error("The design frame changed before visibility was updated.");
  }
  useDesignRuntimeStore
    .getState()
    .publishNodeDetails(
      input.workspaceId,
      input.folder,
      input.frame,
      details,
      runtimeSourceVersion,
    );
  return details;
}

export async function previewDesignNodeStyles(input: {
  workspaceId: string;
  folder: string;
  frame: string;
  sourceVersion: string;
  nodeId: string;
  styles: Record<string, string | null>;
}): Promise<DesignRuntimeNodeDetails> {
  const runtime = designFrameRuntime(input.workspaceId, input.frame);
  if (!runtime) throw new Error("The design frame is not ready.");
  const details = await runtime.previewStyles(input.nodeId, input.styles);
  if (details.sourceVersion !== input.sourceVersion) {
    throw new Error("The design frame changed before the preview was applied.");
  }
  useDesignRuntimeStore
    .getState()
    .publishNodeDetails(
      input.workspaceId,
      input.folder,
      input.frame,
      details,
      input.sourceVersion,
    );
  return details;
}

/** Gesture-only preview. It intentionally avoids Zustand publication so raw
 * pointer movement cannot rerender Layers/inspector; the canvas paints its one
 * overlay directly and publishes only the committed transaction. */
export async function previewDesignNodeStylesTransient(input: {
  workspaceId: string;
  frame: string;
  sourceVersion: string;
  nodeId: string;
  styles: Record<string, string | null>;
}): Promise<DesignRuntimeNodeDetails> {
  const runtime = designFrameRuntime(input.workspaceId, input.frame);
  if (!runtime) throw new Error("The design frame is not ready.");
  const runtimeSourceVersion = runtime.sourceVersion ?? input.sourceVersion;
  const publication = publishDesignLivePreviewStyles(
    input.workspaceId,
    input.frame,
    input.nodeId,
    input.styles,
  );
  try {
    const details = await runtime.previewStyles(input.nodeId, input.styles);
    if (details.sourceVersion !== runtimeSourceVersion) {
      throw new Error(
        "The design frame changed before the preview was applied.",
      );
    }
    return details;
  } catch (error) {
    clearDesignLivePreview(
      input.workspaceId,
      input.frame,
      input.nodeId,
      publication,
    );
    throw error;
  }
}

/** Live text stays inside the opaque runtime and intentionally bypasses the
 * React store. The uncontrolled editor already owns the draft; publishing each
 * keystroke would rerender the canvas and inspector for no semantic change. */
export async function previewDesignNodeTextTransient(input: {
  workspaceId: string;
  frame: string;
  sourceVersion: string;
  nodeId: string;
  text: string;
  runtime: DesignFrameRuntimeConnection | null;
}): Promise<DesignRuntimeNodeDetails> {
  const runtime = input.runtime;
  if (!runtime) throw new Error("The design frame is not ready.");
  if (designFrameRuntime(input.workspaceId, input.frame) !== runtime) {
    throw new Error("The design frame changed before text was previewed.");
  }
  const details = await runtime.previewText(input.nodeId, input.text);
  if (designFrameRuntime(input.workspaceId, input.frame) !== runtime ||
      details.sourceVersion !== (runtime.sourceVersion ?? input.sourceVersion)) {
    throw new Error("The design frame changed before text was previewed.");
  }
  return details;
}

export async function clearDesignNodeTextPreviewTransient(input: {
  workspaceId: string;
  frame: string;
  sourceVersion: string;
  nodeId: string;
  runtime: DesignFrameRuntimeConnection | null;
}): Promise<DesignRuntimeNodeDetails> {
  const runtime = input.runtime;
  if (!runtime) throw new Error("The design frame is not ready.");
  if (designFrameRuntime(input.workspaceId, input.frame) !== runtime) {
    throw new Error("The design frame changed before text preview was cleared.");
  }
  const details = await runtime.clearPreviewText(input.nodeId);
  if (designFrameRuntime(input.workspaceId, input.frame) !== runtime ||
      details.sourceVersion !== (runtime.sourceVersion ?? input.sourceVersion)) {
    throw new Error(
      "The design frame changed before text preview was cleared.",
    );
  }
  return details;
}

export async function clearDesignNodeStylePreviewTransient(input: {
  workspaceId: string;
  frame: string;
  sourceVersion: string;
  nodeId: string;
}): Promise<DesignRuntimeNodeDetails> {
  clearDesignLivePreview(input.workspaceId, input.frame, input.nodeId);
  const runtime = designFrameRuntime(input.workspaceId, input.frame);
  if (!runtime) throw new Error("The design frame is not ready.");
  const details = await runtime.clearPreviewStyles(input.nodeId);
  if (
    designFrameRuntime(input.workspaceId, input.frame) !== runtime ||
    details.sourceVersion !== (runtime.sourceVersion ?? input.sourceVersion)
  ) {
    throw new Error("The design frame changed before the preview was cleared.");
  }
  return details;
}

export async function clearDesignNodeStylePreview(input: {
  workspaceId: string;
  folder: string;
  frame: string;
  sourceVersion: string;
  nodeId: string;
}): Promise<DesignRuntimeNodeDetails> {
  const runtime = designFrameRuntime(input.workspaceId, input.frame);
  if (!runtime) throw new Error("The design frame is not ready.");
  const details = await runtime.clearPreviewStyles(input.nodeId);
  if (details.sourceVersion !== input.sourceVersion) {
    throw new Error("The design frame changed before the preview was cleared.");
  }
  useDesignRuntimeStore
    .getState()
    .publishNodeDetails(
      input.workspaceId,
      input.folder,
      input.frame,
      details,
      input.sourceVersion,
    );
  return details;
}

/** Correlate browser-observed matched rules with exact authored source. CSSOM
 * does not expose a trustworthy cascade winner, so the source adapter keeps
 * ambiguity explicit instead of guessing from enumeration order. */
export async function inspectDesignNodeStyleProvenance(input: {
  workspaceId: string;
  frame: string;
  sourceVersion: string;
  expectedRevision: string;
  nodeId: string;
  property: string;
  computedValue?: string | null;
  signal?: AbortSignal;
}): Promise<DesignStyleProvenance> {
  const runtime = designFrameRuntime(input.workspaceId, input.frame);
  const runtimeStyles = runtime
    ? await runtime.getMatchedStyles(input.nodeId, input.property, input.signal)
    : null;
  if (runtimeStyles && runtimeStyles.sourceVersion !== input.sourceVersion) {
    throw new Error("The design frame changed before provenance was resolved.");
  }
  if (input.signal?.aborted) {
    throw input.signal.reason ?? new Error("Provenance inspection cancelled.");
  }
  return designProvenance(input.workspaceId, {
    frame: input.frame,
    nodeId: input.nodeId,
    property: runtimeStyles?.property ?? input.property,
    expectedRevision: input.expectedRevision,
    computedValue: runtimeStyles?.computedValue ?? input.computedValue ?? null,
    ...(runtimeStyles ? { matched: runtimeStyles.matched } : {}),
  });
}

/** Apply one authoritative runtime tree without clearing same-key readback.
 * A remembered node is invalid only after this exact frame snapshot proves it
 * absent; surviving selections are re-read so geometry/styles follow mutations. */
export function reconcileDesignRuntimeSnapshot(input: {
  workspaceId: string;
  folder: string;
  frame: DesignCanvasFrameWire;
  snapshot: DesignRuntimeSnapshot;
}): void {
  const { workspaceId, folder, frame, snapshot } = input;
  if (snapshot.sourceVersion !== frame.sourceVersion) return;
  const previousRuntimeRevision = designRuntimeFrameState(
    workspaceId,
    frame.file,
  )?.snapshot?.revision;
  useDesignRuntimeStore
    .getState()
    .publishSnapshot(
      workspaceId,
      folder,
      frame.file,
      snapshot,
      frame.sourceVersion,
    );
  void persistDesignRuntimeAuditSnapshot({
    workspaceId,
    frame: frame.file,
    sourceVersion: frame.sourceVersion,
    warnings: snapshot.warnings,
  });
  afterPresses(workspaceId, `frame:${frame.file}`, () => {
    const shown = designRuntimeFrameState(workspaceId, frame.file)?.snapshot;
    if (shown?.revision === snapshot.revision && shown.sourceVersion === snapshot.sourceVersion)
      reconcileSelection(input, previousRuntimeRevision);
  });
}

/** What a frame shows now decides which of its layers can stay selected. */
function reconcileSelection({ workspaceId, folder, frame, snapshot }: Parameters<typeof reconcileDesignRuntimeSnapshot>[0], previousRuntimeRevision: number | undefined): void {
  const view = designWorkspaceView(workspaceId);
  const completeTree = holdsEveryLayer(snapshot);
  const restored = completeTree ? historySelectionFor(workspaceId, frame.file, snapshot, view.selectedTargets) : null;
  if (restored) {
    void selectDesignTargets({ workspaceId, folder, targets: restored, frames: [frame, ...designFrameViews(readSelectionSnapshot(workspaceId))], explicit: false }).catch(() => {});
    return;
  }
  const survivingTargets = view.selectedTargets.filter(target => !completeTree || target.frame !== frame.file || !target.nodeId ||
    target.nodeId === snapshot.frame.oid || treeContainsOid(snapshot.tree, target.nodeId));
  if (completeTree && survivingTargets.length === view.selectedTargets.length)
    rememberCurrentSelection(workspaceId, frame.file, snapshot, view.selectedTargets);
  if (survivingTargets.length !== view.selectedTargets.length) {
    void selectDesignTargets({ workspaceId, folder, targets: survivingTargets, frames: [frame, ...designFrameViews(readSelectionSnapshot(workspaceId))], explicit: false }).catch(() => {});
    return;
  }
  if (view.selectedFrame !== frame.file) readDesignTargetsBeside(workspaceId, frame);
  if (view.selectedFrame !== frame.file) return;
  const nodeId = view.selectedNodeId;
  if (!nodeId) return;
  refreshDesignSelectionDetails({
    workspaceId, folder, frame, nodeIds: view.selectedNodeIds,
    generation: selectionGenerationByWorkspace.get(workspaceId) ?? nextGeneration(selectionGenerationByWorkspace, workspaceId),
    ...(nodeId === snapshot.frame.oid ? { details: [snapshot.frame] } : {}),
    forceRuntimeRead: previousRuntimeRevision !== snapshot.revision,
  });
}

/** Selected layers in a frame beside the one in front, whose own are read with
 * the selection. */
export function readDesignTargetsBeside(workspaceId: string, frame: DesignCanvasFrameWire): void {
  const runtime = designFrameRuntime(workspaceId, frame.file), owner = captureDesignPageOwner(workspaceId);
  const folder = useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.folder;
  if (!runtime || folder === undefined) return;
  for (const target of designWorkspaceView(workspaceId).selectedTargets) {
    if (target.frame !== frame.file || !target.nodeId ||
      designRuntimeFrameState(workspaceId, frame.file)?.detailsByNode[target.nodeId]?.sourceVersion === frame.sourceVersion) continue;
    void runtime.getNodeDetails(target.nodeId).then(details => {
      if (!selectionPageOwnerIsCurrent(owner) || designFrameRuntime(workspaceId, frame.file) !== runtime ||
        (runtime.sourceVersion !== undefined && runtime.sourceVersion !== frame.sourceVersion) ||
        details.sourceVersion !== frame.sourceVersion || !designWorkspaceView(workspaceId).selectedTargets.some(candidate => designSelectionTargetKey(candidate) === designSelectionTargetKey(target))) return;
      useDesignRuntimeStore.getState().publishNodeDetails(workspaceId, folder, frame.file, details, frame.sourceVersion);
    }).catch(() => {});
  }
}

/** Share one exact-generation runtime-audit publication between ready events,
 * mutation events, and the post-adoption idle reconciliation. Failed,
 * deterministic payloads remain memoized so an observer cannot turn them into
 * an unbounded bridge loop. */
export function persistDesignRuntimeAuditSnapshot(input: {
  workspaceId: string;
  frame: string;
  sourceVersion: string;
  warnings: DesignRuntimeSnapshot["warnings"];
}): Promise<boolean | NonNullable<Awaited<ReturnType<typeof designSetRuntimeAudit>>>> {
  const key = `${input.workspaceId}\u0000${input.frame}`;
  const fingerprint = `${input.sourceVersion}\u0000${JSON.stringify(input.warnings)}`;
  const existing = runtimeAuditPublicationByFrame.get(key);
  if (existing?.fingerprint === fingerprint) return existing.result;
  const result = designSetRuntimeAudit(input.workspaceId, {
    frame: input.frame,
    sourceVersion: input.sourceVersion,
    warnings: input.warnings,
  }).then(
    (reply) => reply ?? true,
    () => false,
  );
  runtimeAuditPublicationByFrame.delete(key);
  runtimeAuditPublicationByFrame.set(key, { fingerprint, result });
  while (runtimeAuditPublicationByFrame.size > 256) {
    const oldest = runtimeAuditPublicationByFrame.keys().next().value as
      | string
      | undefined;
    if (!oldest) break;
    runtimeAuditPublicationByFrame.delete(oldest);
  }
  return result;
}

export function resetDesignSelectionWorkflowsForTests(): void {
  designBackgroundWork.reset();
  for (const workspaceId of selectionDetailDemandByWorkspace.keys()) {
    clearSelectionDetailDemand(workspaceId);
  }
  selectionGenerationByWorkspace.clear();
  waitingForPresses.clear();
  hoverGenerationByWorkspace.clear();
  for (const queue of hoverReadQueueByWorkspace.values()) {
    queue.pending?.resolve();
  }
  hoverReadQueueByWorkspace.clear();
  for (const queue of warmReadByWorkspace.values()) retireDesignWarmQueue(queue);
  warmReadByWorkspace.clear();
  runtimeAuditPublicationByFrame.clear();
  selectionByGeneration.clear();
  historySelectionByWorkspace.clear();
  selectionVersion = 0;
}
