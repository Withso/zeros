import { useDesignWorkspaceUiStore } from "./design-workspace-ui";
import type { DesignSelectionTarget } from "../design-selected-targets";
import { DESIGN_DRAWN_NAMES, designDrawnMarkup } from "../design-frame-insertion";
import type { DesignMovementGuard } from "@zeros/protocol/design-relocation";
import { normalizeDesignPagesSnapshot } from "@zeros/protocol/design-pages";
import { isDesignComponentVariantName } from "@zeros/protocol/design-path";
import { isDesignComponentPartNodeId, refuseDesignComponentPartWrite, refuseDesignInstanceHostStyleWrite } from "./design-component-parts";
import { completeDesignRuntimeBindings, refuseDesignBoundStyleWrite } from "./design-component-bindings";
import { forgetDesignLayerDisclosure } from "./design-layer-disclosure";
import { forgetDesignCards } from "./design-cards";
import { rememberDesignDirectoryIdentity, setDesignKnownPagesReader, type DesignCanvasItemInput } from "../../../platform/bridge/design-bridge";
// Canvas, inspector and the Layers panel consume one aggregate engine response.
// A bounded keyed cache stops those siblings issuing independent bridge requests
// and keeps the last confirmed canvas while a disk edit revalidates.

import { designBackgroundWork } from "./design-background-work";
import {
  designApplyTransaction,
  designCommit,
  designCreateFrame,
  designDeleteFrame,
  designDuplicateFrame,
  designCreatePage,
  designRenamePage,
  designPutCanvasItem,
  designDeleteCanvasItem,
  designUpdateTheme,
  designMoveComponent,
  designRefreshStyles,
  designDeletePage,
  designFrame,
  designInsertAsset,
  designFoundationOpen,
  designHistory,
  designRenameFrame,
  designSave,
  designStage,
  designSetText,
  designSnapshot,
  designPrepareFrames,
  designConfirmFrames,
  designLintFrames,
  designUpdateToken,
  designUpdateCanvas,
  designMoveFrames,
  designUpdateStyles,
  designTransferNode,
  designWriteHtml,
  type DesignCanvasFrameWire,
  type DesignFrameGeometryWire,
  type DesignFrameInUseWire,
  type DesignFrameSeedWire,
  type DesignFrameDocumentWire,
  type DesignFoundationRevisionWire,
  type DesignFoundationOpenWire,
  type DesignApiMutationReplyWire,
  type DesignFrameSummaryWire,
  type DesignLintViolationWire,
  type DesignMutationResultWire,
  type DesignWorkspaceSnapshotWire,
} from "../../../platform/git";
import type { DesignTransaction } from "@zeros/design-core";
import type { DesignRuntimeGenerationPatch, DesignRuntimeNodeInsert } from "@zeros/protocol/design-runtime";
import { KeyedAsyncCache } from "../../../shared/lib/keyed-async-cache";
import { DesignFramePreparation, readDesignNavigation, projectDesignMutationSnapshot, RUNTIME_AUDIT_RULE_IDS,
  withConfirmedRuntimeAudits, withSourceLintRows } from "./design-workspace-preparation";
import { designFrameViews, preparedDesignSnapshot } from "./design-frame-view";
import { onActiveBridgeConnected } from "../../../platform/bridge/active-bridge";
import { isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";
import { getActiveBridge } from "../../../platform/bridge/active-bridge";
import { DESIGN_FRAMES_CHANGES_CAPABILITY, DESIGN_FRAMES_LINT_CAPABILITY } from "@zeros/protocol/design-catalog";
import { stableDesignCanvasItems } from "./design-canvas-items";
import type { DesignPageSummary } from "@zeros/protocol/design-pages";
import type { DesignFramesChange } from "@zeros/protocol/messages";
import { classifyRpcError } from "../../../platform/bridge/failure";
import { designFrameRuntime, waitForDesignFrameRuntime, type DesignFrameRuntimeConnection } from "../../../platform/bridge/design-frame-runtime";
import { designStylePropertyAffectsLayout, designStylePropertyInherits } from "../design-style-values";
import { DesignHistoryPreview, type DesignHistoryPrediction } from "./design-history-preview";
import {
  clearDesignHistoryPresentation,
  presentDesignHistory,
  presentDesignHistoryRuntime,
  setDesignHistoryPresentationOwnerReader,
} from "./design-history-presentation";
import { clearCommittedDesignLivePreviewStyles, noteDesignHistoryInput } from "./design-live-preview";
import { designEditGroupsKnown, designEditGroupStep, designGroupedPlace } from "./design-edit-groups";
import { designSourceVectorCache } from "../design-source-vector";
import {
  designRuntimeFrameState,
  useDesignRuntimeStore,
  waitForDesignRuntimeFrame,
} from "./design-runtime-store";
import {
  captureDesignRuntimeScreenshot,
  notifyDesignSelectionSnapshot,
  persistDesignRuntimeAuditSnapshot,
  rememberDesignEditSelection,
  setDesignSelectionSnapshotReader,
} from "./design-selection";
import {
  isDesignWorkspaceBootPreview,
  queueDesignWorkspaceBootSnapshot,
  readDesignWorkspaceBootSnapshots,
  resetDesignWorkspaceBootCacheForTests,
} from "./design-workspace-boot-cache";

export const DESIGN_SNAPSHOT_MAX_AGE_MS = 10_000;
const DESIGN_SNAPSHOT_CACHE_BYTES = 64 * 1024 * 1024;
const DESIGN_FRAME_DOCUMENT_CACHE_BYTES = 64 * 1024 * 1024;
const DESIGN_FOUNDATION_CACHE_BYTES = 32 * 1024 * 1024;

const retainedMemoryByObject = new WeakMap<object, number>();
const pendingAdoptedSettlementByFrame = new Map<string, () => void>();
const pendingLocalMutationByWorkspace = new Map<
  string,
  { depth: number; deferredRefresh: boolean; changedFiles?: Set<string> }
>();
const localMutationTailByWorkspace = new Map<string, Promise<void>>();
const changesGettingReady = new Map<string, Promise<void>>();
const historyRunning = new Map<string, Promise<void>>();
const historyPresses = new Map<string, number>();
/** How many presses there were when an undo or redo found its step lost. */
const historyLostAfter = new Map<string, number>();
const editLifetimeListeners = new Map<string, Set<() => void>>();
export function hasPendingDesignEdits(workspaceId: string): boolean {
  return pendingLocalMutationByWorkspace.has(workspaceId) || localMutationTailByWorkspace.has(workspaceId);
}
export function subscribePendingDesignEdits(workspaceId: string, listener: () => void): () => void {
  let listeners = editLifetimeListeners.get(workspaceId);
  if (!listeners) editLifetimeListeners.set(workspaceId, (listeners = new Set()));
  listeners.add(listener);
  return () => {
    listeners!.delete(listener);
    if (!listeners!.size) editLifetimeListeners.delete(workspaceId);
  };
}
function publishEditLifetime(workspaceId: string): void {
  for (const listener of editLifetimeListeners.get(workspaceId) ?? []) listener();
  designFramePreparation.resume();
}
const localFrameGenerationByOwner = new Map<
  string,
  { current: string; ancestors: string[] }
>();
const localTokenGenerationByWorkspace = new Map<
  string,
  { current: string; ancestors: string[] }
>();
const localFoundationRevisionByFrame = new Map<
  string,
  { current: string; ancestors: string[] }
>();
/** Compatibility mutations return exact authored lineage on current engines.
 * Keep a bounded fallback set for older engines and for sibling documents
 * whose shared files changed but whose new document revision is not in the
 * mutation reply. Those frames are refreshed lazily before their next write. */
const staleFoundationRevisionByFrame = new Set<string>();
const retainedRuntimeAuditByFrame = new Map<
  string,
  {
    workspaceId: string;
    frame: string;
    sourceVersion: string;
    violations: readonly DesignLintViolationWire[];
  }
>();
const runtimeAuditSettlementByFrame = new Map<
  string,
  { fingerprint: string; result: Promise<void> }
>();

/** Design reads are idempotent and exact-keyed, so a single transport bounce
 * can be retried safely. Keep this boundary away from mutations: their reply
 * may time out after the authored write landed, and replaying those would
 * double-apply history or structure changes. */
async function executeDesignReadWithTransientRetry<T>(
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const kind = classifyRpcError(error).kind;
    if (
      kind !== "timeout" &&
      kind !== "transport-closed" &&
      kind !== "lifecycle-superseded"
    ) {
      throw error;
    }
    return await read();
  }
}

/** A filesystem watcher can observe an authored write before its bridge reply
 * reaches the renderer. Hold that echo until the reply has promoted the live
 * runtime and published its aggregate snapshot, otherwise the eager refresh
 * exposes a new iframe URL for one paint and defeats in-place adoption. */
function beginLocalDesignMutation(workspaceId: string): () => void {
  const entry = pendingLocalMutationByWorkspace.get(workspaceId) ?? {
    depth: 0,
    deferredRefresh: false,
  };
  entry.depth += 1;
  pendingLocalMutationByWorkspace.set(workspaceId, entry);
  publishEditLifetime(workspaceId);
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    const current = pendingLocalMutationByWorkspace.get(workspaceId);
    if (!current) return;
    current.depth = Math.max(0, current.depth - 1);
    // Process notices after this reply, before the next queued edit. A
    // notice arriving first would otherwise reopen the outgoing document.
    if (current.changedFiles) {
      const files = current.changedFiles;
      delete current.changedFiles;
      revalidateChangedFoundations(workspaceId, files);
    }
    if (current.depth > 0) return;
    pendingLocalMutationByWorkspace.delete(workspaceId);
    if (current.deferredRefresh) {
      // The mutation response is authoritative for its own write. Revalidate
      // once afterward so a coalesced external edit is still observed, while
      // retaining the now-adopted exact generation during that read.
      designWorkspaceSnapshotCache.invalidate(workspaceId);
    }
  };
}

const historyPreview = new DesignHistoryPreview();
const historyOwnerKey = (snapshot: DesignWorkspaceSnapshotWire | null | undefined) => [
  snapshot?.directoryId, snapshot?.directory, snapshot?.lint.workspacePath, snapshot?.protocolCapability,
];
const historyStateKey = (
  snapshot: DesignWorkspaceSnapshotWire | null | undefined,
) => {
  // Navigation normalizes the legacy one-page wire shape. Mutation replies
  // from the same engine may still omit it; key their identical authored
  // state consistently without discarding real page/catalog differences.
  const normalized = snapshot ? normalizeDesignPagesSnapshot(snapshot) : undefined;
  return JSON.stringify(
    [historyOwnerKey(snapshot), normalized?.frames.map((frame) => [
      frame.file,
      frame.sourceVersion,
      frame.x,
      frame.y,
      frame.width,
      frame.height,
      frame.z,
      frame.title,
      frame.frameId,
      frame.pageId,
    ]) ?? [], normalized?.pages ?? [], snapshot?.tokenSourceVersion, snapshot?.themes ?? []],
  );
};

function historyGeometry(snapshot: DesignWorkspaceSnapshotWire, files?: ReadonlySet<string>) {
  return new Map(snapshot.frames.filter(frame => !files || files.has(frame.file)).map(frame => [frame.file, {
    x: frame.x, y: frame.y, w: frame.width, h: frame.height, z: frame.z,
  }]));
}
function changedHistoryGeometry(before: DesignWorkspaceSnapshotWire | null | undefined, after: DesignWorkspaceSnapshotWire) {
  if (!before) return undefined;
  const files = new Set(after.frames.filter(frame => {
    const previous = before.frames.find(candidate => candidate.file === frame.file);
    return previous && [frame.x, frame.y, frame.width, frame.height, frame.z].some((value, index) =>
      value !== [previous.x, previous.y, previous.width, previous.height, previous.z][index]);
  }).map(frame => frame.file));
  return files.size ? { before: historyGeometry(before, files), after: historyGeometry(after, files) } : undefined;
}
function recordGeometryHistory(workspaceId: string, before: DesignWorkspaceSnapshotWire | null | undefined, after: DesignWorkspaceSnapshotWire) {
  const geometry = changedHistoryGeometry(before, after);
  if (!geometry) return;
  historyPreview.recordTransition(workspaceId, { kind: "geometry", geometry: geometry.before },
    { kind: "geometry", geometry: geometry.after }, historyStateKey(before), historyStateKey(after));
}
function catalogHistorySelection(snapshot: DesignWorkspaceSnapshotWire, hint: { pageId?: string; frame?: string; itemId?: string }, frameSelected: boolean) {
  const normalized = normalizeDesignPagesSnapshot(snapshot);
  const page = normalized.pages.find(page => page.id === hint.pageId || (hint.frame &&
    (page.frameFiles.includes(hint.frame) || (page.folder ? hint.frame.startsWith(page.folder + "/") : !hint.frame.includes("/"))))) ?? normalized.pages[0];
  if (hint.itemId !== undefined) return { pageId: page?.id, frame: null, frameSelected: false,
    itemId: page?.items?.some(item => item.id === hint.itemId) ? hint.itemId : null };
  const frame = hint.frame && page?.frameFiles.includes(hint.frame) ? hint.frame : page?.frameFiles[0] ?? null;
  return { pageId: page?.id, frame, frameSelected: frame !== null && frameSelected };
}
function recordCatalogHistory(workspaceId: string, before: DesignWorkspaceSnapshotWire | null | undefined, after: DesignWorkspaceSnapshotWire,
  hint?: { pageId?: string; frame?: string; itemId?: string },
) {
  if (!before) return;
  historyPreview.recordTransition(workspaceId, { kind: "catalog", catalog: new WeakRef(before), ...(hint ? { selection: catalogHistorySelection(before, hint, true) } : {}) },
    { kind: "catalog", catalog: new WeakRef(after), ...(hint ? { selection: catalogHistorySelection(after, hint, false) } : {}) }, historyStateKey(before), historyStateKey(after));
}

/** A directory session, not the page selection revision: history spans pages.
 * The monotonic UI revision also rejects A→B→A with identical catalogs. */
function designMutationOwner(workspaceId: string): string {
  const view = useDesignWorkspaceUiStore.getState().byWorkspace[workspaceId];
  return JSON.stringify([view?.directoryId, view?.directoryRevision ?? 0,
    historyOwnerKey(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data)]);
}
setDesignHistoryPresentationOwnerReader(designMutationOwner);

function assertDesignMutationOwner(workspaceId: string, owner: string): void {
  if (designMutationOwner(workspaceId) !== owner)
    throw new Error("The active Design directory changed. Refresh before editing.");
}

/** Review admission waits for already-submitted editor/gesture transactions.
 * No timer, network write, or autosave status is introduced. */
export async function waitForPendingDesignEdits(workspaceId: string): Promise<void> {
  while (localMutationTailByWorkspace.has(workspaceId)) {
    await localMutationTailByWorkspace.get(workspaceId);
  }
}

/** The frame once it is drawn with every change in line. An undo that waits
 * for something being read has no place in line yet: `undoing` is what ran
 * when the person began, since a later one may wait for this. Null when the
 * frame is gone or can't be drawn. */
export async function settledDesignFrame(
  workspaceId: string,
  frame: Pick<DesignCanvasFrameWire, "file">,
  undoing?: Promise<void>,
): Promise<DesignCanvasFrameWire | null> {
  const owner = designMutationOwner(workspaceId);
  await undoing;
  await waitForPendingDesignEdits(workspaceId);
  assertDesignMutationOwner(workspaceId, owner);
  const read = (): DesignCanvasFrameWire | null | undefined => {
    const snapshot = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
    if (designMutationOwner(workspaceId) !== owner) return null;
    const current = snapshot?.frames.find(candidate => candidate.file === frame.file);
    if (!current || snapshot?.preparation?.errors[frame.file]) return null;
    // A scoped acknowledgement may retain this frame only as a cover. Wait
    // for the active preparation lane, also across a page read that restarts
    // it; old pixels cannot authorize a move.
    if (snapshot?.preparation && !snapshot.preparation.current.includes(frame.file)) return undefined;
    return current;
  };
  const available = read();
  const current = available === undefined ? await new Promise<DesignCanvasFrameWire | null>(resolve => {
    const finish = (value: DesignCanvasFrameWire | null) => { clearTimeout(timer); unsubscribe(); resolve(value); };
    const unsubscribe = designWorkspaceSnapshotCache.subscribe(workspaceId, () => {
      const next = read();
      if (next !== undefined) finish(next);
    });
    const timer = setTimeout(() => finish(null), 2_000);
  }) : available;
  // Typed text is drawn by a new document, which takes over a moment after the
  // save. The one it replaces can't be measured for a move any more.
  const drawn = designFrameRuntime(workspaceId, frame.file);
  if (current && drawn && drawn.sourceVersion !== current.sourceVersion)
    await waitForDesignRuntimeFrame(workspaceId, frame.file, current.sourceVersion, 2_000);
  return current;
}

/** The runtime that shows a settled frame. A new document has none for a moment. */
export async function settledDesignRuntime(workspaceId: string, { file, sourceVersion }: DesignCanvasFrameWire): Promise<DesignFrameRuntimeConnection | null> {
  const runtime = await waitForDesignFrameRuntime(workspaceId, file, 2_000, { sourceVersion });
  if (runtime) await waitForDesignRuntimeFrame(workspaceId, file, sourceVersion, 2_000);
  return runtime;
}

export async function prepareDesignMovementFrame(
  workspaceId: string,
  frame: DesignCanvasFrameWire,
  undoing?: Promise<void>,
): Promise<DesignCanvasFrameWire> {
  const current = await settledDesignFrame(workspaceId, frame, undoing);
  if (
    !current ||
    current.sourceVersion !==
      resolveLocalFrameSourceVersion(
        workspaceId,
        frame.file,
        frame.sourceVersion,
      ) ||
    current.x !== frame.x ||
    current.y !== frame.y ||
    current.width !== frame.width ||
    current.height !== frame.height ||
    current.z !== frame.z
  )
    throw new Error("The frame changed before movement could be measured.");
  return current;
}

class RetiredDesignMeasurement extends Error {
  constructor() { super("The measured movement changed or retired. Select the layer again before moving it."); }
}

/** A local inspector edit may confirm while a grouping command is reading its
 * children. Only a renderer preflight refusal permits another measurement:
 * a submitted transaction or an unknown engine outcome cannot be replayed.
 * An undo pressed while it still measures takes this command back, not the
 * change before it. */
export function runDesignMeasuredCommand(
  workspaceId: string,
  frame: DesignCanvasFrameWire,
  isCurrent: () => boolean,
  measureAndApply: (frame: DesignCanvasFrameWire) => Promise<void>,
): Promise<void> {
  const owner = designMutationOwner(workspaceId);
  const run = async () => {
    assertDesignMutationOwner(workspaceId, owner);
    const current = await prepareDesignMovementFrame(workspaceId, frame);
    if (isCurrent()) await measureAndApply(current);
  };
  const done = run().catch((error: unknown) => {
    if (!(error instanceof RetiredDesignMeasurement)) throw error;
    if (isCurrent()) return run();
  });
  holdDesignHistory(workspaceId, done);
  return done;
}

/** Edits (not history steps) queued or running in each workspace's lane. An
 * edit still saving has not recorded its history prediction yet. */
const pendingEditCountByWorkspace = new Map<string, number>();
/** History steps whose prediction waits inside the lane. Later steps wait
 * behind them, so predictions advance the cursor in submission order. */
const deferredPredictionCountByWorkspace = new Map<string, number>();
interface LocalEditPresentation { frame?: string; geometry?: boolean; catalog?: boolean; ready?: boolean }
let nextHistoryIntent = 0;
interface DesignHistoryVisualIntent { sequence: number; target: DesignHistoryPrediction | null }
const historyVisualIntentByWorkspace = new Map<string, DesignHistoryVisualIntent>();
type HistoryVisualRuntime = NonNullable<ReturnType<typeof designFrameRuntime>>;
const historyVisualRuntimeByWorkspace = new Map<string, Map<string, WeakRef<HistoryVisualRuntime>>>();
const pendingEditPresentationByWorkspace = new Map<string, Array<{
  sequence: number;
  input: LocalEditPresentation;
  before: DesignHistoryPrediction | null;
}>>();

function historyPredictionBytes(target: DesignHistoryPrediction | null): number {
  if (!target) return 0;
  let bytes = target.state.length * 2 + 128;
  if (target.kind === "generation") bytes += (target.frame.length + target.target.length) * 2;
  if ("geometry" in target) for (const file of target.geometry?.keys() ?? []) bytes += file.length * 2 + 192;
  if (target.selection) bytes += ((target.selection.frame?.length ?? 0) + (target.selection.pageId?.length ?? 0)) * 2 + 64;
  return bytes;
}
/** Retention diagnostics only; no source, selection values or runtime ports. */
export function designHistoryTransientStatsForTests() {
  return { intentOwners: historyVisualIntentByWorkspace.size,
    intentBytes: [...historyVisualIntentByWorkspace.entries()].reduce((sum, [workspace, intent]) => sum + workspace.length * 2 + 128 + historyPredictionBytes(intent.target), 0) };
}

function retainHistoryVisualIntent(workspaceId: string, intent: DesignHistoryVisualIntent): boolean {
  historyVisualIntentByWorkspace.delete(workspaceId);
  historyVisualIntentByWorkspace.set(workspaceId, intent);
  while (historyVisualIntentByWorkspace.size > 16 || designHistoryTransientStatsForTests().intentBytes > 1024 * 1024) {
    const [oldWorkspace, old] = historyVisualIntentByWorkspace.entries().next().value!;
    historyVisualIntentByWorkspace.delete(oldWorkspace);
    // Pending lane callbacks retain only this holder and a weak prediction.
    // Eviction must release the target through those callbacks as well.
    old.target = null;
    clearHistoryVisualRuntimes(oldWorkspace);
    clearDesignHistoryPresentation(oldWorkspace);
  }
  return historyVisualIntentByWorkspace.get(workspaceId) === intent;
}

function clearHistoryVisualRuntimes(workspaceId: string): void {
  const runtimes = historyVisualRuntimeByWorkspace.get(workspaceId);
  historyVisualRuntimeByWorkspace.delete(workspaceId);
  for (const [file, reference] of runtimes ?? []) {
    const runtime = reference.deref();
    // Clearing is teardown: it restores source without any layout readback,
    // including when this exact retained port just became hidden.
    if (runtime && designFrameRuntime(workspaceId, file) === runtime && runtime.previewHistory)
      void runtime.previewHistory(null).catch(() => {});
  }
}
function rememberHistoryVisualRuntime(workspaceId: string, file: string, runtime: HistoryVisualRuntime): void {
  const frames = historyVisualRuntimeByWorkspace.get(workspaceId) ?? new Map<string, WeakRef<HistoryVisualRuntime>>();
  frames.delete(file); frames.set(file, new WeakRef(runtime));
  while (frames.size > 8) {
    const [oldFile, reference] = frames.entries().next().value!;
    frames.delete(oldFile);
    const old = reference.deref();
    if (old && designFrameRuntime(workspaceId, oldFile) === old && old.previewHistory)
      void old.previewHistory(null).catch(() => {});
  }
  historyVisualRuntimeByWorkspace.delete(workspaceId);
  historyVisualRuntimeByWorkspace.set(workspaceId, frames);
  while (historyVisualRuntimeByWorkspace.size > 16)
    clearHistoryVisualRuntimes(historyVisualRuntimeByWorkspace.keys().next().value!);
}

function capturePendingEditPresentation(workspaceId: string, input: LocalEditPresentation) {
  const sequence = ++nextHistoryIntent;
  const previous = historyVisualIntentByWorkspace.get(workspaceId);
  const pending = pendingEditPresentationByWorkspace.get(workspaceId) ?? [];
  const known = (!pendingEditCountByWorkspace.has(workspaceId) ||
    (previous?.target && previous.sequence > (pending.at(-1)?.sequence ?? 0))) && (!previous || previous.target);
  const snapshot = previous?.target?.kind === "catalog" ? previous.target.catalog.deref()
    : designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
  const state = previous?.target?.state ?? historyStateKey(snapshot);
  let before: DesignHistoryPrediction | null = null;
  if (known && snapshot) {
    if (input.catalog) before = { kind: "catalog", catalog: new WeakRef(snapshot), state };
    else if (input.geometry) {
      const geometry = historyGeometry(snapshot);
      if (previous?.target && "geometry" in previous.target)
        for (const [file, value] of previous.target.geometry ?? []) geometry.set(file, value);
      before = { kind: "geometry", geometry, state };
    } else if (input.frame) {
      const target = previous?.target?.kind === "generation" && previous.target.frame === input.frame
        ? previous.target.target : snapshot.frames.find(frame => frame.file === input.frame)?.sourceVersion;
      if (target) {
        const geometry = historyGeometry(snapshot, new Set([input.frame]));
        if (previous?.target && "geometry" in previous.target)
          for (const [file, value] of previous.target.geometry ?? []) if (geometry.has(file)) geometry.set(file, value);
        before = { kind: "generation", frame: input.frame, target, geometry, state };
      }
    }
  }
  const entry = { sequence, input, before };
  pending.push(entry);
  if (pending.length > 128) pending.shift();
  pendingEditPresentationByWorkspace.set(workspaceId, pending);
  while (pendingEditPresentationByWorkspace.size > 16)
    pendingEditPresentationByWorkspace.delete(pendingEditPresentationByWorkspace.keys().next().value!);
  let bytes = [...pendingEditPresentationByWorkspace.values()].flat().reduce((sum, value) =>
    sum + (value.before?.state.length ?? 0) * 2 + (value.before && "geometry" in value.before ? (value.before.geometry?.size ?? 0) * 192 : 0), 0);
  for (const entries of pendingEditPresentationByWorkspace.values()) for (const value of entries) {
    if (bytes <= 1024 * 1024) break;
    bytes -= (value.before?.state.length ?? 0) * 2 + (value.before && "geometry" in value.before ? (value.before.geometry?.size ?? 0) * 192 : 0);
    value.before = null;
  }
  return () => {
    const entries = pendingEditPresentationByWorkspace.get(workspaceId)?.filter(value => value !== entry);
    if (entries?.length) pendingEditPresentationByWorkspace.set(workspaceId, entries);
    else pendingEditPresentationByWorkspace.delete(workspaceId);
  };
}

function adjustCount(counts: Map<string, number>, key: string, delta: number): void {
  const next = (counts.get(key) ?? 0) + delta;
  if (next > 0) counts.set(key, next);
  else counts.delete(key);
}

async function runLocalDesignMutation<T>(
  workspaceId: string,
  mutation: (assertOwner: () => void) => Promise<T>,
  kind: "edit" | "history" = "edit",
  recover?: (assertOwner: () => void) => void | Promise<void>,
  presentation?: LocalEditPresentation,
): Promise<T> {
  const owner = designMutationOwner(workspaceId);
  const finishPresentation = kind === "edit" && presentation ? capturePendingEditPresentation(workspaceId, presentation) : undefined;
  const finishMutation = beginLocalDesignMutation(workspaceId);
  if (kind === "edit") adjustCount(pendingEditCountByWorkspace, workspaceId, 1);
  const previous = localMutationTailByWorkspace.get(workspaceId);
  const attempt = (previous ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => {
      assertDesignMutationOwner(workspaceId, owner);
      return mutation(() => assertDesignMutationOwner(workspaceId, owner));
    });
  // Recovery is part of the failed operation, so the next queued step never
  // starts from what that operation painted or predicted.
  const result = recover
    ? attempt.catch(async (error: unknown) => {
      try {
        await recover(() => assertDesignMutationOwner(workspaceId, owner));
      } catch {
        // Preserve the mutation failure; preview recovery is best-effort.
      }
      throw error;
    })
    : attempt;
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  localMutationTailByWorkspace.set(workspaceId, tail);
  try {
    return await result;
  } finally {
    finishPresentation?.();
    if (kind === "edit") adjustCount(pendingEditCountByWorkspace, workspaceId, -1);
    finishMutation();
    if (localMutationTailByWorkspace.get(workspaceId) === tail) {
      localMutationTailByWorkspace.delete(workspaceId);
    }
    publishEditLifetime(workspaceId);
  }
}

function frameMutationKey(workspaceId: string, frame: string): string {
  return `${workspaceId}\u0000${frame}`;
}

function resolveLocalGeneration(
  lineage: { current: string; ancestors: string[] } | undefined,
  requested: string,
  confirmed: string | undefined,
): string {
  if (!confirmed || confirmed === requested) return requested;
  return lineage?.current === confirmed &&
    (lineage.current === requested || lineage.ancestors.includes(requested))
    ? confirmed
    : requested;
}

function recordLocalGeneration(
  map: Map<string, { current: string; ancestors: string[] }>,
  key: string,
  previous: string | undefined,
  next: string | undefined,
): void {
  if (!previous || !next || previous === next) return;
  const current = map.get(key);
  const ancestors =
    current?.current === previous
      ? [...current.ancestors, previous]
      : [previous];
  map.delete(key);
  map.set(key, { current: next, ancestors: ancestors.slice(-16) });
  while (map.size > 256) {
    const oldest = map.keys().next().value as string | undefined;
    if (!oldest) break;
    map.delete(oldest);
  }
}

function markFoundationRevisionStale(workspaceId: string, frame: string): void {
  const key = frameMutationKey(workspaceId, frame);
  staleFoundationRevisionByFrame.delete(key);
  staleFoundationRevisionByFrame.add(key);
  // The UI retains two design workspaces and the engine bounds each document
  // to 256 frames, so one full MRU pair remains race-safe without unbounded
  // revision bookkeeping.
  while (staleFoundationRevisionByFrame.size > 512) {
    const oldest = staleFoundationRevisionByFrame.values().next().value as
      | string
      | undefined;
    if (!oldest) break;
    staleFoundationRevisionByFrame.delete(oldest);
  }
}

function currentFrameSourceVersion(
  workspaceId: string,
  frame: string,
): string | undefined {
  return preparedDesignSnapshot(designWorkspaceSnapshotCache
    .peekSnapshot(workspaceId).data)?.frames.find((candidate) => candidate.file === frame)?.sourceVersion;
}

function resolveLocalFrameSourceVersion(
  workspaceId: string,
  frame: string,
  requested: string,
): string {
  const key = frameMutationKey(workspaceId, frame);
  return resolveLocalGeneration(
    localFrameGenerationByOwner.get(key),
    requested,
    currentFrameSourceVersion(workspaceId, frame),
  );
}

/** The version of a frame that holds a save: its own, or a later one made since. */
export function designFrameVersionSince(workspaceId: string, frame: string, saved: string): string {
  const confirmed = currentFrameSourceVersion(workspaceId, frame);
  const lineage = localFrameGenerationByOwner.get(frameMutationKey(workspaceId, frame));
  const older = lineage?.current !== confirmed && lineage?.ancestors.includes(confirmed ?? "");
  return confirmed && !older ? confirmed : saved;
}

/** Whether a shown version already holds a save: that one, or one made after it. */
export function designFrameVersionHolds(workspaceId: string, frame: string, saved: string, shown: string | undefined): boolean {
  if (!shown) return false;
  if (shown === saved || shown === designFrameVersionSince(workspaceId, frame, saved)) return true;
  const lineage = localFrameGenerationByOwner.get(frameMutationKey(workspaceId, frame));
  const line = lineage ? [...lineage.ancestors, lineage.current] : [];
  const at = line.lastIndexOf(saved);
  return at >= 0 && line.lastIndexOf(shown) > at;
}

/** Match only optimistic-concurrency rejections — the engine's compat guards
 * ("… changed before the mutation …") and Foundation revision conflicts. The
 * write was rejected outright for these, so retrying cannot double-apply.
 * Transport failures never match: their write may have landed. */
function isStaleDesignGenerationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    /changed before the mutation/i.test(message) ||
    /design (?:document \S+|repository) changed: expected/i.test(message)
  );
}

/** The stale-generation guard's remedy is mechanical — re-read the frame and
 * retry — so perform it once on the user's behalf before surfacing anything.
 * Engine restarts are the common trigger: they re-compose every generation
 * while the renderer still holds the previous lineage, which otherwise turns
 * every canvas edit into a dead-end "Re-read it and retry" toast. */
async function executeWithFreshGenerationRetry<T>(
  workspaceId: string,
  frame: string,
  requestedSourceVersion: string,
  execute: (sourceVersion: string) => Promise<T>,
  retry = true,
): Promise<T> {
  try {
    return await execute(requestedSourceVersion);
  } catch (error) {
    if (!retry || !isStaleDesignGenerationError(error)) throw error;
    let fresh: string | undefined;
    try {
      const snapshot = await refreshDesignWorkspaceSnapshot(workspaceId);
      fresh = snapshot.frames.find(
        (candidate) => candidate.file === frame,
      )?.sourceVersion;
    } catch {
      throw error;
    }
    if (!fresh || fresh === requestedSourceVersion) throw error;
    return await execute(fresh);
  }
}

function recordLocalFrameGeneration(
  workspaceId: string,
  frame: string,
  previous: string | undefined,
  next: string | undefined,
): void {
  recordLocalGeneration(
    localFrameGenerationByOwner,
    frameMutationKey(workspaceId, frame),
    previous,
    next,
  );
}

function scheduleAdoptedFrameSettlement(
  workspaceId: string,
  folder: string,
  frame: string,
  sourceVersion: string,
): void {
  if (typeof window === "undefined") return;
  const key = `${workspaceId}\u0000${frame}`;
  pendingAdoptedSettlementByFrame.get(key)?.();
  const idleWindow = window as Window & {
    requestIdleCallback?: (
      callback: () => void,
      options?: { timeout: number },
    ) => number;
    cancelIdleCallback?: (handle: number) => void;
  };
  let cancelled = false;
  const settleAudit = async () => {
    const runtime = designFrameRuntime(workspaceId, frame);
    if (
      !runtime ||
      runtime.isActive?.() === false ||
      runtime.sourceVersion !== sourceVersion
    )
      return;
    const snapshot = await runtime.getSnapshot();
    if (
      runtime.isActive?.() === false ||
      snapshot.sourceVersion !== sourceVersion ||
      designFrameRuntime(workspaceId, frame) !== runtime ||
      designRuntimeFrameState(workspaceId, frame)?.sourceVersion !==
        sourceVersion
    ) {
      return;
    }
    useDesignRuntimeStore
      .getState()
      .publishSnapshot(workspaceId, folder, frame, snapshot, sourceVersion);
    await reconcileDesignWorkspaceRuntimeAudit({
      workspaceId,
      frame,
      sourceVersion,
      warnings: snapshot.warnings,
    });
  };
  const run = () => {
    if (cancelled) return;
    pendingAdoptedSettlementByFrame.delete(key);
    void designBackgroundWork
      .schedule(`audit:${key}`, async () => {
        if (!cancelled) await settleAudit();
      })
      .catch(() => {
        // The retained exact-generation audit stays visible until a later full
        // runtime snapshot or workspace refresh can confirm its replacement.
      });
    void captureDesignRuntimeScreenshot(
      workspaceId,
      folder,
      frame,
      sourceVersion,
      null,
      0.5,
    ).catch(() => {});
  };
  const idle = typeof idleWindow.requestIdleCallback === "function";
  const handle = idle
    ? idleWindow.requestIdleCallback!(run, { timeout: 1_000 })
    : window.setTimeout(run, 250);
  const cancel = () => {
    cancelled = true;
    if (idle) idleWindow.cancelIdleCallback?.(handle);
    else window.clearTimeout(handle);
  };
  pendingAdoptedSettlementByFrame.set(key, cancel);
  while (pendingAdoptedSettlementByFrame.size > 16) {
    const oldest = pendingAdoptedSettlementByFrame.keys().next().value as
      | string
      | undefined;
    if (!oldest) break;
    pendingAdoptedSettlementByFrame.get(oldest)?.();
    pendingAdoptedSettlementByFrame.delete(oldest);
  }
}

/** Approximate immutable wire payload memory without allocating a second full
 * JSON string. Structural sharing makes unchanged arrays and records O(1) to
 * remeasure across mutation publications. */
function retainedMemory(value: unknown): number {
  if (typeof value === "string") return value.length * 2;
  if (typeof value === "number" || typeof value === "bigint") return 8;
  if (typeof value === "boolean") return 4;
  if (!value || typeof value !== "object") return 0;
  const cached = retainedMemoryByObject.get(value);
  if (cached !== undefined) return cached;
  retainedMemoryByObject.set(value, 0);
  let total = Array.isArray(value) ? 24 : 32;
  if (Array.isArray(value)) {
    for (const item of value) total += retainedMemory(item);
  } else {
    for (const [key, item] of Object.entries(value)) {
      total += key.length * 2 + retainedMemory(item);
    }
  }
  retainedMemoryByObject.set(value, total);
  return total;
}

export const designWorkspaceSnapshotCache =
  new KeyedAsyncCache<DesignWorkspaceSnapshotWire>({
    maxEntries: 32,
    maxWeight: DESIGN_SNAPSHOT_CACHE_BYTES,
    weightOf: retainedMemory,
  });
setDesignSelectionSnapshotReader(
  (workspaceId) => preparedDesignSnapshot(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data),
  (workspaceId) => pendingEditCountByWorkspace.has(workspaceId) ? localMutationTailByWorkspace.get(workspaceId) : undefined,
);
setDesignKnownPagesReader(
  (workspaceId) => designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.preparation?.pageHashes,
);
for (const [workspaceId, snapshot] of readDesignWorkspaceBootSnapshots()) {
  designWorkspaceSnapshotCache.setData(workspaceId, snapshot);
  // A boot preview paints synchronously but is never considered authoritative
  // for the new engine/filesystem generation.
  designWorkspaceSnapshotCache.invalidate(workspaceId);
}
/** Full authored/srcDoc payloads exist only for non-protocol fallbacks and are
 * bounded to roughly the same order as the live iframe window. */
export const designFrameDocumentCache =
  new KeyedAsyncCache<DesignFrameDocumentWire>({
    maxEntries: 16,
    maxWeight: DESIGN_FRAME_DOCUMENT_CACHE_BYTES,
    weightOf: (document) =>
      document.source.length * 2 +
      document.srcDoc.length * 2 +
      retainedMemory(document.tree),
  });
export const designFoundationCache =
  new KeyedAsyncCache<DesignFoundationOpenWire>({
    maxEntries: 64,
    maxWeight: DESIGN_FOUNDATION_CACHE_BYTES,
    weightOf: retainedMemory,
  });

export const designFramePreparation = new DesignFramePreparation({
  snapshot: (workspaceId) => designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data,
  publish: (workspaceId, snapshot) => {
    designWorkspaceSnapshotCache.patchData(workspaceId,
      stabilizeDesignWorkspaceSnapshot(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data, snapshot));
    queueAdmittedDesignWorkspaceBootSnapshot(workspaceId, designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data);
  },
  canPrepare: (workspaceId) => {
    const read = designWorkspaceSnapshotCache.peekSnapshot(workspaceId);
    return !hasPendingDesignEdits(workspaceId) && !read.loading && !read.refreshing;
  },
  prepare: designPrepareFrames,
  confirm: designConfirmFrames,
});

/** Retirement drops reconstructible source/projections, not semantic state or
 * bounded full-frame cover pixels. Exact ownership and pending edits win. */
export function retireHiddenDesignFrames(workspaceId: string, directoryId: string | undefined, files: readonly string[]): void {
  if (hasPendingDesignEdits(workspaceId) ||
    designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.directoryId !== directoryId) return;
  for (const frame of files) {
    if (designFrameRuntime(workspaceId, frame)?.isActive?.()) continue;
    const prefix = `${workspaceId}\0${frame}\0`;
    for (const cache of [designFrameDocumentCache, designFoundationCache])
      for (const key of cache.keys()) if (key.startsWith(prefix)) cache.forget(key);
    useDesignRuntimeStore.getState().retireFrame(workspaceId, frame);
  }
}

/** A request queued while the first socket is connecting has not observed the
 * old engine: RuntimeClient sends it only after that socket becomes usable.
 * Invalidating that request at the same connection event supersedes its
 * generation and queues an identical second aggregate scan. Besides doubling
 * cold-start work, the discarded scan can consume the whole bridge timeout.
 *
 * Settled values and failures still need revalidation after a real connection
 * boundary. Active loads/refreshes already target the newly connected bridge,
 * so leave those generations intact. */
function invalidateSettledDesignCache<T>(cache: KeyedAsyncCache<T>): void {
  for (const key of cache.keys()) {
    const snapshot = cache.peekSnapshot(key);
    if (snapshot.loading || snapshot.refreshing) continue;
    cache.invalidate(key);
  }
}

/** A style build wrote new CSS for these workspaces (all, when unnamed).
 * Only their Design snapshots revalidate; a local mutation in flight defers
 * its workspace's refresh until it settles, as Git refreshes do. */
export function invalidateDesignWorkspacesForStyleBuild(
  workspaceIds: readonly string[] | undefined,
): void {
  if (!workspaceIds?.length) {
    invalidateSettledDesignCache(designWorkspaceSnapshotCache);
    return;
  }
  // A cloud machine names its workspace; with several repositories in it, each
  // canvas is keyed by its own repository below that name.
  const canvases = workspaceIds.flatMap((id) => isCloudWorkspace(id)
    ? [id, ...designWorkspaceSnapshotCache.keys().filter((key) => key.startsWith(`${id}/`))] : [id]);
  for (const workspaceId of canvases) {
    const localMutation = pendingLocalMutationByWorkspace.get(workspaceId);
    if (localMutation) localMutation.deferredRefresh = true;
    else designWorkspaceSnapshotCache.invalidate(workspaceId);
  }
}

/** A style build changed only its state or message (waiting, live, stopped),
 * so no frame's styles changed: read the statuses and keep every prepared
 * frame. Any other difference, and any read or edit meanwhile, takes the
 * ordinary style-build revalidation instead. */
export function refreshDesignWorkspacesForStyleStatus(
  workspaceIds: readonly string[] | undefined,
): void {
  if (!workspaceIds?.length) {
    invalidateDesignWorkspacesForStyleBuild(workspaceIds);
    return;
  }
  for (const workspaceId of workspaceIds) void refreshDesignStyleStatus(workspaceId);
}

async function refreshDesignStyleStatus(workspaceId: string): Promise<void> {
  const revalidate = () => invalidateDesignWorkspacesForStyleBuild([workspaceId]);
  const started = designWorkspaceSnapshotCache.peekSnapshot(workspaceId);
  const current = started.data;
  if (!current?.preparation || started.loading || started.refreshing || pendingLocalMutationByWorkspace.has(workspaceId))
    return revalidate();
  let next: DesignWorkspaceSnapshotWire | null;
  try {
    next = await readDesignNavigation(workspaceId, current);
  } catch {
    return revalidate();
  }
  const latest = designWorkspaceSnapshotCache.peekSnapshot(workspaceId);
  if (latest.data !== current || latest.invalidationVersion !== started.invalidationVersion ||
    pendingLocalMutationByWorkspace.has(workspaceId)) return;
  if (!next || !sameDesignStyleInputs(current, next)) return revalidate();
  designWorkspaceSnapshotCache.patchData(workspaceId, {
    ...current,
    styleSources: next.styleSources,
    styleSourceErrors: next.styleSourceErrors,
    frameStyleSources: next.frameStyleSources,
    themes: next.themes,
  });
}

/** Everything a prepared frame's identity reads that a navigation reports. */
function sameDesignStyleInputs(current: DesignWorkspaceSnapshotWire, next: DesignWorkspaceSnapshotWire): boolean {
  const revisions = (snapshot: DesignWorkspaceSnapshotWire) =>
    JSON.stringify((snapshot.styleSources ?? []).map((source) => [source.id, source.revision]));
  return next.directoryId === current.directoryId && next.lint.workspacePath === current.lint.workspacePath &&
    next.protocolCapability === current.protocolCapability &&
    next.preparation?.revision === current.preparation?.revision &&
    next.tokenSourceVersion === current.tokenSourceVersion && revisions(next) === revisions(current);
}

// A respawned engine re-composes every generation and authored revision, so
// settled identities held across a connection boundary are suspect. Mounted
// exact-key consumers revalidate them while retaining their confirmed data.
onActiveBridgeConnected((_client, info) => {
  if (info.initial) return;
  invalidateSettledDesignCache(designWorkspaceSnapshotCache);
  invalidateSettledDesignCache(designFrameDocumentCache);
  invalidateSettledDesignCache(designFoundationCache);
});

const FOUNDATION_KEY_SEPARATOR = "\u0000";
const FRAME_DOCUMENT_KEY_SEPARATOR = "\u0000";
export const DESIGN_FRAME_DOCUMENT_MAX_AGE_MS = 60_000;

/** A main component frame showing a variant has its own document under the
 * same generation: the variant is a view of the source. */
export function designFrameDocumentKey(
  workspaceId: string,
  frame: string,
  sourceVersion: string,
  variant?: string | null,
): string {
  return [workspaceId, frame, sourceVersion, ...(variant ? [variant] : [])].join(FRAME_DOCUMENT_KEY_SEPARATOR);
}

export async function fetchDesignFrameDocument(
  key: string,
): Promise<DesignFrameDocumentWire> {
  const [workspaceId, frame, sourceVersion, variant, ...extra] = key.split(
    FRAME_DOCUMENT_KEY_SEPARATOR,
  );
  if (
    !workspaceId ||
    !frame ||
    !/^[a-f0-9]{24}$/.test(sourceVersion ?? "") ||
    (variant !== undefined && !isDesignComponentVariantName(variant)) ||
    extra.length > 0
  ) {
    throw new Error("Invalid design frame document cache key.");
  }
  const document = await executeDesignReadWithTransientRetry(() =>
    designFrame(workspaceId, frame, 4, variant),
  );
  if (document.sourceVersion !== sourceVersion) {
    throw new Error("Design frame changed while its fallback was loading.");
  }
  return document;
}

export function designFoundationKey(
  workspaceId: string,
  frame: string,
  sourceVersion: string,
): string {
  return [workspaceId, frame, sourceVersion].join(FOUNDATION_KEY_SEPARATOR);
}

export async function fetchDesignFoundation(
  key: string,
): Promise<DesignFoundationOpenWire> {
  const [workspaceId, frame, sourceVersion, ...extra] = key.split(
    FOUNDATION_KEY_SEPARATOR,
  );
  if (
    !workspaceId ||
    !frame ||
    !/^[a-f0-9]{24}$/.test(sourceVersion ?? "") ||
    extra.length > 0
  ) {
    throw new Error("Invalid design foundation cache key.");
  }
  return executeDesignReadWithTransientRetry(() =>
    designFoundationOpen(workspaceId, frame),
  );
}

// Only an accepted save pairs a rendered frame with an authored revision.
// The worktree notice itself does not say who wrote the file.
const savedFoundationRevision = new WeakMap<DesignCanvasFrameWire, string>();

function checkSavedFoundation(key: string, revision: string): void {
  const read = designFoundationCache.peekSnapshot(key);
  const check = () => {
    const latest = designFoundationCache.peekSnapshot(key);
    if (latest.invalidationVersion === read.invalidationVersion && latest.data?.summary.revision !== revision)
      designFoundationCache.invalidate(key);
  };
  // The notice may overtake the document read started by the save.
  if (read.loading || read.refreshing) void designFoundationCache.settled(key).then(check);
  else check();
}

function revalidateChangedFoundations(workspaceId: string, changed: ReadonlySet<string>): void {
  // Opening a document reads the file on disk, even if the canvas still
  // shows the previous version. Returning to that version must not reuse
  // the intervening document stored under its key.
  invalidateWorkspaceDesignFoundations(workspaceId, { files: changed, notified: designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data });
  // An outside restore can also undo a local save. Don't advance the
  // restored revision to that save just because it used to follow it.
  for (const file of changed) {
    if (localFoundationRevisionByFrame.has(frameMutationKey(workspaceId, file)))
      markFoundationRevisionStale(workspaceId, file);
  }
}

function invalidateWorkspaceDesignFoundations(
  workspaceId: string,
  { currentSnapshot, files, notified }: {
    currentSnapshot?: DesignWorkspaceSnapshotWire;
    files?: ReadonlySet<string>;
    notified?: DesignWorkspaceSnapshotWire;
  } = {},
): void {
  const prefix = `${workspaceId}${FOUNDATION_KEY_SEPARATOR}`;
  for (const key of designFoundationCache.keys()) {
    if (!key.startsWith(prefix)) continue;
    const [, frame, sourceVersion] = key.split(FOUNDATION_KEY_SEPARATOR);
    if (files && (!frame || !files.has(frame))) continue;
    if (notified) {
      const shown = notified.frames.find(candidate => candidate.file === frame && candidate.sourceVersion === sourceVersion);
      const saved = shown && savedFoundationRevision.get(shown);
      if (saved) {
        checkSavedFoundation(key, saved);
        continue;
      }
    }
    if (currentSnapshot) {
      const currentFrame = currentSnapshot.frames.find(
        (candidate) => candidate.file === frame,
      );
      // A prior source generation is immutable server state. Leave it alone
      // while subscribers move to the new exact key; only the current key can
      // need revalidation when a shared authored file changed without changing
      // this frame's rendered source.
      if (!currentFrame || currentFrame.sourceVersion !== sourceVersion) {
        continue;
      }
    }
    designFoundationCache.invalidate(key);
  }
}

function settleFoundationMutation(
  workspaceId: string,
  frame: string | null,
  snapshot: DesignWorkspaceSnapshotWire,
  revision?: DesignFoundationRevisionWire,
): void {
  const confirmedKey = frame ? frameMutationKey(workspaceId, frame) : null;
  if (confirmedKey && revision) {
    if (
      localFoundationRevisionByFrame.get(confirmedKey)?.current !==
      revision.after
    ) {
      recordLocalGeneration(
        localFoundationRevisionByFrame,
        confirmedKey,
        revision.before,
        revision.after,
      );
    }
    staleFoundationRevisionByFrame.delete(confirmedKey);
  }
  for (const candidate of snapshot.frames) {
    const key = frameMutationKey(workspaceId, candidate.file);
    if (key !== confirmedKey || !revision) {
      markFoundationRevisionStale(workspaceId, candidate.file);
    } else if (revision.before !== revision.after) {
      savedFoundationRevision.set(candidate, revision.after);
    } else {
      // Replies without a receipt fall back to the requested base revision.
      savedFoundationRevision.delete(candidate);
    }
  }
  invalidateWorkspaceDesignFoundations(workspaceId, { currentSnapshot: snapshot });
}

async function resolveFoundationBaseRevision(
  workspaceId: string,
  frame: string,
  requested: string,
): Promise<string> {
  const revisionKey = frameMutationKey(workspaceId, frame);
  if (staleFoundationRevisionByFrame.has(revisionKey)) {
    const sourceVersion =
      currentFrameSourceVersion(workspaceId, frame) ??
      designFrameRuntime(workspaceId, frame)?.sourceVersion;
    const opened =
      sourceVersion && /^[a-f0-9]{24}$/.test(sourceVersion)
        ? await designFoundationCache.load(
            designFoundationKey(workspaceId, frame, sourceVersion),
            () =>
              fetchDesignFoundation(
                designFoundationKey(workspaceId, frame, sourceVersion),
              ),
            { maxAgeMs: Number.POSITIVE_INFINITY },
          )
        : await designFoundationOpen(workspaceId, frame);
    const confirmed = opened.summary.revision;
    const previous =
      localFoundationRevisionByFrame.get(revisionKey)?.current ?? requested;
    recordLocalGeneration(
      localFoundationRevisionByFrame,
      revisionKey,
      previous,
      confirmed,
    );
    staleFoundationRevisionByFrame.delete(revisionKey);
    return confirmed;
  }
  const lineage = localFoundationRevisionByFrame.get(revisionKey);
  return resolveLocalGeneration(lineage, requested, lineage?.current);
}

function sameFrame(
  left: DesignWorkspaceSnapshotWire["frames"][number],
  right: DesignWorkspaceSnapshotWire["frames"][number],
): boolean {
  return (
    left.file === right.file &&
    left.frameId === right.frameId &&
    left.pageId === right.pageId &&
    left.title === right.title &&
    left.kind === right.kind &&
    left.width === right.width &&
    left.height === right.height &&
    left.x === right.x &&
    left.y === right.y &&
    left.z === right.z &&
    left.nodeCount === right.nodeCount &&
    left.layerCount === right.layerCount &&
    left.modifiedAt === right.modifiedAt &&
    left.sourceVersion === right.sourceVersion &&
    // The declaration follows the source; whether its options applied can
    // change without a new generation (a session's last good render).
    (left.component === right.component ||
      (left.component !== undefined && right.component !== undefined && left.component.notApplied === right.component.notApplied)) &&
    // A component's own file can change what its instances offer without
    // changing what this frame renders; the record's key follows it.
    left.instances?.key === right.instances?.key &&
    (left.componentIdentity === right.componentIdentity ||
      (left.componentIdentity?.kind === "main" && right.componentIdentity?.kind === "main" && left.componentIdentity.name === right.componentIdentity.name) ||
      (left.componentIdentity?.kind === "instance" && right.componentIdentity?.kind === "instance" && left.componentIdentity.nodeId === right.componentIdentity.nodeId)) &&
    // Boot/legacy frames can gain confirmed costs without a source change.
    // Cost changes and withdrawals must reach the shared admission budget.
    (left.surfaceCost === right.surfaceCost ||
      (left.surfaceCost != null && right.surfaceCost != null &&
        left.surfaceCost.sourceBytes === right.surfaceCost.sourceBytes &&
        left.surfaceCost.nodes === right.surfaceCost.nodes &&
        left.surfaceCost.imageBytes === right.surfaceCost.imageBytes))
  );
}

function sameToken(
  left: DesignWorkspaceSnapshotWire["tokens"][number],
  right: DesignWorkspaceSnapshotWire["tokens"][number],
): boolean {
  return (
    left.name === right.name &&
    left.syntax === right.syntax &&
    left.inherits === right.inherits &&
    left.initialValue === right.initialValue &&
    left.value === right.value &&
    Object.keys(left.themeValues).length ===
      Object.keys(right.themeValues).length &&
    Object.entries(left.themeValues).every(
      ([theme, value]) => right.themeValues[theme] === value,
    ) &&
    left.usageCount === right.usageCount &&
    left.usageCountKnown === right.usageCountKnown &&
    left.line === right.line &&
    left.description === right.description
  );
}

type DesignStyleSourceSnapshot = NonNullable<
  DesignWorkspaceSnapshotWire["styleSources"]
>[number];
const NO_STYLE_SOURCES: DesignStyleSourceSnapshot[] = [];
const NO_STYLE_SOURCE_ERRORS: string[] = [];
const NO_THEMES: NonNullable<DesignWorkspaceSnapshotWire["themes"]> = [];

/** The revision hashes the imported CSS, so equal revisions carry equal tokens. */
function sameStyleSource(
  left: DesignStyleSourceSnapshot,
  right: DesignStyleSourceSnapshot,
): boolean {
  return (
    left.id === right.id &&
    left.title === right.title &&
    left.kind === right.kind &&
    left.path === right.path &&
    left.status === right.status &&
    left.revision === right.revision &&
    left.bytes === right.bytes &&
    left.themes.join("\u0000") === right.themes.join("\u0000") &&
    left.messages.length === right.messages.length &&
    left.messages.every(
      (message, index) =>
        message.level === right.messages[index]!.level &&
        message.text === right.messages[index]!.text,
    )
  );
}

function sameAsset(
  left: DesignWorkspaceSnapshotWire["assets"][number],
  right: DesignWorkspaceSnapshotWire["assets"][number],
): boolean {
  return (
    left.path === right.path &&
    left.name === right.name &&
    left.mimeType === right.mimeType &&
    left.size === right.size &&
    left.modifiedAt === right.modifiedAt &&
    left.dataUrl === right.dataUrl
  );
}

function sameViolation(
  left: DesignWorkspaceSnapshotWire["lint"]["violations"][number],
  right: DesignWorkspaceSnapshotWire["lint"]["violations"][number],
): boolean {
  return (
    left.ruleId === right.ruleId &&
    left.severity === right.severity &&
    left.message === right.message &&
    left.file === right.file &&
    left.line === right.line &&
    left.column === right.column &&
    left.oid === right.oid &&
    left.fix === right.fix
  );
}

/** Runtime layout audits are exact-generation data, but the engine cannot
 * carry them across an authored source hash until the mounted browser has
 * audited that new generation. A successful hot adoption keeps the same DOM,
 * so retain its last confirmed rows instead of flashing the review strip off
 * and back on while the idle audit catches up. */
function runtimeAuditFrameKey(workspaceId: string, frame: string): string {
  return `${workspaceId}\u0000${frame}`;
}

function rememberRuntimeAuditViolations(
  workspaceId: string,
  previous: DesignWorkspaceSnapshotWire | undefined,
  frame: string,
  sourceVersion: string,
): void {
  if (!previous) return;
  const retained = previous.lint.violations.filter(
    (violation) =>
      violation.file === frame && RUNTIME_AUDIT_RULE_IDS.has(violation.ruleId),
  );
  if (retained.length === 0) return;
  const key = runtimeAuditFrameKey(workspaceId, frame);
  retainedRuntimeAuditByFrame.delete(key);
  retainedRuntimeAuditByFrame.set(key, {
    workspaceId,
    frame,
    sourceVersion,
    violations: retained,
  });
  while (retainedRuntimeAuditByFrame.size > 256) {
    const oldest = retainedRuntimeAuditByFrame.keys().next().value as
      | string
      | undefined;
    if (!oldest) break;
    retainedRuntimeAuditByFrame.delete(oldest);
  }
}

function rememberAdvancedFrameRuntimeAudits(
  workspaceId: string,
  previous: DesignWorkspaceSnapshotWire | undefined,
  next: DesignWorkspaceSnapshotWire,
): void {
  if (!previous) return;
  const previousFrames = new Map(
    previous.frames.map((frame) => [frame.file, frame.sourceVersion]),
  );
  for (const frame of next.frames) {
    const previousSourceVersion = previousFrames.get(frame.file);
    if (
      previousSourceVersion &&
      previousSourceVersion !== frame.sourceVersion
    ) {
      rememberRuntimeAuditViolations(
        workspaceId,
        previous,
        frame.file,
        frame.sourceVersion,
      );
    }
  }
}

function applyRetainedRuntimeAuditViolations(
  workspaceId: string,
  next: DesignWorkspaceSnapshotWire,
): DesignWorkspaceSnapshotWire {
  let violations: readonly DesignLintViolationWire[] = next.lint.violations;
  for (const [key, retained] of retainedRuntimeAuditByFrame) {
    if (retained.workspaceId !== workspaceId) continue;
    const frame = next.frames.find(
      (candidate) => candidate.file === retained.frame,
    );
    if (!frame || frame.sourceVersion !== retained.sourceVersion) {
      retainedRuntimeAuditByFrame.delete(key);
      continue;
    }
    const hasFreshRuntimeAudit = violations.some(
      (violation) =>
        violation.file === retained.frame &&
        RUNTIME_AUDIT_RULE_IDS.has(violation.ruleId),
    );
    if (hasFreshRuntimeAudit) {
      retainedRuntimeAuditByFrame.delete(key);
      continue;
    }
    const signatures = new Set(
      violations.map(
        (violation) =>
          `${violation.ruleId}\u0000${violation.file}\u0000${violation.oid ?? ""}`,
      ),
    );
    const missing = retained.violations.filter(
      (violation) =>
        !signatures.has(
          `${violation.ruleId}\u0000${violation.file}\u0000${violation.oid ?? ""}`,
        ),
    );
    if (missing.length > 0) violations = [...violations, ...missing];
  }
  if (violations === next.lint.violations) return next;
  return { ...next, lint: { ...next.lint, violations: [...violations] } };
}

function stableArray<T>(
  previous: readonly T[],
  next: readonly T[],
  equal: (left: T, right: T) => boolean,
): T[] {
  if (previous.length !== next.length) return [...next];
  let changed = false;
  const stable = next.map((value, index) => {
    const prior = previous[index];
    if (prior !== undefined && equal(prior, value)) return prior;
    changed = true;
    return value;
  });
  return changed ? stable : (previous as T[]);
}

/** Structurally share unchanged frames/tokens/lint rows so a CSS edit in one
 * frame does not remount every other iframe or rerender the whole Layers list. */
export function stabilizeDesignWorkspaceSnapshot(
  previous: DesignWorkspaceSnapshotWire | undefined,
  next: DesignWorkspaceSnapshotWire,
): DesignWorkspaceSnapshotWire {
  if (!previous || previous.directoryId !== next.directoryId) return next;
  const previousPages = previous.pages;
  // Unchanged items keep their references; a page compares them by array.
  const nextPages = previousPages && next.pages ? next.pages.map((page): DesignPageSummary => {
    const prior = previousPages.find((candidate) => candidate.id === page.id);
    const items = stableDesignCanvasItems(prior?.items, page.items);
    if (items === page.items) return page;
    const { items: _items, ...rest } = page;
    return items ? { ...rest, items } : rest;
  }) : next.pages;
  const pages = previousPages && nextPages ? stableArray(previousPages, nextPages, (left, right) =>
    left.items === right.items && left.itemsNotShown === right.itemsNotShown &&
    left.id === right.id && left.title === right.title && left.folder === right.folder &&
    left.frameFiles.length === right.frameFiles.length && left.frameFiles.every((file, index) => file === right.frameFiles[index]) &&
    left.frameIds?.length === right.frameIds?.length && (left.frameIds?.every((id, index) => id === right.frameIds?.[index]) ?? true)) : nextPages;
  const frames = stableArray(previous.frames, next.frames, sameFrame);
  const tokens = stableArray(previous.tokens, next.tokens, sameToken);
  const styleSources = stableArray(
    previous.styleSources ?? NO_STYLE_SOURCES,
    next.styleSources ?? NO_STYLE_SOURCES,
    sameStyleSource,
  );
  const styleSourceErrors = stableArray(
    previous.styleSourceErrors ?? NO_STYLE_SOURCE_ERRORS,
    next.styleSourceErrors ?? NO_STYLE_SOURCE_ERRORS,
    (left, right) => left === right,
  );
  const themes = stableArray(
    previous.themes ?? NO_THEMES,
    next.themes ?? NO_THEMES,
    (left, right) => left.id === right.id && left.label === right.label && left.base === right.base,
  );
  const frameStyleSources = sameFrameStyleSources(previous.frameStyleSources, next.frameStyleSources)
    ? previous.frameStyleSources
    : next.frameStyleSources;
  const assets = stableArray(previous.assets, next.assets, sameAsset);
  const violations = stableArray(
    previous.lint.violations,
    next.lint.violations,
    sameViolation,
  );
  const lint =
    violations === previous.lint.violations &&
    previous.lint.workspacePath === next.lint.workspacePath &&
    previous.lint.healedOids === next.lint.healedOids &&
    previous.lint.checkedFiles.length === next.lint.checkedFiles.length &&
    previous.lint.checkedFiles.every(
      (file, index) => file === next.lint.checkedFiles[index],
    )
      ? previous.lint
      : { ...next.lint, violations };
  return frames === previous.frames &&
    next.preparation === previous.preparation &&
    pages === previous.pages &&
    next.directory === previous.directory &&
    next.protocolCapability === previous.protocolCapability &&
    tokens === previous.tokens &&
    next.tokenSourceVersion === previous.tokenSourceVersion &&
    styleSources === (previous.styleSources ?? NO_STYLE_SOURCES) &&
    styleSourceErrors === (previous.styleSourceErrors ?? NO_STYLE_SOURCE_ERRORS) &&
    themes === (previous.themes ?? NO_THEMES) &&
    frameStyleSources === previous.frameStyleSources &&
    assets === previous.assets &&
    lint === previous.lint
    ? previous
    : {
        ...(next.preparation ? { preparation: next.preparation } : {}),
        directoryId: next.directoryId,
        directory: next.directory,
        ...(pages ? { pages } : {}),
        protocolCapability: next.protocolCapability,
        frames,
        tokens,
        tokenSourceVersion: next.tokenSourceVersion,
        styleSources,
        styleSourceErrors,
        ...(frameStyleSources ? { frameStyleSources } : {}),
        themes,
        assets,
        lint,
      };
}

function sameFrameStyleSources(
  left: DesignWorkspaceSnapshotWire["frameStyleSources"],
  right: DesignWorkspaceSnapshotWire["frameStyleSources"],
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const files = Object.keys(left);
  return (
    files.length === Object.keys(right).length &&
    files.every((file) => right[file]?.join("\u0000") === left[file]!.join("\u0000"))
  );
}

function queueAdmittedDesignWorkspaceBootSnapshot(
  workspaceId: string,
  snapshot: DesignWorkspaceSnapshotWire | undefined,
): void {
  if (
    !snapshot ||
    designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data !== snapshot ||
    isCloudWorkspace(workspaceId) ||
    isDesignWorkspaceBootPreview(snapshot) ||
    snapshot.preparation?.stalePages?.length
  ) return;
  queueDesignWorkspaceBootSnapshot(workspaceId, snapshot);
}

/** Called after a cache publication, never from an unadmitted fetch result. */
export function observeDesignDirectory(workspaceId: string, snapshot: DesignWorkspaceSnapshotWire): void {
  notifyDesignSelectionSnapshot(workspaceId);
  designSourceVectorCache.reconcile({ workspaceId, folder: snapshot.lint.workspacePath,
    directoryId: snapshot.directoryId ?? "", capability: snapshot.protocolCapability ?? "" },
    new Set((snapshot.preparation?.descriptions ?? snapshot.frames).map(frame => frame.file)));
  queueAdmittedDesignWorkspaceBootSnapshot(workspaceId, snapshot);
  if (!snapshot.directoryId) return;
  const ui = useDesignWorkspaceUiStore.getState();
  const previous = ui.byWorkspace[workspaceId]?.directoryId;
  if (previous && previous !== snapshot.directoryId) {
    historyPreview.clear(workspaceId);
    clearDesignHistoryPresentation(workspaceId);
    historyVisualIntentByWorkspace.delete(workspaceId);
    clearHistoryVisualRuntimes(workspaceId);
    useDesignRuntimeStore.getState().forgetWorkspace(workspaceId);
    invalidateWorkspaceDesignFoundations(workspaceId);
    // Folds and pending reveals name frames and nodes of the old directory;
    // a replacement with colliding file names must start folded.
    forgetDesignLayerDisclosure(workspaceId);
    forgetDesignCards(workspaceId);
  }
  rememberDesignDirectoryIdentity(workspaceId, snapshot.directoryId);
  ui.bindDirectory(workspaceId, snapshot.directoryId);
}

/** A write's answer names every frame and the newest styles, but no warnings of
 * the frames it did not touch. When it ends a read that was to bring those,
 * the frames on the canvas are linted again with their preparation, keeping
 * their rows until then, and the rest start unchecked, as after that read. */
function withOwedLint(workspaceId: string, next: DesignWorkspaceSnapshotWire): DesignWorkspaceSnapshotWire {
  const preparation = next.preparation!, current = new Set(preparation.current);
  const demanded = new Set(designFramePreparation.demanded(workspaceId));
  const relint = next.lint.checkedFiles.filter((file) => !current.has(file) && demanded.has(file));
  const kept = new Set([...current, ...relint]);
  return { ...next, lint: { ...next.lint, checkedFiles: next.lint.checkedFiles.filter((file) => kept.has(file)),
    violations: next.lint.violations.filter((row) => kept.has(row.file) || RUNTIME_AUDIT_RULE_IDS.has(row.ruleId)) },
    preparation: { ...preparation, ...(relint.length ? { relint } : {}) } };
}

function publishDesignWorkspaceSnapshot(
  workspaceId: string,
  next: DesignWorkspaceSnapshotWire,
  { partial = false } = {},
): DesignWorkspaceSnapshotWire {
  const previous = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
  next = projectDesignMutationSnapshot(previous, next);
  if (!partial && next.preparation && designWorkspaceSnapshotCache.owesRead(workspaceId)) next = withOwedLint(workspaceId, next);
  if ((pendingLocalMutationByWorkspace.get(workspaceId)?.depth ?? 0) > 0) {
    rememberAdvancedFrameRuntimeAudits(workspaceId, previous, next);
  }
  const retained = applyRetainedRuntimeAuditViolations(workspaceId, next);
  const stable = stabilizeDesignWorkspaceSnapshot(previous, retained);
  if (partial) designWorkspaceSnapshotCache.patchData(workspaceId, stable);
  else designWorkspaceSnapshotCache.setData(workspaceId, stable);
  // Pages the engine no longer matches stay visible as last confirmed while a
  // replacement read fetches them.
  if (stable.preparation?.stalePages?.length) designWorkspaceSnapshotCache.invalidate(workspaceId);
  notifyDesignSelectionSnapshot(workspaceId);
  queueAdmittedDesignWorkspaceBootSnapshot(workspaceId, designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data);
  if (stable.preparation?.lintPending?.length) lintWrittenDesignFrames(workspaceId);
  return stable;
}

const WRITTEN_LINT_BATCH = 16;
/** Requests answered before one publication, which renders the whole canvas. */
const WRITTEN_LINT_REQUESTS = 4;
const WRITTEN_LINT_RETRY_MS = 5_000;

/** Lint, off the write and refresh paths, the frames whose rows are missing or
 * may be old: a write acknowledgement carries none, so lint never holds the
 * write lock, and a frame confirmed on a refresh keeps its rows from before it.
 * Each is linted at the source version it has. Replies apply only while no read
 * or write came between: publishing would end that read, and it may know newer
 * stylesheets or components. Whichever came between asks again. Frames of a
 * request that failed wait for one more try, since nothing else may come. */
function lintWrittenDesignFrames(workspaceId: string, retried = false): void {
  void designBackgroundWork.schedule(`written-lint\0${workspaceId}`, async () => {
    const started = designWorkspaceSnapshotCache.peekSnapshot(workspaceId);
    const asked = started.data;
    const pending = new Set(asked?.preparation?.lintPending);
    if (!asked?.preparation || !asked.directoryId || !pending.size || started.loading || started.refreshing) return;
    if (!getActiveBridge()?.supportsEngineCapability?.(DESIGN_FRAMES_LINT_CAPABILITY, workspaceId)) {
      const { lintPending: _pending, ...preparation } = asked.preparation;
      designWorkspaceSnapshotCache.patchData(workspaceId, { ...asked, preparation });
      return;
    }
    const wanted = asked.frames.flatMap((frame) => pending.has(frame.file) && frame.sourceVersion
      ? [{ file: frame.file, sourceVersion: frame.sourceVersion }] : []).slice(0, WRITTEN_LINT_BATCH * WRITTEN_LINT_REQUESTS);
    const frames: typeof wanted = [];
    const replies: Array<Awaited<ReturnType<typeof designLintFrames>>> = [];
    let failed = false;
    // A request that fails ends the round; the next one asks for the rest.
    while (frames.length < wanted.length && replies.at(-1) !== null) {
      const batch = wanted.slice(frames.length, frames.length + WRITTEN_LINT_BATCH);
      const reply = await designLintFrames(workspaceId, asked.directoryId, batch).catch(() => { failed = true; return null; });
      if (failed && !retried) break;
      frames.push(...batch);
      replies.push(reply);
    }
    const latest = designWorkspaceSnapshotCache.peekSnapshot(workspaceId);
    const current = latest.data;
    if (!current?.preparation || current.preparation.epoch !== asked.preparation.epoch || latest.loading || latest.refreshing ||
      latest.invalidationVersion !== started.invalidationVersion || current.directoryId !== asked.directoryId ||
      current.lint.workspacePath !== asked.lint.workspacePath || current.protocolCapability !== asked.protocolCapability) return;
    const waits = failed && !retried;
    if (waits) setTimeout(() => lintWrittenDesignFrames(workspaceId, true), WRITTEN_LINT_RETRY_MS);
    if (waits && !frames.length) return;
    const versions = new Map(current.frames.map((frame) => [frame.file, frame.sourceVersion]));
    const held = (frame: { file: string; sourceVersion: string }) => versions.get(frame.file) === frame.sourceVersion;
    // A frame asked about at the version it still has is settled even without
    // rows (the engine saw newer source, or could not lint it), but it counts
    // as unchecked: the next write, change or refresh of it asks again. One
    // without a version cannot be asked about.
    const settled = new Set([...frames.filter(held).map((frame) => frame.file),
      ...[...pending].filter((file) => !versions.get(file))]);
    const linted = new Set(replies.flatMap((reply) => reply?.frames ?? []).filter(held).map((frame) => frame.file));
    const lintPending = current.preparation.lintPending?.filter((file) => !settled.has(file)) ?? [];
    const checkedFiles = current.lint.checkedFiles.filter((file) => linted.has(file) || !settled.has(file));
    const { lintPending: _pending, ...preparation } = current.preparation;
    designWorkspaceSnapshotCache.patchData(workspaceId, stabilizeDesignWorkspaceSnapshot(current, { ...current,
      lint: withSourceLintRows({ ...current.lint, checkedFiles }, linted, replies.flatMap((reply) => reply?.violations ?? [])),
      preparation: { ...preparation, ...(lintPending.length ? { lintPending } : {}) } }));
    if (lintPending.length && !waits) lintWrittenDesignFrames(workspaceId, retried);
  });
}

/** Seed the exact aggregate carried by a lifecycle/mutation receipt. Publishing
 * before its owning route becomes visible removes a redundant bridge read from
 * the navigation path. */
export function primeDesignWorkspaceSnapshot(
  workspaceId: string,
  snapshot: DesignWorkspaceSnapshotWire,
): DesignWorkspaceSnapshotWire {
  return publishDesignWorkspaceSnapshot(workspaceId, snapshot);
}

/** Rows the engine accepted for this source version hold while the canvas shows
 * it, however often the page was read meanwhile. Its runtime reports them once. */
function publishPreparedFrameAudit({ workspaceId, frame, sourceVersion, directoryId, violations }: {
  workspaceId: string; frame: string; sourceVersion: string; directoryId: string | undefined;
  violations: DesignWorkspaceSnapshotWire["lint"]["violations"];
}): void {
  const current = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
  if (!current?.preparation || current.directoryId !== directoryId ||
    !preparedDesignSnapshot(current)?.frames.some((row) => row.file === frame && row.sourceVersion === sourceVersion)) return;
  retainedRuntimeAuditByFrame.delete(runtimeAuditFrameKey(workspaceId, frame));
  const next: DesignWorkspaceSnapshotWire = { ...current, lint: { ...current.lint,
    violations: [...current.lint.violations.filter((row) => row.file !== frame || !RUNTIME_AUDIT_RULE_IDS.has(row.ruleId)), ...violations],
  } };
  // An unchanged audit would still notify every subscriber of the cache.
  if (stabilizeDesignWorkspaceSnapshot(current, next) !== current) publishDesignWorkspaceSnapshot(workspaceId, next, { partial: true });
}

/** Replace a carried runtime audit only after the browser's exact new
 * generation has been accepted by the engine and read back in the aggregate
 * snapshot. Ready/mutation events share this promise, keeping repeated
 * observers from producing duplicate bridge reads. */
export function reconcileDesignWorkspaceRuntimeAudit(input: {
  workspaceId: string;
  frame: string;
  sourceVersion: string;
  warnings: Parameters<typeof persistDesignRuntimeAuditSnapshot>[0]["warnings"];
}): Promise<void> {
  const key = runtimeAuditFrameKey(input.workspaceId, input.frame);
  const fingerprint = `${input.sourceVersion}\u0000${JSON.stringify(input.warnings)}`;
  const existing = runtimeAuditSettlementByFrame.get(key);
  if (existing?.fingerprint === fingerprint) return existing.result;
  const result = (async () => {
    const started = designWorkspaceSnapshotCache.peekSnapshot(input.workspaceId);
    const current = started.data?.frames.find(
      (candidate) => candidate.file === input.frame,
    );
    if (current?.sourceVersion !== input.sourceVersion) return;
    const persisted = await persistDesignRuntimeAuditSnapshot(input);
    if (!persisted) return;
    if (started.data?.preparation) {
      if (typeof persisted !== "object") return;
      const { directoryId } = started.data;
      const publish = () => publishPreparedFrameAudit({ ...input, directoryId, violations: persisted.violations });
      const { loading, refreshing } = designWorkspaceSnapshotCache.peekSnapshot(input.workspaceId);
      // Published now, every audit would send a read under way back to its start.
      if (loading || refreshing) void designWorkspaceSnapshotCache.settled(input.workspaceId).then(publish);
      else publish();
      return;
    }
    const authoritative = await designSnapshot(input.workspaceId);
    const latest = designWorkspaceSnapshotCache.peekSnapshot(input.workspaceId);
    if (
      authoritative.frames.find((candidate) => candidate.file === input.frame)
        ?.sourceVersion !== input.sourceVersion ||
      latest.data?.frames.find((candidate) => candidate.file === input.frame)
        ?.sourceVersion !== input.sourceVersion
    ) {
      return;
    }
    if (
      retainedRuntimeAuditByFrame.get(key)?.sourceVersion ===
      input.sourceVersion
    ) {
      retainedRuntimeAuditByFrame.delete(key);
    }
    // This direct read can predate a save that landed while it ran (an
    // agent's next step, a watcher event, a mutation reply). Never publish it
    // over that newer state: an invalidation already owns a replacement
    // read, and any other publication gets one fresh read instead.
    if (latest.invalidationVersion !== started.invalidationVersion) return;
    // It can also be ahead of a save whose reply still has to bring the painted
    // document along, which would load that document again.
    const localMutation = pendingLocalMutationByWorkspace.get(input.workspaceId);
    if (latest.data !== started.data || localMutation) {
      if (localMutation) localMutation.deferredRefresh = true;
      else designWorkspaceSnapshotCache.invalidate(input.workspaceId);
      return;
    }
    publishDesignWorkspaceSnapshot(input.workspaceId, authoritative);
  })().catch((error) => {
    if (runtimeAuditSettlementByFrame.get(key)?.fingerprint === fingerprint) {
      runtimeAuditSettlementByFrame.delete(key);
    }
    throw error;
  });
  runtimeAuditSettlementByFrame.delete(key);
  runtimeAuditSettlementByFrame.set(key, { fingerprint, result });
  while (runtimeAuditSettlementByFrame.size > 256) {
    const oldest = runtimeAuditSettlementByFrame.keys().next().value as
      | string
      | undefined;
    if (!oldest) break;
    runtimeAuditSettlementByFrame.delete(oldest);
  }
  return result;
}

export function fetchDesignWorkspaceSnapshot(
  workspaceId: string,
  authoritative = false,
): Promise<DesignWorkspaceSnapshotWire> {
  // Lint waits for a read under way; its queued task starts once this one is
  // published or has failed.
  return readDesignWorkspaceSnapshot(workspaceId, authoritative)
    .finally(() => lintWrittenDesignFrames(workspaceId));
}

async function readDesignWorkspaceSnapshot(
  workspaceId: string,
  authoritative: boolean,
): Promise<DesignWorkspaceSnapshotWire> {
  const started = designWorkspaceSnapshotCache.peekSnapshot(workspaceId);
  const previous = started.data;
  let next = await executeDesignReadWithTransientRetry(() =>
    authoritative ? designSnapshot(workspaceId) : readDesignNavigation(workspaceId, previous)
      .then((navigation) => navigation ?? designSnapshot(workspaceId)),
  );
  if (previous?.frames.length && next.preparation && next.directoryId === previous.directoryId &&
    next.lint.workspacePath === previous.lint.workspacePath) {
    next = await designFramePreparation.revalidate(workspaceId, next, () => {
      const latest = designWorkspaceSnapshotCache.peekSnapshot(workspaceId);
      return latest.data === previous && latest.invalidationVersion === started.invalidationVersion && !hasPendingDesignEdits(workspaceId);
    }, sameDesignStyleInputs(previous, next) ? previous : undefined);
  }
  const mutation = pendingLocalMutationByWorkspace.get(workspaceId);
  if (!authoritative && mutation && previous) {
    // A read that straddled an edit cannot demote the prepared surface while
    // its mutation receipt is still pending. That receipt (or one deferred
    // revalidation after a failed edit) owns the replacement generation.
    mutation.deferredRefresh = true;
    return previous;
  }
  const latest = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
  const stabilized = stabilizeDesignWorkspaceSnapshot(
    latest,
    applyRetainedRuntimeAuditViolations(workspaceId, withConfirmedRuntimeAudits(latest, next)),
  );
  const stable = previous && stabilized === previous && isDesignWorkspaceBootPreview(previous)
    ? { ...stabilized }
    : stabilized;
  return stable;
}

export function warmDesignWorkspaceSnapshot(workspaceId: string) {
  return designWorkspaceSnapshotCache
    .load(workspaceId, () => fetchDesignWorkspaceSnapshot(workspaceId), {
      maxAgeMs: DESIGN_SNAPSHOT_MAX_AGE_MS,
    })
    .then((snapshot) => { queueAdmittedDesignWorkspaceBootSnapshot(workspaceId, snapshot); return snapshot; })
    .catch(() => {});
}

export function invalidateDesignWorkspaceSnapshot(workspaceId: string): void {
  designWorkspaceSnapshotCache.invalidate(workspaceId);
  // External canvas/manifest edits can change the authored revision without
  // changing a frame's rendered sourceVersion, so those exact keys are stale.
  invalidateWorkspaceDesignFoundations(workspaceId);
}

export async function refreshDesignWorkspaceSnapshot(
  workspaceId: string,
): Promise<DesignWorkspaceSnapshotWire> {
  const snapshot = await designWorkspaceSnapshotCache.load(
    workspaceId,
    // Explicit recovery and mutation retries need actual source generations.
    // Navigation/watchers use the lazy fetch through useCachedRead.
    () => fetchDesignWorkspaceSnapshot(workspaceId, true),
    { force: true },
  );
  queueAdmittedDesignWorkspaceBootSnapshot(workspaceId, snapshot);
  return snapshot;
}

/** Publish the mutation's exact aggregate response without a second bridge
 * round trip on the click path. */
export async function createDesignFrameAndRefresh(
  workspaceId: string,
  title?: string,
  geometry?: DesignFrameGeometryWire,
  seed?: DesignFrameSeedWire,
  pageId?: string,
): Promise<{
  frame: DesignFrameSummaryWire;
  snapshot: DesignWorkspaceSnapshotWire;
}> {
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    const beforeSnapshot = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
    const result = await designCreateFrame(workspaceId, title, geometry, seed, pageId);
    assertOwner();
    const snapshot = publishDesignWorkspaceSnapshot(
      workspaceId,
      result.snapshot,
    );
    recordCatalogHistory(workspaceId, beforeSnapshot, snapshot, { frame: result.frame.file, pageId });
    settleFoundationMutation(workspaceId, null, snapshot);
    return {
      frame: result.frame,
      snapshot,
    };
  }, "edit", undefined, { catalog: true });
}

export async function renameDesignFrameAndRefresh(
  workspaceId: string,
  frame: string,
  title: string,
): Promise<DesignWorkspaceSnapshotWire> {
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    const beforeSnapshot = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
    const result = await designRenameFrame(workspaceId, frame, title);
    assertOwner();
    const snapshot = publishDesignWorkspaceSnapshot(
      workspaceId,
      result.snapshot,
    );
    recordCatalogHistory(workspaceId, beforeSnapshot, snapshot, { frame });
    settleFoundationMutation(workspaceId, null, snapshot);
    return snapshot;
  });
}

export async function duplicateDesignFrameCached(
  workspaceId: string,
  frame: string,
  pageId?: string,
  placement?: Parameters<typeof designDuplicateFrame>[3],
): Promise<{
  frame: DesignFrameSummaryWire;
  snapshot: DesignWorkspaceSnapshotWire;
}> {
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    const beforeSnapshot = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
    const result = placement
      ? await designDuplicateFrame(workspaceId, frame, pageId, placement)
      : await designDuplicateFrame(workspaceId, frame, pageId);
    assertOwner();
    const snapshot = publishDesignWorkspaceSnapshot(
      workspaceId,
      result.snapshot,
    );
    recordCatalogHistory(workspaceId, beforeSnapshot, snapshot, { frame: result.frame.file, pageId });
    settleFoundationMutation(workspaceId, null, snapshot);
    return {
      frame: result.frame,
      snapshot,
    };
  });
}

export async function deleteDesignFrameCached(
  workspaceId: string,
  frame: string,
  options?: { ifUnused?: boolean },
): Promise<DesignWorkspaceSnapshotWire | DesignFrameInUseWire> {
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    const beforeSnapshot = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
    const result = await designDeleteFrame(workspaceId, frame, options);
    assertOwner();
    if ("inUse" in result) return result;
    const snapshot = publishDesignWorkspaceSnapshot(
      workspaceId,
      result.snapshot,
    );
    recordCatalogHistory(workspaceId, beforeSnapshot, snapshot, { frame });
    settleFoundationMutation(workspaceId, null, snapshot);
    return snapshot;
  });
}

export async function createDesignPageCached(workspaceId: string, title?: string) {
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    const before = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
    const result = await designCreatePage(workspaceId, title);
    assertOwner();
    const snapshot = publishDesignWorkspaceSnapshot(workspaceId, result.snapshot);
    recordCatalogHistory(workspaceId, before, snapshot, { pageId: result.page.id });
    return { ...result, snapshot };
  }, "edit", undefined, { catalog: true });
}

export async function renameDesignPageCached(workspaceId: string, pageId: string, title: string) {
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    const before = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
    const result = await designRenamePage(workspaceId, pageId, title);
    assertOwner();
    const snapshot = publishDesignWorkspaceSnapshot(workspaceId, result.snapshot);
    recordCatalogHistory(workspaceId, before, snapshot, { pageId });
    return { ...result, snapshot };
  }, "edit", undefined, { catalog: true });
}

/** Place, move, resize, retext or delete one canvas item: one engine write
 * and one Undo step with its page and restored item identity. */
export async function putDesignCanvasItemCached(workspaceId: string, pageId: string, item: DesignCanvasItemInput) {
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    const before = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
    const result = await designPutCanvasItem(workspaceId, pageId, item);
    assertOwner();
    const snapshot = publishDesignWorkspaceSnapshot(workspaceId, result.snapshot);
    recordCatalogHistory(workspaceId, before, snapshot, { pageId, itemId: result.itemId });
    return { itemId: result.itemId, snapshot };
  }, "edit", undefined, { catalog: true });
}

export async function deleteDesignCanvasItemCached(workspaceId: string, pageId: string, itemId: string) {
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    const before = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
    const result = await designDeleteCanvasItem(workspaceId, pageId, itemId);
    assertOwner();
    const snapshot = publishDesignWorkspaceSnapshot(workspaceId, result.snapshot);
    recordCatalogHistory(workspaceId, before, snapshot, { pageId, itemId });
    return snapshot;
  }, "edit", undefined, { catalog: true });
}

/** The theme editor's Update: the engine re-reads every imported source and
 * runs its builds, then this workspace's snapshot is read again. */
export async function refreshDesignStylesCached(workspaceId: string): Promise<DesignWorkspaceSnapshotWire | undefined> {
  await designRefreshStyles(workspaceId);
  return refreshDesignWorkspaceSnapshot(workspaceId);
}

/** Name a theme, or make it the default, from the theme editor. */
export async function updateDesignThemeCached(
  workspaceId: string,
  theme: { id: string; label: string; base?: boolean },
) {
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    const before = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
    const result = await designUpdateTheme(workspaceId, theme);
    assertOwner();
    const snapshot = publishDesignWorkspaceSnapshot(workspaceId, result.snapshot);
    recordCatalogHistory(workspaceId, before, snapshot);
    return { ...result, snapshot };
  }, "edit", undefined, { catalog: true });
}

/** Make components/<name>.html a registered main frame on a page: one
 * engine write and one Undo step, which selects the new main. */
export async function moveDesignComponentCached(workspaceId: string, component: string, pageId?: string) {
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    const before = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
    const result = await designMoveComponent(workspaceId, component, pageId);
    assertOwner();
    const snapshot = publishDesignWorkspaceSnapshot(workspaceId, result.snapshot);
    recordCatalogHistory(workspaceId, before, snapshot, { pageId: result.frame.pageId, frame: result.frame.file });
    return { ...result, snapshot };
  }, "edit", undefined, { catalog: true });
}

export async function deleteDesignPageCached(workspaceId: string, pageId: string, expectedFrameIds: readonly string[], onConfirmed?: (snapshot: DesignWorkspaceSnapshotWire) => void) {
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    const before = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
    const result = await designDeletePage(workspaceId, pageId, expectedFrameIds);
    assertOwner();
    // Resolve the UI owner before publication can prune the deleted page.
    onConfirmed?.(result.snapshot);
    const snapshot = publishDesignWorkspaceSnapshot(workspaceId, result.snapshot);
    recordCatalogHistory(workspaceId, before, snapshot, { pageId });
    return { ...result, snapshot };
  }, "edit", undefined, { catalog: true });
}

export async function transferDesignNodeCached(
  workspaceId: string,
  input: Parameters<typeof designTransferNode>[1],
  isCurrent?: () => boolean,
  /** Runs with the engine's result just before its snapshot publishes, so a
   * selection that follows the move lands in the same render as the frame
   * change and no page binding observes the source frame missing first. */
  beforePublish?: (result: Awaited<ReturnType<typeof designTransferNode>>) => void,
) {
  refuseDesignComponentPartWrite(input);
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    if (isCurrent?.() === false) throw new Error("The layer move no longer owns the active selection.");
    const result = await designTransferNode(workspaceId, {
      ...input,
      sourceVersion: input.relocation ? input.sourceVersion : resolveLocalFrameSourceVersion(
        workspaceId,
        input.frame,
        input.sourceVersion,
      ),
      ...(input.destinationFrame && input.destinationSourceVersion
        ? {
            destinationSourceVersion: input.relocation ? input.destinationSourceVersion : resolveLocalFrameSourceVersion(
              workspaceId,
              input.destinationFrame,
              input.destinationSourceVersion,
            ),
          }
        : {}),
    });
    assertOwner();
    historyPreview.clear(workspaceId);
    beforePublish?.(result);
    const snapshot = publishDesignWorkspaceSnapshot(
      workspaceId,
      result.snapshot,
    );
    settleFoundationMutation(workspaceId, null, snapshot);
    return result;
  });
}

/** The one fence for every node write the app makes: nothing names an
 * instance's part or slot, and an instance host is styled only within its
 * size and place. Hosts come from the confirmed snapshot, read synchronously,
 * so the check never waits on the runtime. */
function refuseDesignComponentWrite(
  workspaceId: string,
  file: string,
  write: { nodeId: string; styles: Readonly<Record<string, string | null>> } | readonly unknown[],
): void {
  refuseDesignComponentPartWrite(Array.isArray(write) || !write ? write : (write as { nodeId: string }).nodeId);
  if (!write) return;
  const frame = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames.find((candidate) => candidate.file === file);
  refuseDesignInstanceHostStyleWrite(frame?.instances, write);
  // What a control drives stays the control's, from the engine's bindings
  // and what the runtime reported for the selected layer.
  if (frame && typeof frame.sourceVersion === "string") refuseDesignBoundStyleWrite(workspaceId, frame as never, write);
}

/** Before the fence decides, the live runtime reports the winners of each
 * written layer this generation has not (bounded in the bindings module);
 * only frames a component or instances own read anything. */
async function completeDesignComponentWrite(
  workspaceId: string,
  file: string,
  write: { nodeId: string; styles: Readonly<Record<string, string | null>> } | readonly unknown[],
): Promise<void> {
  const frame = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames.find((candidate) => candidate.file === file);
  if (!frame || typeof frame.sourceVersion !== "string" || (!frame.component && !frame.instances)) return;
  const runtime = designFrameRuntime(workspaceId, file);
  if (!runtime) return;
  await completeDesignRuntimeBindings(workspaceId, frame as never, write, (nodeId) => runtime.getNodeDetails(nodeId), runtime);
}

export async function updateDesignNodeStylesCached(
  workspaceId: string,
  input: {
    frame: string;
    nodeId: string;
    sourceVersion: string;
    styles: Record<string, string | null>;
  },
): Promise<DesignMutationResultWire> {
  try {
    refuseDesignComponentWrite(workspaceId, input.frame, input);
  } catch (error) {
    return Promise.reject(error);
  }
  return runLocalDesignMutation(workspaceId, async (assertOwner) =>
    executeWithFreshGenerationRetry(
      workspaceId,
      input.frame,
      resolveLocalFrameSourceVersion(
        workspaceId,
        input.frame,
        input.sourceVersion,
      ),
      async (sourceVersion) => {
        assertOwner();
        await completeDesignComponentWrite(workspaceId, input.frame, input);
        assertOwner();
        refuseDesignComponentWrite(workspaceId, input.frame, input);
        rememberDesignEditSelection(workspaceId, input.frame, sourceVersion);
        const beforeState = historyStateKey(
          designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data,
        );
        const reply = await designUpdateStyles(workspaceId, {
          ...input,
          sourceVersion,
        });
        assertOwner();
        // A scoped acknowledgement carries only this frame. History keys the
        // state the cache will publish, so project it onto the catalog first.
        const result = { ...reply, snapshot: projectDesignMutationSnapshot(
          designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data, reply.snapshot) };
        const nextSourceVersion = result.snapshot.frames.find(
          (frame) => frame.file === input.frame,
        )?.sourceVersion;
        recordLocalFrameGeneration(
          workspaceId,
          input.frame,
          sourceVersion,
          nextSourceVersion,
        );
        const adopted = await adoptDesignStyleGeneration(
          workspaceId,
          input.frame,
          sourceVersion,
          nextSourceVersion,
          [{ nodeId: input.nodeId, styles: input.styles }],
        );
        assertOwner();
        if (adopted && nextSourceVersion)
          historyPreview.record(
            workspaceId,
            input.frame,
            sourceVersion,
            nextSourceVersion,
            beforeState,
            historyStateKey(result.snapshot),
          );
        const snapshot = publishDesignWorkspaceSnapshot(
          workspaceId,
          result.snapshot,
        );
        settleFoundationMutation(
          workspaceId,
          input.frame,
          snapshot,
          result.foundationRevision,
        );
        clearCommittedDesignLivePreviewStyles(
          workspaceId,
          input.frame,
          input.nodeId,
          input.styles,
        );
        return result.mutation;
      },
    ),
    "edit", undefined, { frame: input.frame },
  );
}

export async function setDesignNodeTextCached(
  workspaceId: string,
  input: {
    frame: string;
    nodeId: string;
    sourceVersion: string;
    text: string;
  },
): Promise<DesignMutationResultWire> {
  refuseDesignComponentPartWrite(input.nodeId);
  return runLocalDesignMutation(workspaceId, async (assertOwner) =>
    executeWithFreshGenerationRetry(
      workspaceId,
      input.frame,
      resolveLocalFrameSourceVersion(
        workspaceId,
        input.frame,
        input.sourceVersion,
      ),
      async (sourceVersion) => {
        assertOwner();
        const result = await designSetText(workspaceId, {
          ...input,
          sourceVersion,
        });
        assertOwner();
        recordLocalFrameGeneration(
          workspaceId,
          input.frame,
          sourceVersion,
          result.snapshot.frames.find((frame) => frame.file === input.frame)
            ?.sourceVersion,
        );
        const snapshot = publishDesignWorkspaceSnapshot(
          workspaceId,
          result.snapshot,
        );
        settleFoundationMutation(
          workspaceId,
          input.frame,
          snapshot,
          result.foundationRevision,
        );
        return result.mutation;
      },
    ),
  );
}

/** Append one engine-validated HTML fragment and publish the exact mutation
 * snapshot. Text insertion uses this structural path once, after live typing
 * has finished in the canvas overlay. */
export async function appendDesignNodeHtmlCached(
  workspaceId: string,
  input: {
    frame: string;
    nodeId: string;
    sourceVersion: string;
    html: string;
  },
  /** Refused once the frame has changed since, as the same fragment may be in it by then. */
  options?: { onlyThisVersion?: boolean },
): Promise<{
  mutation: DesignMutationResultWire;
  snapshot: DesignWorkspaceSnapshotWire;
}> {
  refuseDesignComponentPartWrite(input.nodeId);
  return runLocalDesignMutation(workspaceId, async (assertOwner) =>
    executeWithFreshGenerationRetry(
      workspaceId,
      input.frame,
      resolveLocalFrameSourceVersion(
        workspaceId,
        input.frame,
        input.sourceVersion,
      ),
      async (sourceVersion) => {
        assertOwner();
        const result = await designWriteHtml(workspaceId, {
          ...input,
          sourceVersion,
          mode: "append",
        });
        assertOwner();
        recordLocalFrameGeneration(
          workspaceId,
          input.frame,
          sourceVersion,
          result.snapshot.frames.find((frame) => frame.file === input.frame)
            ?.sourceVersion,
        );
        const snapshot = publishDesignWorkspaceSnapshot(
          workspaceId,
          result.snapshot,
        );
        settleFoundationMutation(
          workspaceId,
          input.frame,
          snapshot,
          result.foundationRevision,
        );
        return { mutation: result.mutation, snapshot };
      },
      !options?.onlyThisVersion,
    ),
  );
}

export async function insertDesignAssetCached(
  workspaceId: string,
  input: {
    frame: string;
    sourceVersion: string;
    assetPath: string;
    x: number;
    y: number;
  },
): Promise<DesignMutationResultWire> {
  return runLocalDesignMutation(workspaceId, async (assertOwner) =>
    executeWithFreshGenerationRetry(
      workspaceId,
      input.frame,
      resolveLocalFrameSourceVersion(
        workspaceId,
        input.frame,
        input.sourceVersion,
      ),
      async (sourceVersion) => {
        assertOwner();
        const result = await designInsertAsset(workspaceId, {
          ...input,
          sourceVersion,
        });
        assertOwner();
        recordLocalFrameGeneration(
          workspaceId,
          input.frame,
          sourceVersion,
          result.snapshot.frames.find((frame) => frame.file === input.frame)
            ?.sourceVersion,
        );
        const snapshot = publishDesignWorkspaceSnapshot(
          workspaceId,
          result.snapshot,
        );
        settleFoundationMutation(
          workspaceId,
          input.frame,
          snapshot,
          result.foundationRevision,
        );
        return result.mutation;
      },
    ),
  );
}

export async function saveDesigns(workspaceId: string): Promise<{ ok: true }> {
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    const result = await designSave(workspaceId);
    assertOwner();
    invalidateDesignWorkspaceSnapshot(workspaceId);
    return result;
  });
}

export async function stageDesigns(workspaceId: string): Promise<{ ok: true }> {
  return runLocalDesignMutation(workspaceId, () => designStage(workspaceId));
}

export async function commitDesigns(
  workspaceId: string,
  message?: string,
): Promise<{ sha: string; branch: string }> {
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    const result = await designCommit(workspaceId, message);
    assertOwner();
    invalidateDesignWorkspaceSnapshot(workspaceId);
    return result;
  });
}

export async function updateDesignTokenCached(
  workspaceId: string,
  input: {
    frame: string;
    name: string;
    theme: string | null;
    value: string;
    sourceVersion: string;
  },
): Promise<DesignWorkspaceSnapshotWire> {
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    const execute = async (sourceVersion: string) => {
      assertOwner();
      const previous =
        designWorkspaceSnapshotCache.getSnapshot(workspaceId).data ?? null;
      const result = await designUpdateToken(workspaceId, {
        ...input,
        sourceVersion,
      });
      assertOwner();
      recordLocalGeneration(
        localTokenGenerationByWorkspace,
        workspaceId,
        sourceVersion,
        result.snapshot.tokenSourceVersion,
      );
      await Promise.all(
        (previous?.frames ?? []).map((previousFrame) =>
          adoptDesignStyleGeneration(
            workspaceId,
            previousFrame.file,
            previousFrame.sourceVersion,
            result.snapshot.frames.find(
              (candidate) => candidate.file === previousFrame.file,
            )?.sourceVersion,
            [],
            {
              tokens: [
                {
                  name: input.name,
                  theme: input.theme,
                  value: input.value,
                },
              ],
            },
          ),
        ),
      );
      assertOwner();
      for (const previousFrame of previous?.frames ?? []) {
        recordLocalFrameGeneration(
          workspaceId,
          previousFrame.file,
          previousFrame.sourceVersion,
          result.snapshot.frames.find(
            (candidate) => candidate.file === previousFrame.file,
          )?.sourceVersion,
        );
      }
      const snapshot = publishDesignWorkspaceSnapshot(
        workspaceId,
        result.snapshot,
      );
      settleFoundationMutation(
        workspaceId,
        input.frame,
        snapshot,
        result.foundationRevision,
      );
      return snapshot;
    };
    const requested = resolveLocalGeneration(
      localTokenGenerationByWorkspace.get(workspaceId),
      input.sourceVersion,
      designWorkspaceSnapshotCache.getSnapshot(workspaceId).data
        ?.tokenSourceVersion,
    );
    try {
      return await execute(requested);
    } catch (error) {
      if (!isStaleDesignGenerationError(error)) throw error;
      let fresh: string | undefined;
      try {
        fresh = (await refreshDesignWorkspaceSnapshot(workspaceId))
          .tokenSourceVersion;
      } catch {
        throw error;
      }
      if (!fresh || fresh === requested) throw error;
      return await execute(fresh);
    }
  });
}

/** Geometry is already complete in the mutation response. Publish it directly
 * so drag release cannot snap back while a bridge refresh is in flight. */
export async function updateDesignFrameGeometryCached(
  workspaceId: string,
  frameFile: string,
  geometry: DesignFrameGeometryWire,
  changedFields?: readonly (keyof DesignFrameGeometryWire)[],
): Promise<DesignFrameGeometryWire> {
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    const beforeSnapshot = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
    const previousSourceVersion = currentFrameSourceVersion(
      workspaceId,
      frameFile,
    );
    const currentFrame = designWorkspaceSnapshotCache
      .peekSnapshot(workspaceId)
      .data?.frames.find((frame) => frame.file === frameFile);
    const currentGeometry = currentFrame
      ? {
          x: currentFrame.x,
          y: currentFrame.y,
          w: currentFrame.width,
          h: currentFrame.height,
          z: currentFrame.z,
        }
      : geometry;
    const nextGeometry = changedFields
      ? changedFields.reduce(
          (next, field) => ({ ...next, [field]: geometry[field] }),
          currentGeometry,
        )
      : geometry;
    const result = await designUpdateCanvas(
      workspaceId,
      frameFile,
      nextGeometry,
    );
    assertOwner();
    recordLocalFrameGeneration(
      workspaceId,
      frameFile,
      previousSourceVersion,
      result.snapshot.frames.find((frame) => frame.file === frameFile)
        ?.sourceVersion,
    );
    const snapshot = publishDesignWorkspaceSnapshot(
      workspaceId,
      result.snapshot,
    );
    recordGeometryHistory(workspaceId, beforeSnapshot, snapshot);
    settleFoundationMutation(
      workspaceId,
      frameFile,
      snapshot,
      result.foundationRevision,
    );
    return result.geometry;
  }, "edit", undefined, { geometry: true });
}

/** Several canvas frames moved together in one write and one undo step. The
 * confirmed snapshot is published directly, so release cannot snap back. */
export async function moveDesignFramesCached(
  workspaceId: string,
  moves: readonly {
    frame: string;
    from: DesignFrameGeometryWire;
    to: DesignFrameGeometryWire;
  }[],
): Promise<DesignWorkspaceSnapshotWire> {
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    const beforeSnapshot = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
    const result = await designMoveFrames(workspaceId, moves);
    assertOwner();
    const snapshot = publishDesignWorkspaceSnapshot(workspaceId, result);
    recordGeometryHistory(workspaceId, beforeSnapshot, snapshot);
    settleFoundationMutation(workspaceId, null, snapshot);
    return snapshot;
  }, "edit", undefined, { geometry: true });
}

type DesignEditIntent = Omit<DesignTransaction, "documentId" | "baseRevision">;
type DesignEditIntentContext = { assertCurrent: () => void };
type DesignEditIntentFactory = (
  context: DesignEditIntentContext,
) => DesignEditIntent | null | Promise<DesignEditIntent | null>;
type DesignEditRecovery = (
  context: DesignEditIntentContext,
) => void | Promise<void>;
interface DesignMeasuredMovement {
  movementGuard: DesignMovementGuard;
  isCurrent: () => boolean;
  /** A frame's own place doesn't depend on what the frame holds, so words
   * typed in it may still be saved before it moves. */
  placeOnly?: boolean;
}

function movementSourceVersion(workspaceId: string, frame: string, { movementGuard: { sourceVersion }, placeOnly }: DesignMeasuredMovement): string {
  return placeOnly ? designFrameVersionSince(workspaceId, frame, sourceVersion) : sourceVersion;
}

/** Capture an edit's owner/operations immediately, then join its exact document
 * read inside the mutation lane. A ready runtime does not imply the inspector's
 * Foundation hook has rendered yet; loading metadata must neither reject the
 * edit nor let later writes or Undo overtake it. An intent built from current
 * state (frame geometry that an earlier queued edit may still change) passes a
 * function, evaluated in the lane once every earlier edit has confirmed. */
export function applyDesignEditCached(
  workspaceId: string,
  {
    file,
    sourceVersion,
  }: Pick<DesignFrameDocumentWire, "file" | "sourceVersion">,
  intent: DesignEditIntent | DesignEditIntentFactory,
  measured?: DesignMeasuredMovement,
  options?: { structurePreviewId?: string; recover?: DesignEditRecovery;
    /** What the edit is about, when that isn't selected anymore. */
    selected?: readonly DesignSelectionTarget[] },
): Promise<DesignApiMutationReplyWire> {
  const intentFactory: DesignEditIntentFactory | null =
    typeof intent === "function" ? intent : null;
  const staticIntent: DesignEditIntent | null =
    typeof intent === "function" ? null : intent;
  let assertPreparedIntentCurrent: (() => void) | undefined;
  return applyPreparedDesignTransactionCached(workspaceId, file, async ({ assertCurrent }) => {
    const preparedSourceVersion = intentFactory && !measured
      ? currentFrameSourceVersion(workspaceId, file)
      : undefined;
    const assertIntentCurrent = () => {
      assertCurrent();
      if (
        intentFactory &&
        !measured &&
        currentFrameSourceVersion(workspaceId, file) !== preparedSourceVersion
      )
        throw new Error(`Design frame changed before the mutation: ${file}. Re-read it and retry.`);
    };
    assertPreparedIntentCurrent = intentFactory ? assertIntentCurrent : undefined;
    const resolved = intentFactory
      ? await intentFactory({ assertCurrent: assertIntentCurrent })
      : staticIntent;
    if (intentFactory) assertIntentCurrent();
    if (!resolved) return null;
    refuseDesignComponentWrite(workspaceId, file, resolved.operations);
    const editSourceVersion = measured
      ? measured.placeOnly ? movementSourceVersion(workspaceId, file, measured) : sourceVersion
      : preparedSourceVersion ?? resolveLocalFrameSourceVersion(workspaceId, file, sourceVersion);
    rememberDesignEditSelection(workspaceId, file, editSourceVersion, options?.selected);
    const key = designFoundationKey(workspaceId, file, editSourceVersion);
    const foundation = await designFoundationCache.load(
      key,
      () => fetchDesignFoundation(key),
      { maxAgeMs: Number.POSITIVE_INFINITY },
    );
    if (intentFactory) assertIntentCurrent();
    return {
      ...resolved,
      documentId: foundation.summary.documentId,
      baseRevision: foundation.summary.revision,
    };
  }, measured, undefined, options?.structurePreviewId, options?.recover, () => assertPreparedIntentCurrent?.());
}

export function applyDesignTransactionCached(
  workspaceId: string,
  frame: string,
  transaction: DesignTransaction,
  options?: {
    /** Structured twins of this transaction's `node.set-html` appends. When
     * every append has one, the live runtime adopts the new generation in
     * place instead of reloading its document. */
    runtimeInserts?: readonly DesignRuntimeNodeInsert[];
  },
): Promise<DesignApiMutationReplyWire> {
  try {
    refuseDesignComponentWrite(workspaceId, frame, transaction.operations);
  } catch (error) {
    return Promise.reject(error);
  }
  return applyPreparedDesignTransactionCached(
    workspaceId,
    frame,
    async () => transaction,
    undefined,
    options?.runtimeInserts,
  );
}

async function applyPreparedDesignTransactionCached(
  workspaceId: string,
  frame: string,
  prepare: (context: DesignEditIntentContext) => Promise<DesignTransaction | null>,
  measured?: DesignMeasuredMovement,
  runtimeInserts?: readonly DesignRuntimeNodeInsert[],
  structurePreviewId?: string,
  recover?: DesignEditRecovery,
  assertPreparedIntentCurrent?: () => void,
): Promise<DesignApiMutationReplyWire> {
  const presentation: LocalEditPresentation = { frame, ready: false };
  const recoverPreview = async (assertOwner: () => void) => {
    if (!recover) return;
    const assertCurrent = () => {
      assertOwner();
      if (measured && (!measured.isCurrent() || currentFrameSourceVersion(workspaceId, frame) !== movementSourceVersion(workspaceId, frame, measured)))
        throw new RetiredDesignMeasurement();
    };
    try {
      assertCurrent();
      await recover({ assertCurrent });
    } catch {
      assertCurrent();
    }
    assertCurrent();
  };
  return runLocalDesignMutation(workspaceId, async (assertOwner) => {
    const assertCurrent = () => {
      assertOwner();
      if (measured && (!measured.isCurrent() || currentFrameSourceVersion(workspaceId, frame) !== movementSourceVersion(workspaceId, frame, measured)))
        throw new RetiredDesignMeasurement();
    };
    const assertPreparedCurrent = () => {
      assertCurrent();
      assertPreparedIntentCurrent?.();
    };
    const prepareTransaction = async () => {
      assertCurrent();
      presentation.ready = false;
      const transaction = await prepare({ assertCurrent });
      if (!transaction) return null;
      await completeDesignComponentWrite(workspaceId, frame, transaction.operations);
      assertCurrent();
      refuseDesignComponentWrite(workspaceId, frame, transaction.operations);
      const visual = transactionRuntimeAdoption(transaction, runtimeInserts, structurePreviewId);
      // Several layers change places one after the other. An Undo painted before
      // the save hides the place each one had then, so it waits for the save.
      presentation.ready = !!visual && !visual.patch?.tokens && !visual.patch?.keyframes && (visual.patch?.moves?.length ?? 0) < 2;
      assertCurrent();
      return transaction;
    };
    const revisionKey = frameMutationKey(workspaceId, frame);
    const execute = async (transaction: DesignTransaction) => {
      let baseRevision = measured ? transaction.baseRevision : await resolveFoundationBaseRevision(
        workspaceId,
        frame,
        transaction.baseRevision,
      );
      const rebasedTransaction =
        baseRevision === transaction.baseRevision
          ? transaction
          : { ...transaction, baseRevision };
      const previousSourceVersion =
        currentFrameSourceVersion(workspaceId, frame) ??
        designFrameRuntime(workspaceId, frame)?.sourceVersion;
      const beforeSnapshot = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
      const beforeState = historyStateKey(beforeSnapshot);
      assertPreparedCurrent();
      const guard = measured && { ...measured.movementGuard, sourceVersion: movementSourceVersion(workspaceId, frame, measured) };
      let result: DesignApiMutationReplyWire;
      try {
        result = guard
          ? await designApplyTransaction(workspaceId, frame, rebasedTransaction, false, guard)
          : await designApplyTransaction(workspaceId, frame, rebasedTransaction);
      } catch (error) {
        // The document read can see an outside write before its notification.
        // A revision refusal wrote nothing. Retry only that same guarded move.
        if (!String(error).includes(`Design document ${transaction.documentId} changed: expected `)) throw error;
        if (!guard) {
          // The ordinary retry refreshes the canvas, which can return the
          // same source key. Reopen the rejected document under that key.
          assertOwner();
          invalidateWorkspaceDesignFoundations(workspaceId, { files: new Set([frame]) });
          throw error;
        }
        const assertSameMove = () => {
          assertPreparedCurrent();
          if (currentFrameSourceVersion(workspaceId, frame) !== guard.sourceVersion) throw error;
        };
        assertSameMove();
        const key = designFoundationKey(workspaceId, frame, guard.sourceVersion);
        designFoundationCache.invalidate(key);
        const fresh = await designFoundationCache.load(key, () => fetchDesignFoundation(key));
        assertSameMove();
        baseRevision = fresh.summary.revision;
        result = await designApplyTransaction(workspaceId, frame, { ...transaction, baseRevision }, false, guard);
      }
      assertOwner();
      recordLocalGeneration(
        localFoundationRevisionByFrame,
        revisionKey,
        baseRevision,
        result.result?.revision,
      );
      if (result.snapshot) {
        result.snapshot = projectDesignMutationSnapshot(beforeSnapshot, result.snapshot);
        const nextSourceVersion = result.snapshot.frames.find(
          (candidate) => candidate.file === frame,
        )?.sourceVersion;
        recordLocalFrameGeneration(
          workspaceId,
          frame,
          previousSourceVersion,
          nextSourceVersion,
        );
        const adoption = transactionRuntimeAdoption(rebasedTransaction, runtimeInserts, structurePreviewId);
        if (adoption && previousSourceVersion) {
          const adopted = await adoptDesignStyleGeneration(
            workspaceId,
            frame,
            previousSourceVersion,
            nextSourceVersion,
            adoption.styleUpdates,
            adoption.patch,
          );
          assertOwner();
          if (adopted && nextSourceVersion)
            historyPreview.record(
              workspaceId,
              frame,
              previousSourceVersion,
              nextSourceVersion,
              beforeState,
              historyStateKey(result.snapshot),
              rebasedTransaction.coalesceKey,
              rebasedTransaction.createdAt,
              changedHistoryGeometry(beforeSnapshot, result.snapshot),
            );
        }
        if (Array.isArray(rebasedTransaction.operations) && rebasedTransaction.operations.every(operation => operation.type === "frame.set-geometry"))
          recordGeometryHistory(workspaceId, beforeSnapshot, result.snapshot);
        const snapshot = publishDesignWorkspaceSnapshot(
          workspaceId,
          result.snapshot,
        );
        settleFoundationMutation(
          workspaceId,
          frame,
          snapshot,
          result.result
            ? {
                before: result.result.receipt.beforeRevision,
                after: result.result.receipt.afterRevision,
              }
            : { before: baseRevision, after: baseRevision },
        );
        for (const update of adoption?.styleUpdates ?? []) {
          clearCommittedDesignLivePreviewStyles(
            workspaceId,
            frame,
            update.nodeId,
            update.styles,
          );
        }
      }
      if (!result.snapshot) {
        staleFoundationRevisionByFrame.delete(revisionKey);
      }
      return result;
    };
    try {
      const transaction = await prepareTransaction();
      return transaction ? await execute(transaction) : { result: null };
    } catch (error) {
      if (measured || !isStaleDesignGenerationError(error)) throw error;
      await recoverPreview(assertOwner);
      // Refresh first so the retry opens the foundation for the engine's
      // current generation, then let the stale flag re-resolve the base
      // revision. Preparation and preview recovery both stay in the shared
      // mutation lane, so the rejected preview cannot survive a retry no-op.
      try {
        await refreshDesignWorkspaceSnapshot(workspaceId);
      } catch {
        throw error;
      }
      markFoundationRevisionStale(workspaceId, frame);
      const transaction = await prepareTransaction();
      return transaction ? await execute(transaction) : { result: null };
    }
  }, "edit", recover ? async (assertOwner) => {
    try {
      await recoverPreview(assertOwner);
    } catch {
      // The original failure remains authoritative and switched owners are not repainted.
    }
  } : undefined, presentation);
}

/** An append is adoptable only through the structured insert its author
 * supplied: the same parent, the place it ends at, and the exact `data-oid`
 * it carries. Markup is never re-parsed here. */
function adoptableInsert(
  operation: DesignTransaction["operations"][number],
  runtimeInserts: readonly DesignRuntimeNodeInsert[] | undefined,
  operations: DesignTransaction["operations"],
): DesignRuntimeNodeInsert | null {
  if (operation.type !== "node.set-html" || operation.mode !== "append") return null;
  const insert = runtimeInserts?.find((candidate) => candidate.parentId === operation.nodeId &&
    (candidate.beforeId === null || operations.some((move) => placesInsert(move, candidate))) &&
    [undefined, ...DESIGN_DRAWN_NAMES].some((name) => operation.html === designDrawnMarkup(candidate.nodeId, candidate.style, name)));
  return insert ?? null;
}

/** The move that takes a new layer from the end to its place. */
function placesInsert(operation: DesignTransaction["operations"][number], insert: DesignRuntimeNodeInsert): boolean {
  return operation.type === "node.move" && operation.nodeId === insert.nodeId &&
    operation.parentId === insert.parentId && operation.beforeId === insert.beforeId;
}

function transactionRuntimeAdoption(
  transaction: DesignTransaction,
  runtimeInserts?: readonly DesignRuntimeNodeInsert[],
  structurePreviewId?: string,
): {
  styleUpdates: Array<{
    nodeId: string;
    styles: Record<string, string | null>;
  }>;
  patch?: DesignRuntimeGenerationPatch;
} | null {
  if (
    !Array.isArray(transaction.operations) ||
    transaction.operations.length > 256 ||
    transaction.operations.some(
      (operation) =>
        operation.type !== "node.set-styles" &&
        operation.type !== "node.move" &&
        operation.type !== "node.duplicate" &&
        operation.type !== "node.delete" &&
        operation.type !== "frame.set-geometry" &&
        operation.type !== "keyframes.set" &&
        !adoptableInsert(operation, runtimeInserts, transaction.operations),
    )
  ) {
    return null;
  }
  const inserts: DesignRuntimeNodeInsert[] = [];
  const structure: NonNullable<DesignRuntimeGenerationPatch["structure"]> = [];
  const moves: NonNullable<DesignRuntimeGenerationPatch["moves"]> = [];
  const stylesByNode = new Map<string, Record<string, string | null>>();
  const keyframes: NonNullable<DesignRuntimeGenerationPatch["keyframes"]> = [];
  for (const operation of transaction.operations) {
    if (operation.type === "frame.set-geometry") continue;
    if (operation.type === "node.duplicate" || operation.type === "node.delete") {
      // The runtime applies structures before styles and placements. A copy
      // after a style edit must include that edit in its source; reloading is
      // the safe path for transaction orders this projection cannot preserve.
      if (stylesByNode.size || moves.length || inserts.length || keyframes.length) return null;
      structure.push(operation.type === "node.duplicate"
        ? { type: "duplicate", nodeId: operation.nodeId, duplicateNodeId: operation.duplicateNodeId }
        : { type: "delete", nodeId: operation.nodeId });
      continue;
    }
    const insert = adoptableInsert(operation, runtimeInserts, transaction.operations);
    if (insert) {
      inserts.push(insert);
      continue;
    }
    if (operation.type === "node.move") {
      if (inserts.some((candidate) => placesInsert(operation, candidate))) continue;
      moves.push({
        nodeId: operation.nodeId,
        parentId: operation.parentId,
        beforeId: operation.beforeId,
      });
      continue;
    }
    if (operation.type === "keyframes.set") {
      keyframes.push({
        name: operation.name,
        keyframes: operation.keyframes.map((keyframe) => ({
          offset: keyframe.offset,
          styles: { ...keyframe.styles },
        })),
      });
      continue;
    }
    if (operation.type !== "node.set-styles") return null;
    if (Object.keys(operation.styles).length > 0) {
      stylesByNode.set(operation.nodeId, {
        ...stylesByNode.get(operation.nodeId),
        ...operation.styles,
      });
    }
  }
  const styleUpdates = [...stylesByNode].map(([nodeId, styles]) => ({
    nodeId,
    styles,
  }));
  if (structure.length && (keyframes.length || inserts.length || moves.some(move =>
    !structure.some(operation => operation.type === "duplicate" && operation.duplicateNodeId === move.nodeId)))) return null;
  if (styleUpdates.length === 0 && keyframes.length === 0 && moves.length === 0 && inserts.length === 0 && structure.length === 0)
    return null;
  return {
    styleUpdates,
    ...(keyframes.length > 0 || moves.length > 0 || inserts.length > 0 || structure.length > 0
      ? {
          patch: {
            ...(keyframes.length ? { keyframes } : {}),
            ...(moves.length ? { moves } : {}),
            ...(inserts.length ? { inserts } : {}),
            ...(structure.length ? { structure } : {}),
            ...(structure.length && structurePreviewId ? { structurePreviewId } : {}),
          },
        }
      : {}),
  };
}

/**
 * Keep the painted document mounted for style-only writes. The engine remains
 * authoritative; any missing/stale runtime safely falls back to the normal
 * source navigation when the aggregate snapshot is published.
 */
async function adoptDesignStyleGeneration(
  workspaceId: string,
  frame: string,
  previousSourceVersion: string,
  nextSourceVersion: string | undefined,
  updates: Array<{
    nodeId: string;
    styles: Record<string, string | null>;
  }>,
  patch?: DesignRuntimeGenerationPatch,
): Promise<boolean> {
  if (
    !nextSourceVersion ||
    nextSourceVersion === previousSourceVersion ||
    (updates.length < 1 && !patch) ||
    // A part's override styles every repeated copy of it, and adds to its
    // own inline style rather than replacing it: only the new render has it.
    updates.some((update) => isDesignComponentPartNodeId(update.nodeId)) ||
    designRuntimeFrameState(workspaceId, frame)?.sourceVersion !==
      previousSourceVersion
  ) {
    return false;
  }
  const runtime = designFrameRuntime(workspaceId, frame);
  if (!runtime || runtime.sourceVersion !== previousSourceVersion) return false;
  const owner = designMutationOwner(workspaceId);
  const current = () => designMutationOwner(workspaceId) === owner &&
    designFrameRuntime(workspaceId, frame) === runtime && runtime.isActive?.() !== false;
  if (!current()) return false;
  // An older runtime would ignore inserts it cannot adopt; reload instead.
  if (patch?.inserts?.length && !runtime.supports("previewInsert")) return false;
  if (patch?.structure?.length && !runtime.supports("commitStructure")) return false;
  try {
    const adopted = patch
      ? await runtime.commitStyles(updates, nextSourceVersion, patch)
      : await runtime.commitStyles(updates, nextSourceVersion);
    if (!current()) return false;
    const runtimeStore = useDesignRuntimeStore.getState();
    const updatedNodeIds = new Set(
      adopted.details.map((details) => details.oid),
    );
    const cachedFrame = runtimeStore.byWorkspace[workspaceId]?.frames[frame];
    const affectedParents = new Set(
      adopted.details
        .map((details) => details.layout?.parentId)
        .filter(Boolean),
    );
    for (const operation of patch?.structure ?? []) {
      const parent = cachedFrame?.detailsByNode[operation.nodeId]?.layout?.parentId;
      if (parent) affectedParents.add(parent);
    }
    if (adopted.snapshot.frame.oid) updatedNodeIds.add(adopted.snapshot.frame.oid);
    // A layout change (padding, a gap, a size) can move boxes it never
    // touched: children, siblings, the whole flow after it. Only what is
    // measured again below is promoted; every other cached box is dropped and
    // read again on demand, never relabelled as the new generation's geometry.
    const layoutChanged =
      Boolean(patch) ||
      updates.some((update) =>
        Object.keys(update.styles).some(designStylePropertyAffectsLayout),
      );
    // Descendants that do not set an inherited property take the new value.
    const inheritedChanged = updates.some((update) =>
      Object.keys(update.styles).some(designStylePropertyInherits),
    );
    const selectedNodeIds = new Set(
      useDesignWorkspaceUiStore.getState().byWorkspace[workspaceId]
        ?.selectedNodeIds ?? [],
    );
    // Container geometry can stay identical while its children's constraints
    // change. Refresh those retained aggregates before promoting the generation;
    // rebasing their old values would make them look like confirmed new data.
    const historyPresented = historyVisualRuntimeByWorkspace.has(workspaceId);
    const refreshNodeIds = (historyPresented ? [] : cachedFrame?.detailOrder ?? [])
      .filter(
        (nodeId) =>
          !updatedNodeIds.has(nodeId) &&
          ((patch && !patch.structure) ||
            affectedParents.has(nodeId) ||
            ((layoutChanged || inheritedChanged) && selectedNodeIds.has(nodeId)) ||
            cachedFrame?.detailsByNode[nodeId]?.childrenLayout?.nodeIds.some(
              (childId) => updatedNodeIds.has(childId),
            )),
      )
      .slice(-64);
    const refreshedDetails = (
      await Promise.all(
        refreshNodeIds.map((nodeId) =>
          runtime.getNodeDetails(nodeId).catch(() => null),
        ),
      )
    ).filter((details) => details !== null);
    if (!current()) return false;
    const promoted = runtimeStore.adoptFrameGeneration(
      workspaceId,
      frame,
      previousSourceVersion,
      nextSourceVersion,
      adopted.snapshot,
      [...adopted.details, ...refreshedDetails],
      adopted.treeUnchanged,
      { dropUnrefreshed: layoutChanged || inheritedChanged || historyPresented },
    );
    const folder = runtimeStore.byWorkspace[workspaceId]?.folder;
    if (promoted && folder) {
      scheduleAdoptedFrameSettlement(
        workspaceId,
        folder,
        frame,
        nextSourceVersion,
      );
    }
    return promoted;
  } catch {
    return false;
  }
}

const pendingRootSizingByWorkspace = new Map<string, number>();
/** An Undo, Redo or sizing edit is queued or applying, so the frame's root may
 * hug its content by the time a later edit takes its turn. */
export function hasPendingDesignRootSizing(workspaceId: string): boolean {
  return (pendingRootSizingByWorkspace.get(workspaceId) ?? 0) > 0;
}

/** Marks `work`, an edit that can change whether the root hugs, until it settles. */
export async function trackDesignRootSizing<T>(workspaceId: string, work: Promise<T>): Promise<T> {
  pendingRootSizingByWorkspace.set(workspaceId, (pendingRootSizingByWorkspace.get(workspaceId) ?? 0) + 1);
  try {
    return await work;
  } finally {
    const left = (pendingRootSizingByWorkspace.get(workspaceId) ?? 1) - 1;
    if (left > 0) pendingRootSizingByWorkspace.set(workspaceId, left);
    else pendingRootSizingByWorkspace.delete(workspaceId);
  }
}

/** For a change that reads something before it can be saved: undo and redo
 * pressed meanwhile come after it. */
export function holdDesignHistory(workspaceId: string, ready: Promise<unknown>): void {
  const held = Promise.allSettled([ready, changesGettingReady.get(workspaceId)]).then(() => {
    if (changesGettingReady.get(workspaceId) === held) changesGettingReady.delete(workspaceId);
  });
  changesGettingReady.set(workspaceId, held);
}

/** Each undo and redo pressed until now, with every step it takes. */
export const designHistoryRunning = (workspaceId: string): Promise<void> | undefined => historyRunning.get(workspaceId);

/** Grows with each press of undo and redo. */
export const designHistoryPresses = (workspaceId: string): number => historyPresses.get(workspaceId) ?? 0;

/** Whether the frame already shows what the undo or redo that still runs brings. */
export const designHistoryPainted = (workspaceId: string, file: string): boolean => {
  const target = historyVisualIntentByWorkspace.get(workspaceId)?.target;
  return target?.kind === "generation" && target.frame === file;
};

const commandsWaiting = new Map<string, number>();
/** A command that comes after what `earlier` stands for. */
export async function waitAsDesignCommand(workspaceId: string, earlier: Promise<void>): Promise<void> {
  commandsWaiting.set(workspaceId, (commandsWaiting.get(workspaceId) ?? 0) + 1);
  try {
    await earlier;
  } finally {
    const left = commandsWaiting.get(workspaceId)! - 1;
    if (left) commandsWaiting.set(workspaceId, left);
    else commandsWaiting.delete(workspaceId);
  }
}

/** How an edit selects what it made, once that is saved. For an undo or a
 * command pressed during the save this is no newer choice. */
export const designSelectsWhatItMade = (workspaceId: string): { explicit?: false } =>
  designHistoryRunning(workspaceId) || commandsWaiting.has(workspaceId) ? { explicit: false } : {};

export function applyDesignHistoryCached(
  workspaceId: string,
  frame: string | null,
  direction: "undo" | "redo",
): Promise<DesignApiMutationReplyWire> {
  const ready = changesGettingReady.get(workspaceId);
  const pressed = designHistoryPresses(workspaceId) + 1;
  const take = () => trackDesignRootSizing(workspaceId, applyDesignHistoryInLane(workspaceId, frame, direction, pressed));
  const taking = ready ? ready.then(take) : take();
  const running = Promise.allSettled([taking, historyRunning.get(workspaceId)]).then(() => {
    if (historyRunning.get(workspaceId) === running) historyRunning.delete(workspaceId);
  });
  historyRunning.set(workspaceId, running);
  historyPresses.set(workspaceId, pressed);
  return taking;
}

/** The change to several frames that a step of undo or redo belongs to. */
export function designHistoryGroupStep(workspaceId: string, direction: "undo" | "redo", { historyFrame, result }: Pick<DesignApiMutationReplyWire, "historyFrame" | "result">) {
  return historyFrame ? designEditGroupStep(workspaceId, direction, { frame: historyFrame, intent: result?.receipt.intent }, (file) => {
    // A frame that is still being prepared has its place already.
    const saved = designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data).find((candidate) => candidate.file === file);
    return saved && { version: saved.sourceVersion, place: designGroupedPlace({ x: saved.x, y: saved.y, w: saved.width, h: saved.height, z: saved.z }) };
  }) : null;
}

/** One press of undo or redo, for every step it takes. */
interface DesignHistoryPress {
  /** What was saved before it. A later change waits behind it. */
  readonly groupsKnown: Promise<void> | undefined;
  readonly livePreviewSequence: number;
  readonly selectionOwner: { ownerRevision?: number; selectionEvent?: number };
  readonly visualIntent: DesignHistoryVisualIntent;
}

/** With `press`, takes one more step of it inside the turn it already has. */
async function applyDesignHistoryInLane(
  workspaceId: string,
  frame: string | null,
  direction: "undo" | "redo",
  pressed: number,
  press?: DesignHistoryPress,
): Promise<DesignApiMutationReplyWire> {
  const owner = designMutationOwner(workspaceId);
  const groupsKnown = press ? press.groupsKnown : designEditGroupsKnown(workspaceId);
  const livePreviewSequence = press?.livePreviewSequence ?? noteDesignHistoryInput(workspaceId);
  const view = useDesignWorkspaceUiStore.getState().byWorkspace[workspaceId];
  const selectionOwner = press?.selectionOwner ?? { ownerRevision: view?.ownerRevision, selectionEvent: view?.selectionEvent };
  const currentOwner = () => designMutationOwner(workspaceId) === owner;
  const activeRuntime = (file: string) => {
    if (!currentOwner()) return null;
    const runtime = designFrameRuntime(workspaceId, file);
    return runtime?.isActive?.() === false ? null : runtime;
  };
  const previousVisual = historyVisualIntentByWorkspace.get(workspaceId);
  const visualIntent = press?.visualIntent ?? { sequence: ++nextHistoryIntent, target: null };
  if (!press) retainHistoryVisualIntent(workspaceId, visualIntent);
  const releaseVisual = () => {
    clearHistoryVisualRuntimes(workspaceId);
    clearDesignHistoryPresentation(workspaceId);
  };
  const paint = (next: DesignHistoryPrediction | null, allowLegacy: boolean) => {
    if (!next) return false;
    const latest = historyVisualIntentByWorkspace.get(workspaceId);
    // A newer step with a safe inverse owns the pixels. A queued step without
    // one still lets earlier confirmed predictions paint as its lane advances.
    if (latest && latest.sequence > visualIntent.sequence && latest.target) return false;
    const runtime = next.kind === "generation" ? activeRuntime(next.frame) : null;
    const isolated = runtime?.supports("previewHistory") && runtime.previewHistory;
    if (next.kind === "generation" && (!runtime || (!isolated && !allowLegacy))) return false;
    visualIntent.target = next;
    if ((!latest || latest.sequence <= visualIntent.sequence) && !retainHistoryVisualIntent(workspaceId, visualIntent)) return false;
    presentDesignHistory(workspaceId, visualIntent, { ...(next.kind === "catalog" ? { catalog: next.catalog } : { geometry: next.geometry }),
      selection: next.selection, selectionOwner });
    if (next.kind === "generation" && runtime?.supports("restoreGeneration")) {
      const measure = (useDesignWorkspaceUiStore.getState().byWorkspace[workspaceId]?.selectedNodeIds ?? []).slice(0, 64);
      if (isolated) {
        rememberHistoryVisualRuntime(workspaceId, next.frame, runtime);
      }
      const request = isolated ? runtime.previewHistory!(next.target, measure)
        : measure.length ? runtime.restoreGeneration(next.target, false, undefined, measure) : runtime.restoreGeneration(next.target, false);
      const target = new WeakRef(next);
      void request.then(restored => {
        const prediction = target.deref();
        if (restored && prediction?.kind === "generation" && activeRuntime(prediction.frame) === runtime && visualIntent.target === prediction)
          presentDesignHistoryRuntime(workspaceId, visualIntent, prediction.frame, restored, livePreviewSequence);
      }).catch(() => { clearDesignHistoryPresentation(workspaceId, visualIntent); });
    }
    return true;
  };
  const predict = () => {
    const next = historyPreview.take(workspaceId,
      historyStateKey(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data), direction);
    paint(next, true);
    return next;
  };
  // An edit still saving will adopt its generation on top of whatever is
  // painted; a predicted inverse painted first would be recorded as that
  // edit's baseline and undone to the wrong state. Predict once earlier edits
  // have landed, inside the lane, still ahead of this history round trip.
  const afterPendingEdits = !press && (
    pendingEditCountByWorkspace.has(workspaceId) ||
    deferredPredictionCountByWorkspace.has(workspaceId));
  let awaitingPrediction = afterPendingEdits;
  if (awaitingPrediction) adjustCount(deferredPredictionCountByWorkspace, workspaceId, 1);
  const settlePrediction = () => {
    if (!awaitingPrediction) return;
    awaitingPrediction = false;
    adjustCount(deferredPredictionCountByWorkspace, workspaceId, -1);
  };
  if (afterPendingEdits) {
    const edit = pendingEditPresentationByWorkspace.get(workspaceId)?.at(-1);
    const early = edit && edit.sequence > (previousVisual?.sequence ?? 0)
      ? direction === "undo" && edit.input.ready !== false ? edit.before : null
      : previousVisual?.target ? historyPreview.peek(workspaceId, previousVisual.target.state, direction) : null;
    paint(early, false);
  }
  // A queued operation does not keep an evicted catalog vector/geometry map
  // alive. The journal and bounded visual holder own optional predictions.
  const weakPrediction = (value: DesignHistoryPrediction | null) => value ? new WeakRef(value) : null;
  let predictionRef = afterPendingEdits ? null : weakPrediction(predict());
  // Port order puts this repaint ahead of any later step's runtime request.
  const recover = () => {
    settlePrediction();
    if (!currentOwner()) return;
    historyPreview.clear(workspaceId);
    releaseVisual();
    historyVisualIntentByWorkspace.delete(workspaceId);
    const prediction = predictionRef?.deref();
    if (prediction?.kind !== "generation") return;
    const runtime = activeRuntime(prediction.frame);
    if (runtime?.supports("restoreGeneration") && !runtime.supports("previewHistory"))
      void runtime.restoreGeneration(runtime.sourceVersion, false).catch(() => {});
  };
  const step = async (): Promise<DesignApiMutationReplyWire> => {
    // Nobody could know yet that the step was lost: these presses meant it, not
    // the next one, which can be on another page.
    if (pressed <= (historyLostAfter.get(workspaceId) ?? 0)) {
      recover();
      return { result: null };
    }
    if (awaitingPrediction) {
      predictionRef = weakPrediction(predict());
      settlePrediction();
    }
    const previousSourceVersions = new Map(
      (
        designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames ??
        []
      ).map((candidate) => [candidate.file, candidate.sourceVersion]),
    );
    const reply = await designHistory(workspaceId, frame, direction,
      isCloudWorkspace(workspaceId) ? Object.fromEntries(previousSourceVersions) : undefined).catch((error: unknown) => {
      if ((error as { code?: unknown } | null)?.code === "DESIGN_STEP_LOST")
        historyLostAfter.set(workspaceId, designHistoryPresses(workspaceId));
      throw error;
    });
    // A scoped reply carries only the restored frames. History keys the state
    // the cache will publish, so project it onto the catalog first.
    const result = reply.snapshot ? { ...reply, snapshot: projectDesignMutationSnapshot(
      designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data, reply.snapshot) } : reply;
    const prediction = predictionRef?.deref();
    assertDesignMutationOwner(workspaceId, owner);
    const historyFrame = result.historyFrame ?? (result.result ? frame : null);
    const revisionKey = historyFrame
      ? frameMutationKey(workspaceId, historyFrame)
      : null;
    const previousRevision = revisionKey
      ? localFoundationRevisionByFrame.get(revisionKey)?.current
      : undefined;
    if (revisionKey) {
      recordLocalGeneration(
        localFoundationRevisionByFrame,
        revisionKey,
        previousRevision,
        result.result?.revision,
      );
    }
    if (result.snapshot) {
      if (historyFrame) {
        recordLocalFrameGeneration(
          workspaceId,
          historyFrame,
          previousSourceVersions.get(historyFrame),
          result.snapshot.frames.find(
            (candidate) => candidate.file === historyFrame,
          )?.sourceVersion,
        );
      }
      const restoredFrame = historyFrame ?? prediction?.frame;
      const target = result.snapshot.frames.find(
        (candidate) => candidate.file === restoredFrame,
      )?.sourceVersion;
      if (prediction) {
        if (historyStateKey(result.snapshot) === prediction.state)
          historyPreview.confirm(
            workspaceId,
            prediction,
            historyStateKey(result.snapshot),
          );
        else {
          historyPreview.clear(workspaceId);
          clearDesignHistoryPresentation(workspaceId);
        }
      }
      if (restoredFrame && target) {
        const runtime = activeRuntime(restoredFrame);
        if (runtime?.supports("restoreGeneration")) {
          const previous = runtime.sourceVersion;
          try {
            // History can move any box. The selection is measured in the
            // same restore; every other cached box is read again on demand
            // rather than relabelled as the restored generation's geometry.
            const restored = await runtime.restoreGeneration(
              target,
              true,
              undefined,
              (
                useDesignWorkspaceUiStore.getState().byWorkspace[workspaceId]
                  ?.selectedNodeIds ?? []
              ).slice(0, 64),
            );
            assertDesignMutationOwner(workspaceId, owner);
            if (activeRuntime(restoredFrame) === runtime) {
              useDesignRuntimeStore
                .getState()
                .adoptFrameGeneration(
                  workspaceId,
                  restoredFrame,
                  previous,
                  target,
                  restored.snapshot,
                  restored.details,
                  restored.treeUnchanged,
                  { dropUnrefreshed: true },
                );
              const pendingTarget = historyPreview.pendingTarget(
                workspaceId,
                restoredFrame,
              );
              if (pendingTarget && !runtime.supports("previewHistory"))
                await runtime.restoreGeneration(pendingTarget, false);
            }
          } catch {
            // Unknown generations fall back to the authoritative document;
            // the readbacks still describe the generation history left.
            useDesignRuntimeStore.getState().dropFrameDetails(workspaceId, restoredFrame);
          }
        }
      }
      assertDesignMutationOwner(workspaceId, owner);
      const snapshot = publishDesignWorkspaceSnapshot(
        workspaceId,
        result.snapshot,
      );
      if (historyVisualIntentByWorkspace.get(workspaceId) === visualIntent) {
        releaseVisual();
        historyVisualIntentByWorkspace.delete(workspaceId);
      }
      settleFoundationMutation(
        workspaceId,
        historyFrame,
        snapshot,
        result.result
          ? {
              before: result.result.receipt.beforeRevision,
              after: result.result.receipt.afterRevision,
            }
          : previousRevision
            ? { before: previousRevision, after: previousRevision }
            : undefined,
      );
    }
    if (!result.snapshot) {
      historyPreview.clear(workspaceId);
      releaseVisual();
      if (historyVisualIntentByWorkspace.get(workspaceId) === visualIntent) historyVisualIntentByWorkspace.delete(workspaceId);
      invalidateWorkspaceDesignFoundations(workspaceId);
    }
    if (historyFrame) await groupsKnown;
    const goesOn = historyFrame && currentOwner() && designHistoryGroupStep(workspaceId, direction, { ...result, historyFrame })?.goesOn;
    return goesOn ? applyDesignHistoryInLane(workspaceId, frame, direction, pressed, { groupsKnown, livePreviewSequence, selectionOwner, visualIntent }) : result;
  };
  if (!press) return runLocalDesignMutation(workspaceId, step, "history", recover);
  try {
    return await step();
  } catch (error) {
    recover();
    throw error;
  }
}

/** Test-only reset for exact-key/reference-stability coverage. */
export function resetDesignWorkspaceCacheForTests(): void {
  designSourceVectorCache.clear();
  historyPreview.clear();
  clearDesignHistoryPresentation();
  for (const cancel of pendingAdoptedSettlementByFrame.values()) cancel();
  pendingAdoptedSettlementByFrame.clear();
  pendingLocalMutationByWorkspace.clear();
  pendingEditCountByWorkspace.clear();
  deferredPredictionCountByWorkspace.clear();
  historyVisualIntentByWorkspace.clear();
  historyVisualRuntimeByWorkspace.clear();
  pendingEditPresentationByWorkspace.clear();
  localMutationTailByWorkspace.clear();
  changesGettingReady.clear();
  historyRunning.clear();
  historyLostAfter.clear();
  localFrameGenerationByOwner.clear();
  localTokenGenerationByWorkspace.clear();
  localFoundationRevisionByFrame.clear();
  staleFoundationRevisionByFrame.clear();
  retainedRuntimeAuditByFrame.clear();
  runtimeAuditSettlementByFrame.clear();
  designWorkspaceSnapshotCache.clear();
  designFrameDocumentCache.clear();
  designFoundationCache.clear();
  resetDesignWorkspaceBootCacheForTests();
  refreshVersionByWorkspace.clear();
}

const refreshVersionByWorkspace = new Map<string, number>();

/** Coalesce two sibling hook mounts observing the same Git generation into one
 * cache invalidation. The map is bounded with the same LRU key discipline as
 * the snapshot cache. */
/** A Local engine that names the Design frames each worktree change reaches
 * (DB_CHANGED "designFrames"). Its canvas no longer re-reads everything on
 * every Git refresh; a reconnect still revalidates once. */
export function designFramesChangesSupported(workspaceId: string): boolean {
  return getActiveBridge()?.supportsEngineCapability?.(DESIGN_FRAMES_CHANGES_CAPABILITY, workspaceId) === true;
}

/** Apply an engine's named frame changes: only those frames prepare again,
 * each keeping its last record as a cover until its new generation arrives.
 * A catalog, whole-directory or other-directory change re-reads the snapshot
 * as a Git refresh did. */
export function applyDesignFramesChange(workspaceId: string, change: DesignFramesChange): void {
  // Preparation resumes below, once the snapshot names the frames to lint again.
  designFramePreparation.forget(workspaceId, change.frames);
  const { data: snapshot, loading, refreshing } = designWorkspaceSnapshotCache.peekSnapshot(workspaceId);
  if (change.all || change.catalog || !snapshot?.preparation || snapshot.directoryId !== change.directoryId) {
    invalidateDesignWorkspaceSnapshot(workspaceId);
    return;
  }
  const changed = new Set(change.frames);
  const mutation = pendingLocalMutationByWorkspace.get(workspaceId);
  if (mutation) {
    const files = mutation.changedFiles ??= new Set();
    for (const file of changed) files.add(file);
  } else {
    revalidateChangedFoundations(workspaceId, changed);
  }
  const preparation = snapshot.preparation;
  // A read under way may have seen a demanded frame before this change.
  const overtaken = (loading || refreshing) && designFramePreparation.demands(workspaceId, change.frames);
  // Source changed outside Zeros: its lint rows come with the re-preparation.
  const relint = [...new Set([...(preparation.relint ?? []), ...[...preparation.current, ...snapshot.lint.checkedFiles].filter((file) => changed.has(file))])];
  if (!overtaken && relint.length === (preparation.relint?.length ?? 0) &&
    !preparation.current.some((file) => changed.has(file)) && !Object.keys(preparation.errors).some((file) => changed.has(file))) {
    designFramePreparation.resume();
    return;
  }
  // A local edit's receipt owns the next generation of its own frames.
  if (mutation) {
    mutation.deferredRefresh = true;
    return;
  }
  designWorkspaceSnapshotCache.patchData(workspaceId, { ...snapshot, preparation: { ...preparation,
    ...(relint.length ? { relint } : {}),
    current: preparation.current.filter((file) => !changed.has(file)),
    errors: Object.fromEntries(Object.entries(preparation.errors).filter(([file]) => !changed.has(file))) } });
  designFramePreparation.resume();
}

export function applyDesignWorkspaceRefreshVersion(
  workspaceId: string,
  refreshVersion: number,
): void {
  const previous = refreshVersionByWorkspace.get(workspaceId);
  refreshVersionByWorkspace.delete(workspaceId);
  refreshVersionByWorkspace.set(workspaceId, refreshVersion);
  while (refreshVersionByWorkspace.size > 64) {
    const oldest = refreshVersionByWorkspace.keys().next().value as
      | string
      | undefined;
    if (!oldest) break;
    refreshVersionByWorkspace.delete(oldest);
  }
  if (previous === undefined || previous === refreshVersion) return;
  // The engine names exactly which frames a change reaches.
  if (designFramesChangesSupported(workspaceId)) return;
  const localMutation = pendingLocalMutationByWorkspace.get(workspaceId);
  if (localMutation) {
    localMutation.deferredRefresh = true;
    return;
  }
  invalidateDesignWorkspaceSnapshot(workspaceId);
}
