import { DesignCornerPoints } from "./design-corner-points";
import { DesignPointedSpaces } from "./design-pointed-spaces";
import { DesignRadiusDot } from "./design-radius-dot";
import { measureDesignCanvasInsets, measureDesignFitInsets } from "./design-canvas-insets";
import { DesignCanvasRoom } from "./design-canvas-room";
import { DesignCanvasTools, DesignDrawingTools, DesignFramePresets } from "./design-canvas-controls";
import { DesignCanvasBar } from "./design-canvas-bar";
import { DESIGN_CARD_SHOWN } from "./design-card-frame";
import { LocalDesignOpening } from "./design-opening-frame";
import {
  DESIGN_CANVAS_INVERSE_ZOOM,
  designCanvasCameraStyle,
  designCanvasScreenPixels,
  paintDesignCanvasCamera,
  observeDesignCanvasChrome,
} from "./design-canvas-camera";
import {
  DESIGN_CANVAS_DEFAULT_TEXT_COLOR,
  DesignInlineTextEditor,
  inlineTextLetters,
  measureDesignInlineText,
  type ExistingInlineTextEdit,
  type InlineTextEdit,
  type InlineTextWords,
  type NewInlineTextEdit,
} from "./design-inline-text-editor";
import { DESIGN_MARKED_TEXT_MAX_LENGTH, designMarkedTextAround, designMarkedTextHtml, designMarkedTextLetters } from "./design-marked-text";
import {
  designPlainTextEdit, hideDesignMarkedText, readDesignMarkedTextEdit, resizeDesignMarkedText, showDesignMarkedText, type DesignMarkedTextEdit,
} from "./design-marked-text-edit";

// --- IMPORTS ---

import { Frame, Image as ImageIcon, SwatchBook, Type } from "./design-icons";
import React, {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import { useActiveChatId } from "../../state/workspace-store";
import { useInternalFeatureActive } from "../settings/internal-features";
import { DesignPageTools, useDesignCanvasAsk } from "./design-page-tools";
import { DESIGN_CLICKED_CONTROL, designFocusedControlKeepsKey } from "./design-focused-control-keys";
import { DESIGN_PRESSED, DesignSelectionTools, designSelectionPanelShortcut, toggleDesignSelectionPanel } from "./design-selection-tools";

import {
  DESIGN_FRAME_COORDINATE_LIMIT,
  DESIGN_FRAME_MAX_SIZE,
  type DesignOperation,
} from "@zeros/design-core";
import { DESIGN_MAX_FRAMES_PER_PAGE, designFrameCopyTitle, normalizeDesignPagesSnapshot } from "@zeros/protocol/design-pages";
import { DESIGN_COPY_PLACEMENT_CAPABILITY, DESIGN_FRAMES_MOVE_LIMIT } from "@zeros/protocol/design-relocation";
import {
  DESIGN_RUNTIME_DOCUMENT_BODY_ID,
  type DesignRuntimeNodeDetails,
  type DesignRuntimeNodeGeometry,
  type DesignRuntimeTreeNode,
} from "@zeros/protocol/design-runtime";

import { designFrameRuntime, waitForDesignFrameRuntime, type DesignFrameRuntimeConnection } from "../../platform/bridge/design-frame-runtime";
import { applyDesignNodeAction, captureDesignPendingDeletion, runDesignLayersCommand, waitForDesignNodeFrames, type DesignPendingDeletion } from "./state/design-node-actions";
import {
  designFrame,
  type DesignCanvasFrameWire,
  type DesignFrameGeometryWire,
  type DesignFrameSeedWire,
} from "../../platform/git";
import { cn } from "../../shared/ui/cn";
import { getLastInputModality } from "../../shared/ui/overlay-focus";
import {
  DesignCanvasItemsLayer,
  DesignCanvasItemsLimitNotice,
  isDesignCanvasItemTool,
  type DesignCanvasItemTool,
  type DesignCanvasItemsHandle,
} from "./design-canvas-items";
import { DesignEditorLivePages } from "./design-editor-live-pages";
import { designCanvasItemsPageId, designPageItems } from "./state/design-canvas-items";
import { setDesignCanvasItemSelection, useDesignCanvasItemSelection } from "./state/design-canvas-item-selection";
import { DESIGN_CANVAS_ITEMS_CAPABILITY, type DesignCanvasLiveItem } from "@zeros/protocol/design-canvas-items";
import type { DesignLiveCapture } from "./design-canvas-live-page";

/** A captured part keeps its size on the page, within what a frame can hold. */
const LIVE_FRAME_MIN_SIZE = 40;
const LIVE_FRAME_MAX_SIZE = 4096;
import { createMenuAnchor, type MenuAnchor } from "../../shared/ui/menu-anchor";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
} from "../../shared/ui/primitives/context-menu";
import {
  IconButton,
  Tooltip,
  toast,
} from "../../shared/ui/primitives";
import { isEditableHotkeyTarget } from "../../shell/editable-target";
import { handleShortcutLetter, matchesShortcutLetter } from "../../shared/lib/shortcut-letter";
import { beginDesignClickGesture, beginDesignPointerGesture } from "./design-pointer-gesture";
import { readDesignAssetDrag } from "./design-assets";
import {
  canFillDesignContainer,
  canHugDesignContents,
  designFrameResizeRootGeometry,
  designFrameResizeRootStyles,
  designSizingMode,
  designSizingStyles,
} from "./design-auto-layout-values";
import {
  DESIGN_ARROW_CURSOR,
  DESIGN_CROSSHAIR_CURSOR,
  DESIGN_TEXT_CURSOR,
  designResizeCursor,
  designRotationCursor,
} from "./design-canvas-cursors";
import {
  DESIGN_ROTATION_CORNERS,
  type DesignRotationCorner,
  clampDesignRectPosition,
  clampDesignResizeRect,
  designAuthoredResizeAxis,
  designCanvasPointFromClient,
  designCanvasRectFromPoints,
  designWholeCanvasRect,
  designConstraintSides,
  designCssSizeAfterResize,
  designHighResolutionViewportTile,
  DESIGN_TINY_FRAME_PIXELS,
  designFrameBodyPress,
  designMarqueeScope,
  designWholeMoveDelta,
  designLocalDelta,
  designResizeHandleLayout,
  designRotatedOverlayFrame,
  designSelectionLocalDelta,
  designOriginFraction,
  designPointerRotation,
  designResizeAnchor,
  designResizeLayoutOffset,
  designResizeStyleAxes,
  designUnboundResizeHandle,
  designCenterRectViewport,
  designRevealRectViewport,
  designGestureRectUnchanged,
  designRotatedResizeOrigin,
  designRotationCornerCursorAngle,
  designLayerIsDrawn,
  designSelectionBox,
  designSelectionBoxBounds,
  designSelectionClickIntent,
  designSelectionOverlayFrame,
  designSelectionPivot,
  designViewportShowsAnyRect,
  fitDesignRects,
  resizeDesignRect,
  resizeDesignRectWithinBounds,
  snapDesignRect,
  snapDesignResizeRect,
  type DesignHighResolutionViewportTile,
  type DesignCanvasRect,
  type DesignResizeHandle,
  type DesignViewport,
} from "./design-canvas-math";
import { createDesignDragPresentation, createDesignFrameNudgeChrome, paintDesignFrameGestureChrome } from "./design-drag-presentation";
import {
  formatDesignTransform,
  parseDesignTransform,
} from "./design-effect-values";
import {
  canInsertDesignFrame,
  designDrawParentAt,
  designDrawnFrameWrapOperations,
  designFrameInsertion,
  designPointInChildCoordinateSpace,
  designTreeChildIds,
  designSizeInChildCoordinateSpace,
  designUngroupOperations,
  designWrapInFlow,
  designWrapSelectionOperations,
} from "./design-frame-insertion";
import {
  createDesignGestureLoop,
  sameDesignGestureStyles,
} from "./design-gesture-loop";
import {
  beginInlineTextCommit,
  inlineTextKeepsSelection,
  inlineTextSettleFrame,
  cancelInlineTextCommit,
  createInlineTextCommitGuard,
  finishInlineTextCommit,
} from "./design-inline-text-commit";
import {
  designFrameLayerChildren,
  designLayerChildId,
  designLayerParentId,
  designLayerPathIds,
  designLayerPeerIds,
  designLayerSiblingId,
  designLayerTopLevelSelectionIds,
  flattenDesignLayerTree,
} from "./design-layer-tree";
import { layerRowKey } from "./design-layer-panel-rows";
import { designDrawnPlace, type DesignDrawnPlace } from "./design-layout-drag";
import { startDesignLayoutDrag } from "./design-layout-drag-gesture";
import { designFramesStacked, designLayersStandFree, designStackShortcut, isDesignStackKey, type DesignStackKey } from "./design-front-and-back";
import { designLayersAreOrdered, startDesignOrderKeys, type DesignOrderKey, type DesignOrderKeys } from "./design-order-keys";
import { designSelectionHiding } from "./state/design-hide";
import { useOfferedDesignCommands } from "./state/design-offered-commands";
import { DESIGN_NO_PLACE, designGroupedPlace, rememberDesignEditGroup, type DesignGroupedEdit } from "./state/design-edit-groups";
import { designAcrossSelection, designFramesCopyGeometry } from "./design-frames-copy";
import { designBoundsOf } from "./design-selection-placement";
import { designFrameCopyGeometry, presentDesignFrameCopy, startDesignFrameCopy } from "./design-frame-copy-gesture";
import { handDesignSelectionPresentation } from "./state/design-selection-handoff";
import { measureDesignMoveAgain } from "./design-move-measurement";
import { DESIGN_REPARENT_HYSTERESIS_PIXELS, designMovementDelta, designNodeMovementStyles, designNudgeStep } from "./design-movement-geometry";
import { designSelectionFitRects, designSelectionMutationTargets, designSelectionSpansFrames, type DesignSelectionTarget } from "./design-selected-targets";
import {
  DESIGN_SPACING_DRAG_THRESHOLD,
  designConstraintGuidesApply,
  designConstraintReferenceRect,
  designConstraintReferenceGeometry,
  designGapValue,
  designLocalAxisCursor,
  designSpacingDragSample,
  designSizeBadgeText,
  type DesignGapProperty,
  type DesignSizeBadgeMode,
  designRadiusBase,
  designRadiusCornerDelta,
  designRadiusDragStyles,
  designRadiusDragValue,
  DESIGN_RADIUS_CORNERS,
  type DesignRadiusCorner,
  designRadiusHandleFits,
  designRadiusHandleInset,
} from "./design-layout-tools";
import {
  designCanvasFrameAt,
  transferDesignLayerAtRelease,
  transferDesignLayerOnCanvas,
} from "./design-layout-transfer";
import {
  designLayoutMode,
  designLayoutPlacedByParent,
  designLayoutTransform,
  preserveDesignLayoutPins,
} from "./design-layout-values";
import { canEditDesignNodeText } from "./design-node-capabilities";
import { designCreateComponentBrief } from "./design-agent-brief";
import { designComponentCandidate } from "./design-component-candidate";
import { DesignCanvasMenu, designMenuTarget, type DesignCanvasMenuLayer } from "./design-canvas-menu";
import { designKeepLookOperations } from "./design-wrap-look";
import { designSelectionStands, useDesignPalette } from "./design-palette";
import { designMainComponentOf, openDesignMainComponent } from "./state/design-main-component";
import { designCanvasStyleToolsBlocked, DesignComponentPartWriteError, designComponentIdentityLabel, designComponentInstanceIdentity, designComponentSelectionIdentity, designComponentPartHost, designComponentTextLock, designFrameComponentPresentation, designLayerDisplayName, isDesignComponentPartNodeId } from "./state/design-component-parts";
import { designDeclaredVariants, useDesignComponentVariantStore } from "./state/design-component-variants";
import { designLayersShortcut, resolveDesignSelectionShortcut } from "./design-selection-shortcuts";
import { captureDesignFrameComponentCopy } from "./state/design-component-variants";
import {
  createDesignTextMarkup,
  createDesignTextStyle,
  designNewTextTypography,
  designTextTypography,
  designTextTypographyProperties,
  createDesignTextNodeId,
  designTextInsertionPlacement,
  designTextParentNeedsPosition,
} from "./design-text-editing";
import { designClipboardFollowedFrame, designClipboardPasteAllowed, designPasteParent, matchesDesignClipboardToken, writeDesignClipboardToken } from "./design-clipboard";
import { designTextKeysHeld, holdDesignTextKeys } from "./design-text-keys";
import { guardDesignTyping } from "./design-typing-guard";
import { DesignThemeEditor } from "./design-theme-editor";
import { captureDeferredFocus } from "../../shared/ui/deferred-focus";
import { useBridgeStatus } from "../../platform/bridge/use-bridge";
import { copyToClipboard } from "../../shared/lib/clipboard";
import { useLatestCallback } from "../../shared/lib/use-latest-callback";
import { designThemeView, effectiveDesignTheme } from "./design-themes";
import { designRuntimeLayerLabel } from "./design-layer-label";
import { designTextHasGround } from "./design-text-ground";
import { useDesignWorkspaceDisclosure } from "./state/design-layer-disclosure";
import { bringDesignPanelsBack, rememberDesignPanels, useDesignCard, useDesignOnlyCanvas } from "./state/design-cards";
import {
  clearDesignLivePreview,
  designLivePreviewValue,
  publishDesignGestureLivePreview,
  publishDesignFrameGeometryLive,
  clearDesignFrameGeometryLive,
} from "./state/design-live-preview";
import { commitDesignLayoutOwnerStyles } from "./state/design-layout-owner-commit";
import {
  designLayoutToolsKey,
  publishDesignLayoutToolsLive,
  releaseDesignLayoutToolsLive,
} from "./state/design-layout-tools-live";
import { designRuntimeFrameState, useDesignRuntimeStore, waitForDesignRuntimeFrame } from "./state/design-runtime-store";
import { cancelDesignFrameIntentDwell, clearDesignFrameIntent, noteDesignFrameIntent, noteDesignPointerMoved, primeDesignFrameIntent,
  useDesignFrameIntent } from "./state/design-frame-intent";
import { readOpenedDesignFrame, useDesignFramesToRead, whileDesignFrameOpen } from "./state/design-frame-roots";
import { useDesignFrameResidency } from "./state/use-design-frame-residency";
import { designFramePreparationProblem, designFrameViews, designFramesAtPresentedGeometry, designPresentedFrame, isPreparedDesignFrame, type DesignFrameView } from "./state/design-frame-view";
import { DesignPassiveSelectionPublisher } from "./state/design-passive-selection";
import { getActiveBridge, onActiveBridgeConnected } from "../../platform/bridge/active-bridge";
import { designCutPasteSupported } from "../../platform/bridge/design-bridge";
import { isMacPlatform } from "../../platform/mac";
import { answerWaitingDesignHistory } from "./state/design-history-commands";
import { useDesignHistoryGeometryPreview, useDesignHistorySelection } from "./state/design-history-presentation";
import { useDesignFramePreparation } from "./state/use-design-frame-preparation";
import { designBackgroundWork } from "./state/design-background-work";
import { DesignShowCodeContext } from "./design-show-code";
import { designSourceTiles } from "./design-source-tiles";
import { designSourceVectorCache } from "./design-source-vector";
import { activeDesignPreviewDemand, designPreviewCovers, designPreviewDemandItems, type DesignPreviewLevel } from "./state/design-frame-previews";
import {
  useDesignFramePictured,
  useDesignFramePreviewDemand,
  useDesignPreviewOwner,
} from "./state/use-design-frame-previews";
import {
  clearDesignNodeStylePreviewTransient,
  clearDesignNodeTextPreviewTransient,
  hoverDesignNode,
  hoverDesignNodeAtLocation,
  inspectDesignNode,
  inspectDesignNodeAtLocation,
  inspectDesignPartAtLocation,
  previewDesignNodeGeometry,
  previewDesignNodeStylesTransient,
  previewDesignNodeTextTransient,
  selectDesignFrame,
  designPressIsLooking,
  selectDesignFrameBodyAtLocation,
  selectDesignNode,
  selectDesignNodeAtLocation,
  selectDesignNodes,
  designHistorySelectionShown,
  selectDesignTargets,
  selectDesignTargetsInRect,
  toggleDesignNodeSelection,
} from "./state/design-selection";
import { designHeldStateHold, releaseDesignNodeStateOn } from "./state/design-held-state";
import { createDesignSerialQueue } from "./state/design-serial-queue";
import {
  appendDesignNodeHtmlCached,
  applyDesignEditCached,
  designHistoryPainted,
  designHistoryPresses,
  designHistoryRunning,
  designSelectsWhatItMade,
  prepareDesignMovementFrame,
  settledDesignFrame,
  settledDesignRuntime,
  applyDesignTransactionCached,
  createDesignFrameAndRefresh,
  designFoundationCache,
  designFoundationKey,
  designFrameVersionHolds,
  designFrameVersionSince,
  designWorkspaceSnapshotCache,
  duplicateDesignFrameCached,
  fetchDesignFoundation,
  insertDesignAssetCached,
  renameDesignFrameAndRefresh,
  updateDesignFrameGeometryCached,
  moveDesignFramesCached,
  updateDesignNodeStylesCached,
  hasPendingDesignEdits,
  waitForPendingDesignEdits,
  subscribePendingDesignEdits,
  retireHiddenDesignFrames,
  holdDesignHistory,
} from "./state/design-workspace-cache";
import { readDesignNewText } from "./state/design-new-text";
import { useDesignWordsStore } from "./state/design-words";
import {
  designWorkspaceView,
  type DesignWorkspaceViewState,
  isCurrentDesignPageOwner,
  captureDesignPageOwner,
  useDesignWorkspaceUiStore,
  useDesignWorkspaceView,
  designSelectionUnchangedSince,
} from "./state/design-workspace-ui";
import { useDesignFoundation } from "./state/use-design-foundation";

import { DesignCanvasFrame, type DesignCanvasFrameActions } from "./design-canvas-frame";
import { publishDesignFramePlayback } from "./state/design-frame-playback";
import { designGpuRuntime, useDesignFrameColorScheme, useDesignGpuCanvas, useDesignGpuCanvasEnabled, useDesignGpuFailedFrames,
  useDesignGpuSceneFrames } from "./gpu/design-gpu-canvas";
import {
  bindDesignCanvasWheel, designCameraActions, designCameraShortcut,
  panDesignViewport, wheelDesignViewport, zoomVisibleCanvas, type DesignZoomRequest,
} from "./design-canvas-navigation";
import { createDesignGestureEnd } from "./design-gesture-end";
import { createDesignGestureFrameClock } from "./design-gesture-frame-clock";
import { useDesignSavedEditing } from "./design-saved-editing";
import {
  DesignAgentActivityChip,
  DesignAgentDraftGhosts,
  designAgentGhostLayout,
  useDesignAgentDraftFrameFiles,
  type DesignAgentRevealTarget,
} from "./design-agent-drafts";
import { DesignAgentFrameMark } from "./design-agent-mark";
import { useDesignAgentDrafts } from "./state/design-agent-drafts";
import { EmptyState } from "../../shared/ui/layout/empty-state";
import { errorMessage } from "./design-workspace-error";
import {
  designSelectionParentId,
  designStructureModifierPressed,
  designStructureOutlineShown,
} from "./design-layer-structure";
import { DesignLayerStructureOverlay, DesignStructureOutline } from "./design-layer-structure-overlay";
import { DESIGN_CANVAS_CHIP_CLS } from "./design-canvas-chip";
import {
  DESIGN_RESIZE_HANDLES,
  DesignConstraintGuides,
  DesignMeasureOverlay,
  DesignOriginAnchors,
  DesignOriginHandle,
  DesignOverlayGeometrySync,
  DesignResizeHandles,
  DesignRotationHandles,
  DesignSelectionMeasurements,
  designGesturePixelBase,
  designOriginStyles,
  designPixelValue,
  designRotationReadoutStyle,
  designSelectionOverlayStyle,
  designStrokeWidth,
  frameGeometry,
  paintDesignConstraintGuides,
  paintDesignFrameGeometryPreview,
  paintDesignInlineGapHandles,
  paintDesignInlinePaddingGeometry,
  paintDesignLabelText,
  paintDesignNodeOverlayGeometry,
  paintFrameGeometry,
  type DesignInlineSpacingControl,
  type DesignPaintedChild,
  type DesignPaintedNode,
} from "./design-workspace-overlays";
import {
  type DesignCanvasProps,
} from "./design-workspace-types";
import { designBoundSizeAxes, designDeleteBoundControls, designKeyboardResizeStyles, designSelectableLayerTree, designWithoutBoundStyles, rememberDesignRuntimeBindings } from "./state/design-component-bindings";
import { DesignBoundDeleteDialog, useDesignBoundDelete } from "./design-bound-delete-dialog";

type DesignCanvasHoverSample = {
  workspaceId: string;
  folder: string;
  frame: DesignCanvasFrameWire;
  x: number;
  y: number;
  deepest: boolean;
};
type GroupSelection = { frame: DesignCanvasFrameWire; view: ReturnType<typeof designWorkspaceView> };
type PendingGroup = {
  frame: DesignCanvasFrameWire;
  nodeId: string;
  ownsSelection(): boolean;
  ready: Promise<GroupSelection | null>;
};

type FrameGestureMode = "move" | DesignResizeHandle;
type FrameGeometryPreview = {
  geometry: DesignFrameGeometryWire;
  settled: boolean;
  commit?: Promise<DesignCanvasFrameWire | undefined>;
};
type DesignCanvasTool = "select" | "hand" | "frame" | "rectangle" | "text" | DesignCanvasItemTool;

/** Both copy paths say the same thing; one toast id keeps a double attempt to one toast. */
const DESIGN_COPY_PREPARING = "This frame is still loading. Copy it again when it’s ready.";
const DESIGN_RADIUS_CURSOR = designResizeCursor(45);
const DESIGN_RADIUS_NESW_CURSOR = designResizeCursor(135);

const DESIGN_HAND_KEEPS_CLICK = [
  "[data-design-canvas-tools-rail]",
  "[data-design-canvas-ask]",
  "[data-design-selection-tools]",
  "[data-design-agent-activity]",
  "[data-design-canvas-item-kind=\"live\"] button",
  "[role=\"menu\"]",
  "[role=\"dialog\"]",
].join(", ");

function designToolCursor(tool: DesignCanvasTool): string {
  if (tool === "select") return DESIGN_ARROW_CURSOR;
  return tool === "text" ? DESIGN_TEXT_CURSOR : DESIGN_CROSSHAIR_CURSOR;
}

interface CanvasHitStackMenu {
  frame: DesignCanvasFrameWire;
  workspaceId: string;
  anchor: MenuAnchor;
  layers: Array<{ oid: string; name: string; tag: string } & DesignCanvasMenuLayer>;
}
const MIN_FRAME_WIDTH = 1;
const MIN_FRAME_HEIGHT = 1;
/** How long a dragged frame rests over another before that one goes live. */
const DESIGN_NEST_DWELL_MS = 300;
/** A scroll or pinch has ended after this much time without input. */
const WHEEL_PAUSE_MS = 80;
/** Chromium stops re-rasterizing magnified iframe textures at device fidelity
 * around 600% on Retina displays; viewport tiles take over from there. */
const HIGH_RESOLUTION_ZOOM_THRESHOLD = 6;
const MAX_HIGH_RESOLUTION_TILES = 2;
/** Extra rasterized margin keeps small settled pans inside the previous tile
 * instead of revealing compositor-magnified iframe pixels at the edges. */
const HIGH_RESOLUTION_TILE_OVERSCAN = 96;
const EMPTY_DESIGN_TREE: readonly DesignRuntimeTreeNode[] = Object.freeze([]);
const EMPTY_NODE_DETAILS: readonly DesignRuntimeNodeDetails[] = Object.freeze(
  [],
);
const EMPTY_COMPONENT_VARIANTS: Record<string, string> = Object.freeze({});
export const EMPTY_NODE_IDS: readonly string[] = Object.freeze([]);
/** The canvas runs 12 documents at most, and the rest is for what is on screen. */
const MAX_ACROSS_FILES = 8;
/** How long a layer drawn in a frame waits for that frame's page. */
const DRAWN_IN_FRAME_READY_MS = 10_000;
const EMPTY_SELECTED_TARGETS: ReturnType<typeof designWorkspaceView>["selectedTargets"] = Object.freeze([]);
/** The origin marker keeps a constant screen size, so on a selection only a few
 * marker-widths across it stops reading as a pivot and starts covering the
 * element. Below six times its own hit box — roughly 108 screen pixels, or a
 * 48×30 element under ~2.5× zoom — the marker is not drawn at all, and zooming
 * out far enough always retires it. */
const DESIGN_ORIGIN_HANDLE_MINIMUM = 108;
/** Snap distance, in screen pixels, from a dragged origin to a box anchor. */
const DESIGN_ORIGIN_SNAP_DISTANCE = 6;

type DesignSizeBadgeModes = {
  x?: DesignSizeBadgeMode;
  y?: DesignSizeBadgeMode;
};

/** Sizing intent after each dimension of the selection badge. Older runtimes
 * without layout metadata show plain numbers rather than a guessed mode. */
function designSizeBadgeModes(
  details: DesignRuntimeNodeDetails,
): DesignSizeBadgeModes | undefined {
  if (!details.layout) return undefined;
  const mode = (axis: "x" | "y") => {
    const resolved = designSizingMode(details, axis);
    return resolved === "hug" || resolved === "fill" ? resolved : undefined;
  };
  const x = mode("x");
  const y = mode("y");
  return x || y ? { x, y } : undefined;
}

/** A canvas frame hugs only where its root explicitly sizes to content. */
function designFrameSizeModeValues(
  root: DesignRuntimeNodeDetails | null,
): DesignSizeBadgeModes | undefined {
  if (!root?.layout) return undefined;
  const hug = (value: string | undefined) =>
    ["max-content", "min-content", "fit-content"].includes(value ?? "")
      ? ("hug" as const)
      : undefined;
  const x = hug(root.layout.widthValue);
  const y = hug(root.layout.heightValue);
  return x || y ? { x, y } : undefined;
}

function designFrameSizeModes(
  root: DesignRuntimeNodeDetails | null,
): string | null {
  const modes = designFrameSizeModeValues(root);
  return modes ? `${modes.x ?? "fixed"},${modes.y ?? "fixed"}` : null;
}

const frameRootPreviewQueue = createDesignSerialQueue();
const NO_SELECTED_TARGETS: readonly DesignSelectionTarget[] = [];

const tellNudgeFailure = (workspaceId: string, description: string) =>
  toast.error("Couldn’t move the selection", { id: `design-nudge:${workspaceId}`, description });

const tellMixedMove = () => toast.error("Move frames or layers, not both", {
  description: "Select only frames, or layers in one frame, to move them together. Nothing was moved.",
});

const readDesignLayers = async (runtime: DesignFrameRuntimeConnection, nodeIds: readonly string[]) =>
  (await Promise.all(nodeIds.map((nodeId) => runtime.getNodeDetails(nodeId)))).flatMap((node) => node ?? []);

/** What a wrap needs besides, so that its layers keep the look the rules of
 * their parent give them. */
async function keptLookOf(
  wrap: readonly DesignOperation[], wrapperId: string, siblings: readonly DesignRuntimeNodeDetails[],
  { workspaceId, frame, runtime }: { workspaceId: string; frame: DesignCanvasFrameWire; runtime: DesignFrameRuntimeConnection },
): Promise<DesignOperation[]> {
  const { source, sourceVersion } = await designFrame(workspaceId, frame.file, 0);
  if (sourceVersion !== frame.sourceVersion) throw new Error("The frame changed. Try again.");
  return designKeepLookOperations(source, wrap, wrapperId, siblings, (nodeId) => runtime.getNodeDetails(nodeId));
}

function blocksDesignCanvasDoubleClick(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const control = target.closest("[data-design-controls]");
  // Spacing zones and the radius dot cover the selected layer's content, so a
  // double-click on them still enters it.
  return Boolean(
    control &&
      control.closest("[data-design-inline-spacing]") === null &&
      !control.hasAttribute("data-design-radius-handle"),
  );
}

const DESIGN_SURFACE_SELECTOR = "[data-design-workspace-surface]";
const DESIGN_FOCUS_OWNER_SELECTOR =
  `${DESIGN_SURFACE_SELECTOR}, [data-design-popover]`;

/** Words that no field holds any more can still be copied, until the message
 * is closed. */
function handOutText(title: string, edit: InlineTextEdit, draft: string, description?: string): void {
  toast.error(title, { description, duration: Infinity, action: { label: "Copy your words", onClick: () => copyToClipboard(inlineTextLetters(edit, draft)) } });
}

export const DesignCanvas = React.memo(function DesignCanvas({
  workspaceId,
  folder,
  snapshot,
  loading,
  error,
  refresh,
  active,
  allowPassiveSelection,
  canvasBackground,
  onDeleteFrame,
  zoomActionsRef,
  headerActions = null,
  onOpenFile,
  onAskAgent,
  onOpenDesignSystem,
}: DesignCanvasProps) {
  const view = useDesignWorkspaceView(workspaceId);
  const canvasDirectoryId = snapshot?.directoryId ?? view.directoryId;
  const canvasPageOwner = useMemo(() => workspaceId ? { workspaceId, directoryId: canvasDirectoryId, pageId: view.activePageId, revision: view.ownerRevision ?? 0 } : undefined,
    [workspaceId, canvasDirectoryId, view.activePageId, view.ownerRevision]);
  const canvasDocumentOwner = `${workspaceId ?? ""}\0${canvasDirectoryId ?? ""}\0${view.activePageId ?? ""}`;
  const canvasDocumentOwnerRef = useRef(canvasDocumentOwner);
  canvasDocumentOwnerRef.current = canvasDocumentOwner;
  const canvasFolderRef = useRef(folder);
  canvasFolderRef.current = folder;
  const setActiveTheme = useDesignWorkspaceUiStore(
    (state) => state.setActiveTheme,
  );
  const setViewport = useDesignWorkspaceUiStore((state) => state.setViewport);
  // Frames show the chosen theme, else the named default theme (whose id
  // style sources may map); a directory without names keeps plain Base.
  const baseThemeId = useMemo(
    () => designThemeView(snapshot?.themes).baseId,
    [snapshot?.themes],
  );
  const frameTheme = effectiveDesignTheme(view.activeTheme, baseThemeId);
  // Undo and Redo show a frame's earlier place at once, before the engine
  // confirms it. Painting and hit testing read that presentation; every
  // write still checks the confirmed catalog.
  const historyGeometry = useDesignHistoryGeometryPreview(workspaceId ?? "");
  // Undo of a frame change also shows the frame it selects at once; this
  // paints frame chrome only. Gestures and writes keep the confirmed view.
  const historySelection = useDesignHistorySelection(active ? workspaceId : null);
  const componentVariants = useDesignComponentVariantStore((state) =>
    workspaceId
      ? state.byWorkspace[workspaceId]?.frames ?? EMPTY_COMPONENT_VARIANTS
      : EMPTY_COMPONENT_VARIANTS,
  );
  const paintedSelectedTargets = historySelection?.selectedTargets ?? view.selectedTargets;
  const confirmedFrameViews = designFrameViews(snapshot);
  const frameViews = useMemo(
    () => designFramesAtPresentedGeometry(confirmedFrameViews, active ? historyGeometry?.frames : null),
    [active, confirmedFrameViews, historyGeometry],
  );
  const frameViewsRef = useRef(frameViews);
  frameViewsRef.current = frameViews;
  const preparedFrames = useMemo(() => frameViews.filter(isPreparedDesignFrame), [frameViews]);
  const selectedDescription = view.selectedFrame === null ? frameViews[0] : frameViews.find((frame) => frame.file === view.selectedFrame);
  const selectedFrame = selectedDescription && isPreparedDesignFrame(selectedDescription) ? selectedDescription : null;
  const canvasFoundation = useDesignFoundation(
    workspaceId,
    selectedFrame?.file,
    selectedFrame?.sourceVersion,
    active && Boolean(selectedFrame),
  );
  const selectedNodeDetails = useDesignRuntimeStore((state) => {
    if (!workspaceId || !selectedFrame || !view.selectedNodeId) return null;
    return (
      state.byWorkspace[workspaceId]?.frames[selectedFrame.file]?.detailsByNode[
        view.selectedNodeId
      ] ?? null
    );
  });
  const recentType = useRef<{ owner: string; styles: Record<string, string> } | null>(null);
  useEffect(() => {
    if (active && selectedNodeDetails && canEditDesignNodeText(selectedNodeDetails) &&
      selectedNodeDetails.authoredStyleProperties?.some(key => /^(font|letter-spacing|line-height)/.test(key))) {
      recentType.current = { owner: canvasDocumentOwner, styles: designTextTypography(selectedNodeDetails.styles) };
    }
  }, [active, canvasDocumentOwner, selectedNodeDetails]);
  // A selected canvas frame edits its root: the seeded frame root element or
  // the document body. This is the same target the inspector resolves.
  const selectedFrameRootDetails = useDesignRuntimeStore((state) => {
    if (!workspaceId || !selectedFrame) return null;
    const root =
      state.byWorkspace[workspaceId]?.frames[selectedFrame.file]?.snapshot
        ?.frame ?? null;
    return root?.oid ? root : null;
  });
  const frameLayoutOwnerDetails =
    view.frameSelected && !view.selectedNodeId
      ? selectedFrameRootDetails
      : null;
  // A frame-root instance is its frame's root layer, named before its
  // readback arrives.
  const frameRootNodeId = selectedFrame?.componentIdentity?.kind === "instance"
    ? selectedFrame.componentIdentity.nodeId
    : frameLayoutOwnerDetails?.oid ?? null;
  const componentStyleTarget = designCanvasStyleToolsBlocked(selectedFrame,
    view.selectedNodeIds.length ? view.selectedNodeIds : [view.selectedNodeId ?? (view.frameSelected ? frameRootNodeId : null)]);
  /** The one auto-layout owner whose padding and gaps the canvas edits: a
   * single selected layer, or the selected frame's root. A multi-selection
   * has none — editing its primary alone would surprise — and nor does an
   * instance host or part, whose padding and gaps are its main's. */
  const layoutOwnerDetails =
    view.selectedNodeIds.length > 1 || componentStyleTarget
      ? null
      : (selectedNodeDetails ?? frameLayoutOwnerDetails);
  const layoutOwnerId = layoutOwnerDetails?.oid ?? null;
  // Cancels whichever direct-DOM pointer gesture owns global listeners.
  const gestureCancelRef = useRef<(() => void) | null>(null);
  const selectedNodeDetailsList = useDesignRuntimeStore(
    useShallow((state) => {
      if (!workspaceId || !selectedFrame || view.selectedNodeIds.length === 0) {
        return EMPTY_NODE_DETAILS;
      }
      const detailsByNode =
        state.byWorkspace[workspaceId]?.frames[selectedFrame.file]
          ?.detailsByNode;
      if (!detailsByNode) return EMPTY_NODE_DETAILS;
      return view.selectedNodeIds.flatMap((nodeId) => {
        const details = detailsByNode[nodeId];
        return details ? [details] : [];
      });
    }),
  );
  // Only the secondary targets' own readbacks: hover reads, screenshots and
  // other frames' snapshots must not re-render the whole canvas.
  const secondaryTargetDetails = useDesignRuntimeStore(useShallow((state) => {
    const frames = workspaceId ? state.byWorkspace[workspaceId]?.frames : undefined;
    const details: Record<string, DesignRuntimeNodeDetails> = {};
    if (!frames) return details;
    for (const target of view.selectedTargets) {
      if (!target.nodeId) continue;
      const value = frames[target.frame]?.detailsByNode[target.nodeId];
      if (value) details[`${target.frame}\u0000${target.nodeId}`] = value;
    }
    return details;
  }));
  const selectedRuntimeTree = useDesignRuntimeStore((state) => {
    if (!workspaceId || !selectedFrame) return EMPTY_DESIGN_TREE;
    return (
      state.byWorkspace[workspaceId]?.frames[selectedFrame.file]?.snapshot
        ?.tree ?? EMPTY_DESIGN_TREE
    );
  });
  const selectedFrameHasFlow = useMemo(() => {
    const hasFlow = (nodes: readonly DesignRuntimeTreeNode[]): boolean =>
      nodes.some(
        (node) =>
          ["flex", "inline-flex", "grid", "inline-grid"].includes(
            node.display ?? "",
          ) || hasFlow(node.children),
      );
    return hasFlow(selectedRuntimeTree);
  }, [selectedRuntimeTree]);
  const selectedRuntimeRevision = useDesignRuntimeStore((state) => {
    if (!workspaceId || !selectedFrame) return 0;
    return (
      state.byWorkspace[workspaceId]?.frames[selectedFrame.file]?.snapshot
        ?.revision ?? 0
    );
  });
  const selectedFrameRootId = useDesignRuntimeStore((state) =>
    workspaceId && selectedFrame
      ? state.byWorkspace[workspaceId]?.frames[selectedFrame.file]?.snapshot
          ?.frame.oid
      : undefined,
  );
  const selectedNavigationTree = useMemo(
    () => designSelectableLayerTree(designFrameLayerChildren(selectedRuntimeTree, selectedFrameRootId), selectedFrame),
    [selectedRuntimeTree, selectedFrameRootId, selectedFrame],
  );
  const selectedParentId = useMemo(
    () =>
      view.selectedNodeId
        ? designLayerParentId(selectedRuntimeTree, view.selectedNodeId)
        : null,
    [selectedRuntimeTree, view.selectedNodeId],
  );
  // The dotted parent a selection shows needs every selected layer to share
  // it; guides and measurements still anchor on the primary layer's parent.
  const selectionParentId = useMemo(
    () =>
      selectedFrame
        ? designSelectionParentId(selectedRuntimeTree, view.selectedTargets, selectedFrame.file, view.selectedNodeId ?? null)
        : null,
    [selectedFrame, selectedRuntimeTree, view.selectedNodeId, view.selectedTargets],
  );
  const parentOutlineSelectionOwner = `${selectedFrame?.file ?? ""}\u0000${selectedParentId ?? ""}`;
  const parentOutlineOwner = `${parentOutlineSelectionOwner}\u0000${selectedFrame?.sourceVersion ?? ""}`;
  const [parentOutlineState, setParentOutlineState] = useState<{
    owner: string;
    selectionOwner: string;
    details: DesignRuntimeNodeDetails | null;
  }>({ owner: "", selectionOwner: "", details: null });
  const parentOutlineDetails =
    parentOutlineState.selectionOwner === parentOutlineSelectionOwner
      ? parentOutlineState.details
      : null;
  const selectedPeerIds = useMemo(
    () =>
      view.selectedNodeId
        ? designLayerPeerIds(selectedRuntimeTree, view.selectedNodeId)
        : [],
    [selectedRuntimeTree, view.selectedNodeId],
  );
  const peerGeometrySelectionOwner = `${selectedFrame?.file ?? ""}\u0000${view.selectedNodeId ?? ""}\u0000${selectedPeerIds.join("\u0001")}`;
  const peerGeometryOwner = `${peerGeometrySelectionOwner}\u0000${selectedFrame?.sourceVersion ?? ""}`;
  const [peerGeometryState, setPeerGeometryState] = useState<{
    owner: string;
    selectionOwner: string;
    details: readonly DesignRuntimeNodeGeometry[];
  }>({ owner: "", selectionOwner: "", details: [] });
  const peerGeometryDetails =
    peerGeometryState.selectionOwner === peerGeometrySelectionOwner
      ? peerGeometryState.details
      : EMPTY_NODE_DETAILS;
  const childGeometrySelectionOwner = `${selectedFrame?.file ?? ""}\u0000${layoutOwnerId ?? ""}\u0000${frameTheme ?? ""}`;
  const childGeometryOwner = `${childGeometrySelectionOwner}\u0000${selectedFrame?.sourceVersion ?? ""}`;
  const [childGeometryState, setChildGeometryState] = useState<{
    owner: string;
    selectionOwner: string;
    details: readonly DesignPaintedChild[];
  }>({ owner: "", selectionOwner: "", details: [] });
  const childGeometryDetails =
    childGeometryState.selectionOwner === childGeometrySelectionOwner
      ? childGeometryState.details
      : EMPTY_NODE_DETAILS;

  useEffect(() => {
    if (!active || !workspaceId || !selectedFrame || !selectedParentId) {
      return;
    }
    let cancelled = false;
    const owner = parentOutlineOwner;
    void inspectDesignNode({
      workspaceId,
      frame: selectedFrame,
      nodeId: selectedParentId,
    })
      .then((details) => {
        if (!cancelled) {
          setParentOutlineState({
            owner,
            selectionOwner: parentOutlineSelectionOwner,
            details,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setParentOutlineState({
            owner,
            selectionOwner: parentOutlineSelectionOwner,
            details: null,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    active,
    parentOutlineOwner,
    parentOutlineSelectionOwner,
    selectedFrame,
    selectedParentId,
    workspaceId,
  ]);

  // One aggregate runtime read supplies the selected layout container's direct
  // child boxes. This avoids a per-layer waterfall and lets gap hit targets sit
  // in actual rendered spaces, including wrapped rows and grid columns.
  useEffect(() => {
    const display = layoutOwnerDetails?.styles.display;
    if (
      !active ||
      !workspaceId ||
      !selectedFrame ||
      !layoutOwnerId ||
      !layoutOwnerDetails ||
      !["flex", "inline-flex", "grid", "inline-grid"].includes(display ?? "")
    ) {
      return;
    }
    let cancelled = false;
    const owner = childGeometryOwner;
    // A metadata refresh can read the runtime while a gesture is previewing.
    // Its child boxes are provisional even if the reply arrives after Escape.
    // Keep the confirmed baseline; the gesture owns its own live measurement.
    const provisional = gestureCancelRef.current !== null;
    void previewDesignNodeGeometry({
      workspaceId,
      frame: selectedFrame,
      nodeId: layoutOwnerId,
      children: true,
    })
      .then((geometry) => {
        if (cancelled || provisional || gestureCancelRef.current) return;
        setChildGeometryState({
          owner,
          selectionOwner: childGeometrySelectionOwner,
          details: geometry.children,
        });
      })
      .catch(() => {
        if (!cancelled && !provisional && !gestureCancelRef.current) {
          setChildGeometryState({
            owner,
            selectionOwner: childGeometrySelectionOwner,
            details: [],
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    active,
    childGeometryOwner,
    childGeometrySelectionOwner,
    layoutOwnerDetails,
    layoutOwnerId,
    selectedFrame,
    selectedRuntimeRevision,
    workspaceId,
  ]);

  // Sibling geometry powers snapping and Option-distance feedback. Reads are
  // parallel, generation-owned, and bounded so deeply generated documents do
  // not turn one selection into an unbounded runtime request burst.
  useEffect(() => {
    if (
      !active ||
      !workspaceId ||
      !selectedFrame ||
      !view.selectedNodeId ||
      selectedPeerIds.length === 0
    ) {
      return;
    }
    let cancelled = false;
    const owner = peerGeometryOwner;
    const ids = selectedPeerIds.slice(0, 64);
    void Promise.all(
      ids.map((nodeId) =>
        previewDesignNodeGeometry({
          workspaceId,
          frame: selectedFrame,
          nodeId,
        }).catch(() => null),
      ),
    ).then((geometries) => {
      if (cancelled) return;
      setPeerGeometryState({
        owner,
        selectionOwner: peerGeometrySelectionOwner,
        details: geometries.filter(
          (candidate): candidate is DesignRuntimeNodeGeometry =>
            Boolean(
              candidate &&
              candidate.rect.width > 0 &&
              candidate.rect.height > 0,
            ),
        ),
      });
    });
    return () => {
      cancelled = true;
    };
  }, [
    active,
    peerGeometryOwner,
    peerGeometrySelectionOwner,
    selectedFrame,
    selectedPeerIds,
    view.selectedNodeId,
    workspaceId,
  ]);

  // Imported style sources can define themes that tokens.css does not.
  const availableThemes = useMemo(
    () =>
      new Set([
        ...(snapshot?.tokens.flatMap((token) => Object.keys(token.themeValues)) ??
          []),
        ...(snapshot?.styleSources?.flatMap((source) => source.themes) ?? []),
      ]),
    [snapshot?.styleSources, snapshot?.tokens],
  );

  const themeView = useMemo(
    () => designThemeView(snapshot?.themes, [...availableThemes]),
    [availableThemes, snapshot?.themes],
  );

  useEffect(() => {
    if (!workspaceId || !snapshot || !view.activeTheme) return;
    // Validate against the picker catalog, including themes without token
    // overrides. The default theme is shown by choosing none.
    if (themeView.others.includes(view.activeTheme)) return;
    setActiveTheme(workspaceId, null);
  }, [
    themeView,
    setActiveTheme,
    snapshot,
    view.activeTheme,
    workspaceId,
  ]);

  // DOM owner for viewport bounds, focus scoping, and pointer-relative zoom.
  const viewportRef = useRef<HTMLDivElement | null>(null);
  // Direct transform target keeps panning gesture paints out of React.
  const worldRef = useRef<HTMLDivElement | null>(null);
  const frameGeometryPreviewsRef = useRef(new Map<string, FrameGeometryPreview>());
  const frameElementsRef = useRef(new Map<string, HTMLElement>());
  const frameElementOf = useCallback((file: string) => frameElementsRef.current.get(file), []);
  const marqueeRef = useRef<HTMLDivElement | null>(null);
  const creationDraftRef = useRef<HTMLDivElement | null>(null);
  const verticalGuideRef = useRef<HTMLDivElement | null>(null);
  const horizontalGuideRef = useRef<HTMLDivElement | null>(null);
  // Space state is mirrored in a ref so pointer handlers read the current key.
  const spacePressedRef = useRef(false);
  /** The Hand tool pans with the primary button, as a held Space does. */
  const handToolRef = useRef(false);
  /** A captured spacing edit freezes the camera: its coordinate system and
   * feedback must not move under the pointer mid-drag. */
  const spacingGestureRef = useRef(false);
  const panGestureRef = useRef(false);
  // Drives the grab cursor without publishing transient state globally.
  const [spacePressed, setSpacePressed] = useState(false);
  // Option/Alt reveals exact sibling spacing without permanently cluttering
  // the selection overlay.
  const [measurePressed, setMeasurePressed] = useState(false);
  // Every pointer and key event carries the live modifier, so the overlay is
  // driven from that fact rather than from one keydown that focus could have
  // swallowed. The ref keeps pointer movement off React's render path.
  const measurePressedRef = useRef(false);
  const syncMeasureModifier = useCallback((pressed: boolean) => {
    // Option also copies, and resizes from the center: a held gesture moves
    // what these distances were measured from.
    const next = pressed && gestureCancelRef.current === null;
    if (measurePressedRef.current === next) return;
    measurePressedRef.current = next;
    setMeasurePressed(next);
  }, []);
  // ⌘/Ctrl reveals the hovered layer's structure: its parent and children
  // dotted. A held gesture owns the pointer, so it never shows mid-drag.
  const [structurePressed, setStructurePressed] = useState(false);
  const structurePressedRef = useRef(false);
  const syncStructureModifier = useCallback((pressed: boolean) => {
    const next = pressed && gestureCancelRef.current === null;
    if (structurePressedRef.current === next) return;
    structurePressedRef.current = next;
    setStructurePressed(next);
  }, []);
  // Current viewport pixels drive the bounded live-iframe window.
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  // Disables duplicate frame-create mutations while the exact request runs.
  const [creatingFrame, setCreatingFrame] = useState(false);
  const creatingFrameRef = useRef(false);
  // Owns the one inline rename editor; the filename remains stable.
  const [renamingFrame, setRenamingFrame] = useState<string | null>(null);
  // Keeps the draft isolated from the authoritative frame title.
  const [renameDraft, setRenameDraft] = useState("");
  // One explicit playback session; it never survives an owner, source or
  // editing-intent change. A token also fences late iframe stop/error replies.
  const [playbackSession, setPlaybackSession] = useState<{
    id: string;
    owner: string;
    file: string;
    sourceVersion: string;
    selectionEvent: number | undefined;
  } | null>(null);
  // Tool choice is interaction-local; only semantic frame/node selection is durable.
  const [activeTool, setActiveTool] = useState<DesignCanvasTool>("select");
  const activeToolRef = useRef<DesignCanvasTool>("select");
  activeToolRef.current = activeTool;
  const activateTool = useCallback((tool: DesignCanvasTool) => {
    setPlaybackSession(null);
    activeToolRef.current = tool;
    handToolRef.current = tool === "hand";
    setActiveTool(tool);
  }, []);
  // Item painting may follow history's page, but mutation ownership stays on
  // the confirmed page above. Item history is read-only until authority returns.
  const itemsPageId = designCanvasItemsPageId(view.activePageId, historySelection);
  const itemsPage = snapshot?.pages?.find((page) => page.id === itemsPageId) ??
    (snapshot?.pages?.length === 1 ? snapshot.pages[0] : undefined);
  const pageItems = designPageItems(itemsPage);
  const itemsHistoryPreview = historySelection?.selectedItemId !== undefined;
  const itemsWritable = !!workspaceId && !!folder &&
    getActiveBridge()?.supportsEngineCapability?.(DESIGN_CANVAS_ITEMS_CAPABILITY, workspaceId) === true;
  const itemsUnavailable = itemsWritable ? null
    : !workspaceId || !folder ? "Open a Design folder first"
    : getActiveBridge()?.status === "connected" ? "Needs a newer version of Zeros"
    : "Waiting for Zeros to reconnect";
  const itemsLayerRef = useRef<DesignCanvasItemsHandle | null>(null);
  const confirmedSelectedItemId = useDesignCanvasItemSelection(canvasDocumentOwner);
  const selectedItemId = itemsHistoryPreview ? historySelection.selectedItemId ?? null : confirmedSelectedItemId;
  // The theme matrix is a persistent non-modal tool window launched from the
  // Design toolbar, so it may coexist with canvas and inspector work.
  const newDesignTab = useInternalFeatureActive("newDesignTab");
  const onlyCanvas = useDesignOnlyCanvas(newDesignTab ? workspaceId : null);
  const [themeEditorOpen, setThemeEditorOpen] = useState(false);
  const themeEditorTriggerRef = useRef<HTMLButtonElement | null>(null);
  // The editor opens from the corner, which only the canvas leaves out.
  useEffect(() => { if (themeEditorOpen && workspaceId) bringDesignPanelsBack(workspaceId); }, [themeEditorOpen, workspaceId]);
  useEffect(() => { if (onlyCanvas) setThemeEditorOpen(false); }, [onlyCanvas]);
  const setThemeEditorOpenWithFocus = useCallback(
    (open: boolean) => {
      // Radix Slot may own the outer Tooltip ref; use the scoped hook too.
      const trigger = themeEditorTriggerRef.current ??
        viewportRef.current?.closest("[data-design-workspace-surface]")
          ?.querySelector<HTMLButtonElement>("[data-design-theme-trigger]") ?? viewportRef.current;
      const mayRestoreFocus = captureDeferredFocus(trigger);
      setThemeEditorOpen(open);
      if (open) return;
      // Controlled dialogs have no Radix DialogTrigger to restore. Wait until
      // FocusScope has unmounted, then return keyboard users to the canvas tool.
      window.requestAnimationFrame(() => {
        if (mayRestoreFocus()) trigger?.focus({ preventScroll: true });
      });
    },
    [],
  );
  const changeActiveTheme = useCallback(
    (theme: string | null) => {
      if (workspaceId) setActiveTheme(workspaceId, theme);
    },
    [setActiveTheme, workspaceId],
  );
  const [hitStackMenu, setHitStackMenu] = useState<CanvasHitStackMenu | null>(
    null,
  );
  const hitStackGenerationRef = useRef(0);
  useEffect(() => {
    hitStackGenerationRef.current += 1;
    setHitStackMenu(null);
  }, [workspaceId, active, view.activePageId]);
  const frameActionIntentRef = useRef(0);
  const acrossCopyIntentRef = useRef(0);
  /** Copies of several frames that are still being saved. */
  const acrossCopyRef = useRef<{ owner: ReturnType<typeof captureDesignPageOwner>; selectionEvent: number | undefined; selecting: Promise<boolean> } | null>(null);
  const deleteAcrossFramesRef = useRef<() => boolean>(() => false);
  const frameActionPendingRef = useRef(0);
  const pendingFrameCopyRef = useRef<{
    owner: ReturnType<typeof captureDesignPageOwner>;
    selectionEvent: number | undefined;
    frame: string;
    result: Promise<DesignCanvasFrameWire | null>;
  } | null>(null);
  /** Until each save settles, the copy reserves its position and title on its page. */
  const pendingFrameCopySlotsRef = useRef(new Map<number, { pageId: string | undefined; title: string; x: number; y: number; width: number; height: number }>());
  const [selectionOverlaySuppressed, setSelectionOverlaySuppressed] =
    useState(false);
  const [changingOrder, setChangingOrder] = useState(false);
  const nudgeGestureRef = useRef<
    | (({
        mode: "move";
        frame: DesignCanvasFrameWire;
        selectionKey: string;
        nodes: Array<{
          nodeId: string;
          details: DesignRuntimeNodeDetails;
        }>;
        dx: number;
        dy: number;
      }
    | {
        // Canvas geometry only; `frame` is the primary selected frame.
        mode: "frames";
        frame: DesignCanvasFrameWire;
        selectionKey: string;
        members: Array<{
          file: string;
          key: string;
          start: DesignFrameGeometryWire;
          element: HTMLElement | null;
          preview: FrameGeometryPreview;
        }>;
        dx: number;
        dy: number;
        /** To the front or the back: heights instead of a distance. */
        stacked: boolean;
      }
    | {
        mode: "resize";
        details: DesignRuntimeNodeDetails;
        frame: DesignCanvasFrameWire;
        nodeId: string;
        width: number;
        height: number;
        dw: number;
        dh: number;
      }
    | {
        mode: "order";
        frame: DesignCanvasFrameWire;
        selectionKey: string;
        order: DesignOrderKeys;
      }) & {
        owner: ReturnType<typeof captureDesignPageOwner>;
        selectionEvent: number | undefined;
        lifetime: number;
        canvasLifetime: number;
        retired: boolean;
        runtime: ReturnType<typeof designFrameRuntime>;
        runtimeRevision: number | undefined;
        theme: string | null;
        pending?: Promise<unknown>;
      })
    | null
  >(null);
  const nudgeLifetimeRef = useRef(0);
  const [frameNudgeChrome] = useState(createDesignFrameNudgeChrome);
  useEffect(() => frameNudgeChrome.release, [frameNudgeChrome]);
  const { session: savedEditingSession, state: savedEditingState, nativePixels } = useDesignSavedEditing();
  const canvasLifetimeRef = useRef(0);
  // Copy pixels shown while their save is pending belong to this canvas
  // lifetime; a page, directory or owner change retires them at once.
  const provisionalCopiesRef = useRef(new Set<() => void>());
  const nudgeCommitRef = useRef<Promise<void> | null>(null);
  const [nudgeCommitVersion, setNudgeCommitVersion] = useState(0);
  const queuedNudgeRef = useRef<{
    owner: ReturnType<typeof captureDesignPageOwner>;
    frame: string;
    selectionEvent: number | undefined;
    lifetime: number;
    theme: string | null;
    sourceVersion?: string;
    /** Canvas frames: geometry only, no live document needed. */
    frames: boolean;
    dx: number;
    dy: number;
    dw: number;
    dh: number;
    /** The arrows behind the distance, for layers that change places. */
    keys: (DesignOrderKey | DesignStackKey)[];
    released: boolean;
    /** Pressed while the arrow still waits for a save: they come after it. */
    then?: KeyboardEvent[];
    /** The copies it is about are selected once they are saved. */
    follows?: object;
  } | null>(null);
  /** Those keys, while the arrow or the drag before them is being saved. */
  const keysAfterArrowRef = useRef<KeyboardEvent[]>([]);
  const followedCopyRef = useRef<{ selectionEvent: number | undefined } | null>(null);
  // Inline text drafts are ephemeral and remain owned by their exact source key.
  const [inlineTextEdit, setInlineTextEdit] = useState<InlineTextEdit | null>(
    null,
  );
  const typing = newDesignTab && !!inlineTextEdit;
  const workspaceDrafts = useDesignAgentDrafts(workspaceId);
  const blankPage = Boolean(snapshot) && frameViews.length === 0 && pageItems.length === 0 &&
    !itemsPage?.itemsNotShown && !inlineTextEdit;
  // Only drafts this page shows as ghosts count; an agent drafting on another
  // page leaves this one empty.
  const pageEmpty = useMemo(
    () => blankPage && designAgentGhostLayout(
      workspaceDrafts, snapshot?.directory, snapshot?.pages, view.activePageId, [],
    ).length === 0,
    [blankPage, workspaceDrafts, snapshot?.directory, snapshot?.pages, view.activePageId],
  );
  // The browser-owned contenteditable is intentionally uncontrolled. Drafts
  // and preview coalescing stay in refs so one keystroke cannot rerender every
  // frame, selection overlay, Layers row, and inspector field.
  const inlineTextDraftRef = useRef("");
  const inlineTextWordsRef = useRef<InlineTextWords | null>(null);
  /** The presses of undo and redo when the last words were handed in: those
   * don't take them back. */
  const inlineTextHistoryRef = useRef(0);
  const inlineTextEditRef = useRef<InlineTextEdit | null>(null);
  inlineTextEditRef.current = inlineTextEdit;
  const inlineTextPreviewRef = useRef<{
    active: Promise<void> | null;
    pending: { edit: ExistingInlineTextEdit; text: string; words?: InlineTextWords } | null;
    /** The edit whose frame makes room for styled words, not for the letters alone. */
    styled: string | null;
  }>({ active: null, pending: null, styled: null });
  // Orders Escape/blur cancellation and Enter/blur commit deduplication.
  const textCommitGuardRef = useRef(
    createInlineTextCommitGuard<InlineTextEdit>(),
  );
  const canvasHoverFrameRef = useRef<number | null>(null);
  // One full computed-style hit test runs at a time; pointer motion replaces
  // the queued sample instead of creating an unbounded runtime waterfall.
  const canvasHoverRequestRef = useRef<Promise<void> | null>(null);
  const canvasHoverOwnerRef = useRef<{
    workspaceId: string;
    folder: string;
    frame: DesignCanvasFrameWire;
  } | null>(null);
  const canvasHoverSampleRef = useRef<DesignCanvasHoverSample | null>(null);
  // The pointer's last hover sample, resolved again when ⌘/Ctrl changes
  // between the inside-selection and deepest hover targets.
  const canvasHoverLastRef = useRef<
    | (Omit<DesignCanvasHoverSample, "x" | "y" | "deepest"> & {
        element: HTMLElement;
        clientX: number;
        clientY: number;
      })
    | null
  >(null);
  const wheelViewportRef = useRef<DesignViewport | null>(null);
  /** Where the pointer is during a scroll, until its hover is resolved. */
  const wheelPointerRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const wheelPaintFrameRef = useRef<number | null>(null);
  const wheelBoundsRef = useRef<DOMRect | null>(null);
  const armWheelStartRef = useRef<(() => void) | null>(null);
  // Main frames follow the display interval while a camera gesture is live.
  const gestureFrameClock = useMemo(
    () => createDesignGestureFrameClock(() => wheelViewportRef.current !== null),
    [],
  );
  const wheelEnd = useMemo(() => createDesignGestureEnd(WHEEL_PAUSE_MS), []);
  /** The transient camera zoom. Continued native input paints at the display
   * callback; direct actions flush it first. A wheel or pinch keeps the store
   * 80ms behind, so a gesture that
   * divided pointer travel by the store's number would track the pointer at the
   * wrong rate for the rest of the drag. */
  const liveDesignZoom = useCallback(
    () => wheelViewportRef.current?.zoom ?? view.zoom,
    [view.zoom],
  );
  const cancelPendingWheelGesture = useCallback(() => {
    if (wheelPaintFrameRef.current !== null) {
      window.cancelAnimationFrame(wheelPaintFrameRef.current);
      wheelPaintFrameRef.current = null;
    }
    wheelEnd.cancel();
    wheelViewportRef.current = null;
    wheelBoundsRef.current = null;
    gestureFrameClock.stop();
    worldRef.current?.removeAttribute("data-design-camera-gesture");
    armWheelStartRef.current?.();
  }, [gestureFrameClock, wheelEnd]);
  // A retained canvas may change workspace owner before an 80ms trackpad
  // settle fires. Never let that old gesture publish into a hidden owner.
  useEffect(
    () => () => cancelPendingWheelGesture(),
    [cancelPendingWheelGesture, workspaceId],
  );
  const playbackOwner = `${canvasDocumentOwner}\0${folder ?? ""}\0${view.ownerRevision ?? 0}\0${snapshot?.protocolCapability ?? "bridge"}`;
  const playbackFrame = playbackSession && preparedFrames.find((frame) =>
    frame.file === playbackSession.file && frame.sourceVersion === playbackSession.sourceVersion);
  const currentPlayback =
    active && playbackSession?.owner === playbackOwner && playbackFrame &&
    activeTool === "select" && !inlineTextEdit && !renamingFrame &&
    view.selectionEvent === playbackSession.selectionEvent && view.selectedTargets.length === 0 &&
    designViewportShowsAnyRect(view, viewportSize, [playbackFrame])
      ? playbackSession
      : null;
  const selectionToolsQuiet = onlyCanvas || activeTool !== "select" && activeTool !== "hand" || !!inlineTextEdit || !!renamingFrame || !!currentPlayback;
  const currentPlaybackRef = useRef(currentPlayback);
  currentPlaybackRef.current = currentPlayback;
  const framePlaybackToggleRef = useRef<(file: string) => void>(() => {});
  const toggleFramePlayback = useCallback((file: string) => framePlaybackToggleRef.current(file), []);
  useLayoutEffect(() => {
    if (playbackSession && !currentPlayback) setPlaybackSession(null);
  }, [currentPlayback, playbackSession]);
  const stopFramePlayback = useCallback((sessionId: string, error?: Error) => {
    const current = currentPlaybackRef.current;
    if (current?.id !== sessionId) return;
    currentPlaybackRef.current = null;
    setPlaybackSession(null);
    if (error) toast.error("Couldn’t play this frame", { description: errorMessage(error) });
  }, []);
  useEffect(() => {
    if (!currentPlayback) return;
    const hide = () => {
      if (document.hidden) stopFramePlayback(currentPlayback.id);
    };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, [currentPlayback, stopFramePlayback]);
  // Play and Stop live in the Properties panel header (Q3), which reads them here.
  const playbackDisabled = !active || !folder || Boolean(inlineTextEdit || renamingFrame);
  const playingFile = currentPlayback?.file ?? null;
  const playingTitle = currentPlayback ? playbackFrame?.title ?? currentPlayback.file : null;
  useLayoutEffect(() => {
    if (!workspaceId) return;
    publishDesignFramePlayback(workspaceId, {
      playing: playingFile !== null ? { file: playingFile, title: playingTitle ?? playingFile } : null,
      disabled: playbackDisabled,
      toggle: toggleFramePlayback,
    });
  }, [playbackDisabled, playingFile, playingTitle, toggleFramePlayback, workspaceId]);
  useLayoutEffect(() => () => {
    if (workspaceId) publishDesignFramePlayback(workspaceId, null, toggleFramePlayback);
  }, [toggleFramePlayback, workspaceId]);
  const liveFrameOwner = `${canvasDocumentOwner}\0${folder ?? ""}`;
  const subscribeEdits = useCallback((listener: () => void) => workspaceId
    ? subscribePendingDesignEdits(workspaceId, listener) : () => {}, [workspaceId]);
  const readPendingEdits = useCallback(() => !!workspaceId && hasPendingDesignEdits(workspaceId), [workspaceId]);
  const pendingEdits = useSyncExternalStore(subscribeEdits, readPendingEdits, readPendingEdits);
  // Layers reads each open frame's runtime tree, so an open frame is a demand
  // for a live runtime exactly like the selection is.
  const layerDisclosures = useDesignWorkspaceDisclosure(workspaceId);
  // A frame an agent is drafting ranks the same way: once the tool saves,
  // its live document paints the result in place under the draft.
  const agentDraftFiles = useDesignAgentDraftFrameFiles(
    workspaceId,
    snapshot?.directory,
  );
  // The frame a drag would nest into is outlined imperatively, so crossing
  // frames never re-renders the canvas. It goes live only once the pointer
  // rests on it or the drag releases there, so its drop slot resolves
  // against its document even while it painted a picture.
  const [nestLiveFile, setNestLiveFile] = useState<string | null>(null);
  const nestOutlineRef = useRef<HTMLElement | null>(null);
  const paintNestTarget = useCallback((file: string | null) => {
    const element = file
      ? viewportRef.current?.querySelector<HTMLElement>(`[data-design-frame="${CSS.escape(file)}"]`) ?? null
      : null;
    if (nestOutlineRef.current === element) return;
    nestOutlineRef.current?.removeAttribute("data-design-nest-target");
    element?.setAttribute("data-design-nest-target", "");
    nestOutlineRef.current = element;
  }, []);
  const showNestTarget = useCallback((file: string | null) => {
    paintNestTarget(file);
    setNestLiveFile(file);
  }, [paintNestTarget]);
  // The frame whose title or Layers row the pointer (or focus) rests on is the
  // likely next selection: boot its editor now so the click paints ready
  // Layers and inspector data. One latest frame, ranked with explicit demand.
  const intentFile = useDesignFrameIntent(active ? workspaceId : null);
  useEffect(() => {
    if (!active && workspaceId) clearDesignFrameIntent(workspaceId);
  }, [active, workspaceId]);
  // Selecting the frame fulfils the intent; selection demand owns it now, and
  // clearing the selection later must retire an editor nothing else needs.
  useEffect(() => {
    if (workspaceId && intentFile && view.selectedTargets.some((target) => target.frame === intentFile))
      clearDesignFrameIntent(workspaceId);
  }, [intentFile, view.selectedTargets, workspaceId]);
  const layersCard = useDesignCard(newDesignTab ? workspaceId : null, "layers");
  const layersShown = newDesignTab ? layersCard !== null : view.propertiesOpen && view.layersDrawerOpen;
  const layersFrame = layersCard?.frame ?? null;
  const framesToRead = useDesignFramesToRead(active ? workspaceId : null);
  // One card reads and changes the layers of all these frames together.
  const acrossFiles = useMemo(() => newDesignTab && designSelectionSpansFrames(view.selectedTargets)
    ? [...new Set(view.selectedTargets.map(({ frame }) => frame))].slice(0, MAX_ACROSS_FILES) : [], [newDesignTab, view.selectedTargets]);
  const layersOpenFiles = useMemo(
    () => [
      ...framesToRead,
      ...acrossFiles,
      ...(currentPlayback ? [currentPlayback.file] : []),
      // Closed, Layers consumes no tree.
      ...Object.entries(layersShown ? layerDisclosures : {})
        .filter(([file, disclosure]) => disclosure.treeExpanded && (layersFrame === null || file === layersFrame))
        .map(([file]) => file),
      ...agentDraftFiles,
      ...(nestLiveFile ? [nestLiveFile] : []),
      ...(intentFile && !currentPlayback ? [intentFile] : []),
    ],
    [acrossFiles, agentDraftFiles, currentPlayback, framesToRead, intentFile, layerDisclosures, layersFrame, layersShown, nestLiveFile],
  );
  // The internal recorded canvas draws every passive frame from its Skia
  // recording on the GPU; bitmap pictures, covers and source surfaces stay off.
  const gpuCanvas = useDesignGpuCanvasEnabled(workspaceId) && !!canvasDirectoryId;
  const frameColorScheme = useDesignFrameColorScheme();
  const gpuOwner = useMemo(() => gpuCanvas && workspaceId && canvasDirectoryId
    ? { workspaceId, directoryId: canvasDirectoryId, theme: frameTheme, colorScheme: frameColorScheme } : null,
  [canvasDirectoryId, frameColorScheme, frameTheme, gpuCanvas, workspaceId]);
  const gpuFailed = useDesignGpuFailedFrames(designGpuRuntime(), gpuOwner);
  // A frame whose recording failed keeps today's live-document fallback.
  const gpuCovered = useMemo(() => gpuCanvas ? new Set(frameViews.map((frame) => frame.file).filter((file) => !gpuFailed.has(file))) : undefined,
    [frameViews, gpuCanvas, gpuFailed]);
  // Saved pictures of this directory's frames. A frame painted no larger
  // than its picture shows the picture instead of running its document.
  const previewOwner = useDesignPreviewOwner(workspaceId, snapshot?.directoryId);
  const bitmapOwner = gpuCanvas ? null : previewOwner;
  const devicePixelRatio =
    typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
  const bitmapPictured = useDesignFramePictured(
    bitmapOwner,
    frameTheme,
    preparedFrames,
    active,
    view.zoom * devicePixelRatio,
  );
  // A lower-resolution decoded cover is enough to hand off a live slot while
  // finer pixels arrive. Without any cover, keep the visible document painted.
  const bitmapCovered = useDesignFramePictured(bitmapOwner, frameTheme, preparedFrames, active);
  const pictured = gpuCovered ?? bitmapPictured;
  const covered = gpuCovered ?? bitmapCovered;
  const sourceSurfaceState = useMemo(() => ({ owner: `${liveFrameOwner}\0${snapshot?.protocolCapability}\0${frameTheme}`,
    ready: new Map<string, string>(), unavailable: new Map<string, string>() }),
    [liveFrameOwner, snapshot?.protocolCapability, frameTheme]);
  const { frames: mountedFrames, live: liveFrameFiles, sources: sourceFrameFiles, refresh: refreshFrameResidency } = useDesignFrameResidency({
    owner: liveFrameOwner,
    frames: frameViews,
    active, view, viewport: viewportSize, camera: wheelViewportRef,
    // The active frame also serves metadata APIs and remembered navigation.
    // It needs an editor only when something consumes its live document.
    // A cached overview with closed panels must not keep a hidden editor busy.
    selectedFrame: view.frameSelected || view.selectedNodeIds.length > 0 || view.propertiesOpen || activeTool === "text" || pendingEdits
      ? selectedDescription?.file ?? null : null,
    requiredFiles: layersOpenFiles, pictured, covered, devicePixelRatio,
    sourceSurfacesEnabled: !!snapshot?.protocolCapability && !gpuCanvas,
    vectorCovered: gpuCovered,
    sourceReady: sourceSurfaceState.ready,
    sourceUnavailable: sourceSurfaceState.unavailable,
    protectedFiles: [inlineTextEdit?.frame, renamingFrame, nestLiveFile].filter((file): file is string => !!file),
    retainHidden: pendingEdits,
    retireHidden: (files) => {
      if (workspaceId) retireHiddenDesignFrames(workspaceId, snapshot?.directoryId, files);
    },
    geometry: () => new Map([...frameGeometryPreviewsRef.current]
      .filter(([key]) => key.startsWith(`${canvasDocumentOwner}\0`))
      .map(([key, preview]) => [key.slice(canvasDocumentOwner.length + 1), {
        x: preview.geometry.x, y: preview.geometry.y, width: preview.geometry.w, height: preview.geometry.h,
      }])),
  });
  const gpuFrames = useDesignGpuSceneFrames(frameViews, gpuCanvas);
  useDesignGpuCanvas({ enabled: gpuCanvas, active, worldRef, documentOwner: canvasDocumentOwner, owner: gpuOwner,
    openKey: `${canvasDocumentOwner}\0${frameTheme}\0${frameColorScheme}`, frames: gpuFrames, live: liveFrameFiles });
  const paintPendingWheelGesture = useCallback(() => {
    if (wheelPaintFrameRef.current !== null) {
      window.cancelAnimationFrame(wheelPaintFrameRef.current);
      wheelPaintFrameRef.current = null;
    }
    const latest = wheelViewportRef.current;
    if (!latest) return;
    paintDesignCanvasCamera(worldRef.current, latest, true);
    refreshFrameResidency("camera");
    if (workspaceId) cancelDesignFrameIntentDwell(workspaceId);
  }, [refreshFrameResidency, workspaceId]);
  useLayoutEffect(() => {
    const pending = wheelViewportRef.current;
    paintDesignCanvasCamera(
      worldRef.current,
      pending ?? { zoom: view.zoom, panX: view.panX, panY: view.panY },
      Boolean(pending),
      viewportSize,
    );
  }, [active, canvasDocumentOwner, folder, mountedFrames, view.panX, view.panY, view.zoom, viewportSize]);
  useLayoutEffect(() => active && worldRef.current ? observeDesignCanvasChrome(worldRef.current) : undefined,
    [active, canvasDocumentOwner]);
  // A field paints its frame before the save. An Undo in the same commit as
  // that save changes nothing for React, which would leave the field's value.
  useLayoutEffect(() => {
    if (!active || !workspaceId || !historyGeometry) return;
    for (const [file, geometry] of historyGeometry.frames)
      if (!frameGeometryPreviewsRef.current.has(`${canvasDocumentOwner}\0${file}`))
        paintDesignFrameGeometryPreview(workspaceId, file, geometry);
  }, [active, canvasDocumentOwner, historyGeometry, workspaceId]);
  const sourceSurfaceReady = useCallback((file: string, version: string) => {
    sourceSurfaceState.ready.set(file, version);
    refreshFrameResidency();
  }, [refreshFrameResidency, sourceSurfaceState]);
  const sourceSurfaceUnavailable = useCallback((file: string, version: string) => {
    sourceSurfaceState.ready.delete(file);
    sourceSurfaceState.unavailable.set(file, version);
    refreshFrameResidency();
  }, [refreshFrameResidency, sourceSurfaceState]);
  const sourceSurfaceRetired = useCallback((file: string, version: string) => {
    if (sourceSurfaceState.ready.get(file) === version) sourceSurfaceState.ready.delete(file);
  }, [sourceSurfaceState]);
  // The lane prepares demand in order, 16 frames per engine read. On a large
  // page, prepare what the camera centers on first instead of page order.
  const preparationOrder = useMemo(() => {
    // Demand order follows the settled camera; gesture math reads the painted one.
    const settled = { zoom: view.zoom, panX: view.panX, panY: view.panY };
    if (!(viewportSize.width > 0 && viewportSize.height > 0) || !(settled.zoom > 0)) return mountedFrames.map((frame) => frame.file);
    const cx = (viewportSize.width / 2 - settled.panX) / settled.zoom, cy = (viewportSize.height / 2 - settled.panY) / settled.zoom;
    return mountedFrames.map((frame) => ({ file: frame.file,
      distance: Math.hypot(frame.x + frame.width / 2 - cx, frame.y + frame.height / 2 - cy) }))
      .sort((a, b) => a.distance - b.distance || a.file.localeCompare(b.file)).map((entry) => entry.file);
  }, [mountedFrames, view.panX, view.panY, view.zoom, viewportSize.height, viewportSize.width]);
  // Every mounted frame is shown either as a source surface or, on a page with
  // more frames visible than sources can admit, as a picture of its prepared
  // generation, so all of them are demanded, centre first.
  useDesignFramePreparation(workspaceId,
    [...(selectedDescription ? [selectedDescription.file] : []), ...framesToRead, ...acrossFiles, ...liveFrameFiles, ...preparationOrder],
    active, snapshot?.preparation?.epoch);
  // Preview targets and demand follow the committed camera. The painted
  // gesture camera is up to 80ms ahead; using it here retargets picture
  // subscriptions in every necessary render before the gesture has rested.
  // Only admitted/nearby surfaces demand pictures. Distant metadata stays
  // cheap until navigation makes its content useful.
  const previewItems = useMemo(
    () =>
      snapshot && viewportSize.width > 0 && viewportSize.height > 0
        ? designPreviewDemandItems({
            frames: mountedFrames.filter(isPreparedDesignFrame).filter(frame => !sourceFrameFiles.has(frame.file)),
            view: { zoom: view.zoom, panX: view.panX, panY: view.panY },
            viewport: viewportSize,
            devicePixelRatio,
            live: liveFrameFiles,
          })
        : [],
    [view.panX, view.panY, view.zoom, devicePixelRatio, liveFrameFiles, mountedFrames, sourceFrameFiles, snapshot, viewportSize],
  );
  const previewLevels = useMemo(() => {
    const levels = new Map<string, DesignPreviewLevel>();
    for (const item of previewItems) if (!levels.has(item.file)) levels.set(item.file, item.level);
    return levels;
  }, [previewItems]);
  // Frames with no prepared generation at all (every frame right after the
  // app starts) paint their newest stored picture at once.
  const previewCovers = useMemo(
    () => designPreviewCovers({ frames: mountedFrames.filter(frame => !isPreparedDesignFrame(frame) && !frame.previous),
      zoom: view.zoom, devicePixelRatio }),
    [view.zoom, devicePixelRatio, mountedFrames],
  );
  const coverLevels = useMemo(() => new Map(previewCovers.map(cover => [cover.file, cover.level])), [previewCovers]);
  const previewDemand = useMemo(
    () => activeDesignPreviewDemand(active && !gpuCanvas, previewOwner, frameTheme, previewItems, previewCovers),
    [active, frameTheme, gpuCanvas, previewCovers, previewItems, previewOwner],
  );
  useDesignFramePreviewDemand(previewDemand);
  const directoryId = snapshot?.directoryId;
  useEffect(() => active && workspaceId && directoryId ? designSourceVectorCache.show({ workspaceId, directoryId }) : undefined,
    [active, directoryId, workspaceId]);
  // A zoom-in's first source paint would otherwise create the shared GPU
  // context inside that frame; create it in a quiet moment after opening.
  const sourceSurfacesAvailable = active && !!snapshot?.protocolCapability && !gpuCanvas;
  useEffect(() => {
    if (sourceSurfacesAvailable)
      void designBackgroundWork.schedule("design-source-tiles-warm", async () => designSourceTiles.warm(), { latest: true });
  }, [sourceSurfacesAvailable]);
  const highResolutionTiles = useMemo(() => {
    const result = new Map<string, DesignHighResolutionViewportTile>();
    if (
      !active ||
      view.zoom < HIGH_RESOLUTION_ZOOM_THRESHOLD ||
      viewportSize.width <= 0 ||
      viewportSize.height <= 0
    ) {
      return result;
    }
    const devicePixelRatio =
      typeof window === "undefined" ? 1 : window.devicePixelRatio;
    const candidates = preparedFrames
      .map((frame) => ({
        frame,
        tile: designHighResolutionViewportTile({
          frame,
          view: {
            zoom: view.zoom,
            panX: view.panX,
            panY: view.panY,
          },
          viewport: viewportSize,
          devicePixelRatio,
          overscan: HIGH_RESOLUTION_TILE_OVERSCAN,
        }),
      }))
      .filter(
        (
          candidate,
        ): candidate is {
          frame: DesignCanvasFrameWire;
          tile: DesignHighResolutionViewportTile;
        } => candidate.tile !== null,
      )
      .sort(
        (left, right) =>
          Number(right.frame.file === selectedFrame?.file) -
            Number(left.frame.file === selectedFrame?.file) ||
          right.frame.z - left.frame.z ||
          left.frame.file.localeCompare(right.frame.file),
      )
      .slice(0, MAX_HIGH_RESOLUTION_TILES);
    for (const candidate of candidates) {
      result.set(candidate.frame.file, candidate.tile);
    }
    return result;
  }, [
    active,
    selectedFrame?.file,
    preparedFrames,
    view.panX,
    view.panY,
    view.zoom,
    viewportSize,
  ]);
  /** Clears any node selection and makes `frame` the active frame. Passing
   * `selected: true` additionally marks the frame itself as the selection
   * target (label click, hit-stack, Escape) — the only paths that show frame
   * chrome. Everything else is activation, the "nothing selected" state. */
  const publishSelection = useCallback(
    (
      frame: DesignFrameView | null,
      options?: { selected?: boolean; reveal?: boolean; explicit?: boolean; additive?: boolean; onError?: () => void },
    ) => {
      if (!workspaceId) return;
      const { onError, ...selection } = options ?? {};
      void selectDesignFrame(workspaceId, frame, { ...selection, owner: canvasPageOwner }).catch(
        (selectionError) => {
          onError?.();
          toast.error("Couldn’t update the design selection", {
            description: errorMessage(selectionError),
          });
        },
      );
    },
    [workspaceId, canvasPageOwner],
  );

  // An item selection replaces the frame or layer selection, so the Style
  // panel shows its empty state; choosing a frame or layer clears it.
  const selectCanvasItem = useCallback((id: string | null) => {
    if (id === null) {
      setDesignCanvasItemSelection(canvasDocumentOwnerRef.current, null);
      return;
    }
    setDesignCanvasItemSelection(canvasDocumentOwnerRef.current, id);
    const current = workspaceId ? designWorkspaceView(workspaceId) : null;
    if (current && (current.frameSelected || current.selectedNodeIds.length > 0)) {
      const frame = current.selectedFrame === null ? null : designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId!).data)
        .find((candidate) => candidate.file === current.selectedFrame) ?? null;
      publishSelection(frame);
    }
  }, [publishSelection, workspaceId]);
  useEffect(() => {
    if (view.frameSelected || view.selectedNodeIds.length > 0) setDesignCanvasItemSelection(canvasDocumentOwnerRef.current, null);
  }, [view.frameSelected, view.selectedNodeIds]);

  const itemsView = useMemo(() => ({ zoom: view.zoom, panX: view.panX, panY: view.panY }), [view.panX, view.panY, view.zoom]);
  const paintedZoom = useCallback(() => (wheelViewportRef.current ?? designWorkspaceView(workspaceId)).zoom, [workspaceId]);
  const spacePanning = useCallback(() => spacePressedRef.current || handToolRef.current, []);
  const panGestureActive = useCallback(() => panGestureRef.current, []);
  const focusCanvas = useCallback(() => viewportRef.current?.focus({ preventScroll: true }), []);

  const activeChatId = useActiveChatId();
  const instanceTarget = newDesignTab && paintedSelectedTargets.length === 1 ? paintedSelectedTargets[0] : undefined;
  // The generation on show: a frame that is read again keeps its instances.
  const instanceFrame = instanceTarget && designPresentedFrame(frameViews.find((frame) => frame.file === instanceTarget.frame));
  const instanceId = instanceTarget?.nodeId ??
    (instanceFrame?.componentIdentity?.kind === "instance" ? instanceFrame.componentIdentity.nodeId : null);
  const selectedMain = designMainComponentOf(instanceFrame, instanceId);
  const selectedMainName = selectedMain && instanceFrame && instanceId
    ? designComponentInstanceIdentity(instanceFrame, designComponentPartHost(instanceId), (file) => frameViews.find((frame) => frame.file === file)?.title)
    : null;
  const selectedMainRef = useRef(selectedMain);
  selectedMainRef.current = selectedMain;
  const openSelectedMain = useCallback(() => {
    const main = selectedMainRef.current;
    if (!workspaceId || !folder || !main) return;
    // The sign goes with the selection, and the keys would go with it.
    focusCanvas();
    void openDesignMainComponent({ workspaceId, folder, main, pageId: designWorkspaceView(workspaceId).activePageId ?? undefined,
      reveal: (target) => zoomActionsRef.current?.revealFrames?.(target) });
  }, [focusCanvas, folder, workspaceId, zoomActionsRef]);
  const mainAction = selectedMain ? selectedMain.onCanvas ? "Go to main component" : "Move main to canvas" : null;
  const showCode = useContext(DesignShowCodeContext);
  useDesignPalette(active && newDesignTab, { workspaceId, folder, viewport: viewportRef, zoomActions: zoomActionsRef,
    main: mainAction ? { label: mainAction, open: openSelectedMain } : null, showCode,
    askAgent: onAskAgent ?? null, openDesignSystem: onOpenDesignSystem ?? null });

  const { askHostAvailable, askRequested, toggleAsk, setAskSlot, liveAskAgent } =
    useDesignCanvasAsk(workspaceId, active, focusCanvas, activeChatId, newDesignTab);

  /** With an item tool, a press places that item at the pointer. */
  const startCanvasItemPlacement = useCallback((event: React.PointerEvent<HTMLElement>) => {
    const tool = activeToolRef.current;
    if (!isDesignCanvasItemTool(tool) || !active || !event.isPrimary || event.button !== 0) return false;
    const viewport = viewportRef.current;
    if (!viewport || !itemsWritable || itemsHistoryPreview) return false;
    event.preventDefault();
    event.stopPropagation();
    const bounds = viewport.getBoundingClientRect();
    const camera = wheelViewportRef.current ?? designWorkspaceView(workspaceId);
    itemsLayerRef.current?.place(tool, {
      x: (event.clientX - bounds.left - camera.panX) / camera.zoom,
      y: (event.clientY - bounds.top - camera.panY) / camera.zoom,
    });
    activateTool("select");
    return true;
  }, [activateTool, active, itemsHistoryPreview, itemsWritable, workspaceId]);

  // The first authoritative fallback is a real activation too: publish it so
  // get_selection agrees with the inspector before the user clicks anything.
  // The user's frame-selected state survives snapshot republication verbatim.
  // Only a selection that changed is published again, and every selection
  // after a reconnect (the engine keeps selection in memory only).
  const passiveSelection = useRef<DesignPassiveSelectionPublisher | null>(null);
  passiveSelection.current ??= new DesignPassiveSelectionPublisher();
  const forgetPassiveSelection = useCallback(() => passiveSelection.current?.forget(), []);
  const [selectionConnection, setSelectionConnection] = useState(0);
  useEffect(() => onActiveBridgeConnected((_client, { initial }) => {
    if (initial) return;
    passiveSelection.current?.forget();
    setSelectionConnection((value) => value + 1);
  }), []);
  useEffect(() => {
    if (!active || !allowPassiveSelection || !snapshot || !workspaceId) return;
    // Page membership can prune a deleted primary in a parent layout effect.
    // This render's passive activation must not clear the surviving selection
    // (or replace an input intent published since the render).
    const current = designWorkspaceView(workspaceId);
    if (current.selectedFrame !== view.selectedFrame || current.selectedNodeId !== view.selectedNodeId ||
      current.frameSelected !== view.frameSelected || current.selectionEvent !== view.selectionEvent) return;
    if (view.selectedNodeId) return;
    if (!passiveSelection.current!.offer({ workspaceId, owner: canvasPageOwner, frame: selectedDescription ?? null,
      selected: view.frameSelected, event: view.selectionEvent })) return;
    // A failed write is published again by the next snapshot update.
    publishSelection(selectedDescription ?? null, { selected: view.frameSelected, explicit: false, onError: forgetPassiveSelection });
  }, [
    active,
    allowPassiveSelection,
    canvasPageOwner,
    forgetPassiveSelection,
    publishSelection,
    selectedDescription,
    selectionConnection,
    snapshot,
    view.frameSelected,
    view.selectedFrame,
    view.selectedNodeId,
    view.selectionEvent,
    workspaceId,
  ]);

  useLayoutEffect(() => {
    if (!active) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const publish = () => {
      const bounds = viewport.getBoundingClientRect();
      wheelBoundsRef.current = bounds;
      const next = {
        width: Math.max(0, Math.round(bounds.width)),
        height: Math.max(0, Math.round(bounds.height)),
      };
      setViewportSize((current) =>
        current.width === next.width && current.height === next.height
          ? current
          : next,
      );
    };
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(viewport);
    // Pane resize updates geometry outside the input path. Ancestor scrolling
    // and window movement invalidate it; the next input measures once before
    // any camera write. Settling also drops it, so a new gesture starts fresh.
    const invalidate = () => { wheelBoundsRef.current = null; };
    window.addEventListener("scroll", invalidate, true);
    window.addEventListener("resize", invalidate);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", invalidate, true);
      window.removeEventListener("resize", invalidate);
      wheelBoundsRef.current = null;
    };
  }, [active]);

  /** Fit a stable frame set from current DOM bounds without awaiting data. */
  const fitFrames = useCallback(
    (frames: readonly DesignCanvasRect[]) => {
      if (!workspaceId || frames.length === 0) return;
      if (canvasPageOwner && !isCurrentDesignPageOwner(canvasPageOwner)) return;
      const bounds = viewportRef.current?.getBoundingClientRect();
      if (!bounds) return;
      const next = fitDesignRects(
        frames,
        { width: bounds.width, height: bounds.height },
        undefined,
        measureDesignFitInsets(viewportRef.current),
      );
      if (!next) return;
      // Toolbar intent wins over any wheel burst that has painted but not yet
      // settled into the store; otherwise its old timer snaps the canvas back.
      cancelPendingWheelGesture();
      paintDesignCanvasCamera(worldRef.current, next, false);
      setViewport(workspaceId, next, canvasPageOwner);
    },
    [cancelPendingWheelGesture, setViewport, workspaceId, canvasPageOwner],
  );

  const fitSelection = useCallback(() => {
    if (!workspaceId || !selectedDescription) return;
    const current = designWorkspaceView(workspaceId);
    const targets = current.selectedTargets.length ? current.selectedTargets :
      [{ frame: selectedDescription.file, nodeId: current.selectedNodeId ?? undefined }];
    const runtimeFrames = useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames;
    fitFrames(designSelectionFitRects(targets, frameViews, (file, id) => runtimeFrames?.[file]?.detailsByNode[id]?.rect));
  }, [fitFrames, frameViews, selectedDescription, workspaceId]);

  const zoomAt = useCallback(
    (nextZoom: DesignZoomRequest) => {
      if (!workspaceId || (canvasPageOwner && !isCurrentDesignPageOwner(canvasPageOwner))) return;
      const bounds = viewportRef.current?.getBoundingClientRect();
      if (!bounds) return;
      const next = zoomVisibleCanvas(wheelViewportRef.current ?? view, nextZoom, bounds,
        measureDesignCanvasInsets(viewportRef.current));
      cancelPendingWheelGesture();
      paintDesignCanvasCamera(worldRef.current, next, false);
      setViewport(workspaceId, next, canvasPageOwner);
    },
    [cancelPendingWheelGesture, setViewport, view, workspaceId, canvasPageOwner],
  );

  // Fit an unvisited page when no frame is visible. Saved page cameras and
  // later visits belong to the user; legacy root canvases retain open fitting.
  const openFitOwnersRef = useRef(new Set<string>());
  const rememberedPagesRef = useRef({
    directoryId: view.directoryId,
    views: view.byPage,
  });
  useLayoutEffect(() => {
    if (!active || !workspaceId || !snapshot) return;
    if (viewportSize.width <= 0 || viewportSize.height <= 0) return;
    if (openFitOwnersRef.current.has(canvasDocumentOwner)) return;
    openFitOwnersRef.current.add(canvasDocumentOwner);
    if (openFitOwnersRef.current.size > 64)
      openFitOwnersRef.current.delete(
        openFitOwnersRef.current.values().next().value!,
      );
    if (
      snapshot.pages?.some((page) => page.folder) &&
      view.activePageId &&
      rememberedPagesRef.current.directoryId === canvasDirectoryId &&
      Object.hasOwn(rememberedPagesRef.current.views ?? {}, view.activePageId)
    )
      return;
    const rects = frameViews.map((frame) => ({
      x: frame.x,
      y: frame.y,
      width: frame.width,
      height: frame.height,
    }));
    if (
      !designViewportShowsAnyRect(
        view,
        viewportSize,
        rects,
        measureDesignCanvasInsets(viewportRef.current),
      )
    )
      fitFrames(frameViews);
  }, [
    active,
    fitFrames,
    frameViews,
    canvasDocumentOwner,
    canvasDirectoryId,
    snapshot,
    view,
    viewportSize,
    workspaceId,
  ]);

  // Selecting a frame the user cannot see (from Layers, keyboard navigation or
  // history) brings it into view. A frame already on screen never moves.
  const revealedFrameRef = useRef<{
    owner: string;
    file: string | null;
    event: number | undefined;
  } | null>(null);
  useLayoutEffect(() => {
    const file = selectedDescription?.file ?? null;
    const event = view.selectionEvent;
    const previous = revealedFrameRef.current;
    revealedFrameRef.current = { owner: liveFrameOwner, file, event };
    // The selection an owner opens with restores a session; it does not ask
    // the camera to move.
    if (!previous || previous.owner !== liveFrameOwner) return;
    // Only a person's own choice moves the camera. A frame chosen for them
    // when theirs left the page (nested into another, deleted) stays put.
    if (!active || !workspaceId || !selectedDescription || previous.file === file || previous.event === event)
      return;
    const next = designRevealRectViewport(
      view,
      viewportSize,
      {
        x: selectedDescription.x,
        y: selectedDescription.y,
        width: selectedDescription.width,
        height: selectedDescription.height,
      },
      undefined,
      measureDesignCanvasInsets(viewportRef.current),
    );
    if (!next) return;
    cancelPendingWheelGesture();
    paintDesignCanvasCamera(worldRef.current, next, false);
    setViewport(workspaceId, next, canvasPageOwner);
    // Only a change of frame reveals; the camera and size are read at it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, liveFrameOwner, selectedDescription?.file, view.selectionEvent, workspaceId]);

  useLayoutEffect(() => {
    const event = view.focusSelectionEvent;
    if (!active || !workspaceId || !event || event !== view.selectionEvent ||
        viewportSize.width <= 0 || viewportSize.height <= 0) return;
    const files = new Set(view.selectedTargets.map(target => target.frame));
    const frames = frameViews.filter(frame => files.has(frame.file));
    if (frames.length !== files.size || !frames.length) return;
    if (view.selectedTargets.length === 1) {
      const next = designCenterRectViewport(view, viewportSize, frames[0], undefined, measureDesignCanvasInsets(viewportRef.current));
      if (next) {
        cancelPendingWheelGesture();
        paintDesignCanvasCamera(worldRef.current, next, false);
        setViewport(workspaceId, next, canvasPageOwner);
      }
    } else fitFrames(frames);
    useDesignWorkspaceUiStore.getState().consumeSelectionFocus(workspaceId, event);
  }, [active, workspaceId, view, viewportSize, frameViews, fitFrames, setViewport, canvasPageOwner, cancelPendingWheelGesture]);

  /** Show what an agent is writing without selecting it: one frame comes
   * into view like a Layers selection, several are fitted, and a frame on
   * another page switches to that page first. */
  const pendingAgentRevealRef = useRef<DesignAgentRevealTarget | null>(null);
  const revealAgentRects = useCallback(
    (rects: readonly { x: number; y: number; width: number; height: number }[]) => {
      if (!workspaceId || rects.length === 0) return;
      if (canvasPageOwner && !isCurrentDesignPageOwner(canvasPageOwner)) return;
      const bounds = viewportRef.current?.getBoundingClientRect();
      if (!bounds) return;
      const size = { width: bounds.width, height: bounds.height };
      const insets = measureDesignCanvasInsets(viewportRef.current);
      const current = wheelViewportRef.current ?? view;
      const next =
        rects.length === 1
          ? designRevealRectViewport(current, size, rects[0]!, undefined, insets)
          : fitDesignRects([...rects], size, undefined, insets);
      if (!next) return;
      cancelPendingWheelGesture();
      paintDesignCanvasCamera(worldRef.current, next, false);
      setViewport(workspaceId, next, canvasPageOwner);
    },
    [cancelPendingWheelGesture, canvasPageOwner, setViewport, view, workspaceId],
  );
  const agentRevealRects = useCallback(
    (target: DesignAgentRevealTarget) => [
      ...frameViews
        .filter((frame) => target.files.includes(frame.file))
        .map((frame) => ({ x: frame.x, y: frame.y, width: frame.width, height: frame.height })),
      ...target.rects,
    ],
    [frameViews],
  );
  const agentGhostMark = useCallback((file: string) => workspaceId ? (
    <DesignAgentFrameMark workspaceId={workspaceId} folder={folder} directory={snapshot?.directory} file={file} selected={false} />
  ) : null, [folder, snapshot?.directory, workspaceId]);
  const revealAgentTarget = useCallback(
    (target: DesignAgentRevealTarget) => {
      if (!workspaceId) return;
      if (target.pageId && view.activePageId && target.pageId !== view.activePageId) {
        pendingAgentRevealRef.current = target;
        useDesignWorkspaceUiStore
          .getState()
          .setActivePage(workspaceId, target.pageId, canvasDirectoryId);
        return;
      }
      pendingAgentRevealRef.current = null;
      revealAgentRects(agentRevealRects(target));
    },
    [agentRevealRects, canvasDirectoryId, revealAgentRects, view.activePageId, workspaceId],
  );
  // The switched-to page's frames arrive with its projection.
  useLayoutEffect(() => {
    const pending = pendingAgentRevealRef.current;
    if (!active || !pending || pending.pageId !== view.activePageId) return;
    const rects = agentRevealRects(pending);
    if (rects.length === 0) return;
    pendingAgentRevealRef.current = null;
    revealAgentRects(rects);
  }, [active, agentRevealRects, revealAgentRects, view.activePageId]);

  /** The camera is painted at once and saved when input rests. */
  const settleWheelSoon = useCallback(() => {
    wheelEnd.touch(() => {
      const settled = wheelViewportRef.current;
      cancelPendingWheelGesture();
      if (settled && workspaceId) {
        paintDesignCanvasCamera(worldRef.current, settled, false);
        setViewport(workspaceId, settled, canvasPageOwner);
      }
    });
  }, [cancelPendingWheelGesture, canvasPageOwner, setViewport, wheelEnd, workspaceId]);
  // The canvas grows by the bar above it, and the design stays where it is.
  const canvasTopRef = useRef<{ onlyCanvas: boolean; before?: number }>({ onlyCanvas });
  if (canvasTopRef.current.onlyCanvas !== onlyCanvas)
    canvasTopRef.current = { onlyCanvas, before: viewportRef.current?.getBoundingClientRect().top };
  const keepDesignInPlace = useLatestCallback(() => {
    const { before } = canvasTopRef.current, now = viewportRef.current?.getBoundingClientRect().top;
    if (!workspaceId || before === undefined || now === undefined || now === before) return;
    const camera = wheelViewportRef.current ?? view, moved = { ...camera, panY: camera.panY + before - now };
    cancelPendingWheelGesture();
    paintDesignCanvasCamera(worldRef.current, moved, false);
    setViewport(workspaceId, moved, canvasPageOwner);
  });
  useLayoutEffect(() => keepDesignInPlace(), [keepDesignInPlace, onlyCanvas]);
  const paintRoomRef = useRef<(camera: DesignViewport, last: boolean) => void>(() => {});
  paintRoomRef.current = (camera, last) => {
    if (!workspaceId) return;
    if (last) {
      cancelPendingWheelGesture();
      paintDesignCanvasCamera(worldRef.current, camera, false);
      setViewport(workspaceId, camera, canvasPageOwner);
      return;
    }
    wheelViewportRef.current = camera;
    paintPendingWheelGesture();
    settleWheelSoon();
  };
  const canvasRoom = useMemo(() => new DesignCanvasRoom({
    world: () => worldRef.current,
    camera: () => wheelViewportRef.current ?? designWorkspaceView(workspaceId),
    paint: (camera, last) => paintRoomRef.current(camera, last),
  }), [workspaceId]);
  useLayoutEffect(() => active ? () => canvasRoom.stop() : undefined, [active, canvasDocumentOwner, canvasRoom]);

  useLayoutEffect(() => {
    if (!active) return;
    const actions = designCameraActions(zoomAt, {
      zoomToFit: () => fitFrames(frameViews),
      zoomToSelection: fitSelection,
      makeRoom: (card, distance, instant) => canvasRoom.make(card, distance, instant),
      giveRoomBack: (card, instant) => canvasRoom.giveBack(card, instant),
      revealFrames: ({ files, rects = [], pageId }) => revealAgentTarget({ files: [...files], rects: [...rects], pageId: pageId ?? null }),
    });
    zoomActionsRef.current = actions;
    return () => {
      if (zoomActionsRef.current === actions) zoomActionsRef.current = null;
    };
  }, [active, canvasRoom, fitFrames, fitSelection, frameViews, revealAgentTarget, zoomActionsRef, zoomAt]);

  /** Frame creation returns the aggregate snapshot, avoiding a follow-up read.
   * Drawn geometry is authored in that same mutation, so no default-size frame
   * can flash before a second resize write. The new frame's editor boots at
   * once and the frame is selected when it reports (bounded), so the
   * inspector moves straight to its full properties; the drawn rectangle
   * covers the canvas until the frame paints. */
  const createFrame = useCallback(
    async (geometry?: DesignFrameGeometryWire, title?: string, fitCreated = false, seed?: DesignFrameSeedWire) => {
      if (!workspaceId || creatingFrameRef.current) return null;
      creatingFrameRef.current = true;
      setCreatingFrame(true);
      const selectionBefore = designWorkspaceView(workspaceId);
      const lifetime = canvasLifetimeRef.current;
      let created: DesignCanvasFrameWire | null = null;
      try {
        const result = await createDesignFrameAndRefresh(
          workspaceId,
          title,
          geometry,
          seed,
          canvasPageOwner?.pageId,
        );
        created = result.snapshot.frames.find(
          (frame) => frame.file === result.frame.file,
        ) ?? null;
        if (canvasPageOwner && !isCurrentDesignPageOwner(canvasPageOwner)) return null;
      } catch (createError) {
        toast.error("Couldn’t create the Design frame", {
          description: errorMessage(createError),
        });
        return null;
      } finally {
        creatingFrameRef.current = false;
        setCreatingFrame(false);
      }
      if (!created) return null;
      const frame = created;
      if (canvasLifetimeRef.current !== lifetime || !designSelectionUnchangedSince(workspaceId, selectionBefore)) return frame;
      if (!geometry || fitCreated) fitFrames([frame]);
      primeDesignFrameIntent(workspaceId, frame.file);
      void waitForDesignRuntimeFrame(workspaceId, frame.file, frame.sourceVersion, 1_000).then(() => {
        if (canvasLifetimeRef.current !== lifetime || (canvasPageOwner && !isCurrentDesignPageOwner(canvasPageOwner))) return;
        // Any selection the person made meanwhile wins over the creation's,
        // including choosing the same target again or clearing it.
        if (!designSelectionUnchangedSince(workspaceId, selectionBefore)) return;
        publishSelection(frame, { selected: true, reveal: true });
      });
      return frame;
    },
    [fitFrames, publishSelection, workspaceId, canvasPageOwner],
  );

  /** Make frame on a live page: the captured part becomes a frame beside the
   * page, at the size it had there. */
  const makeLiveFrame = useCallback(async (item: DesignCanvasLiveItem, capture: DesignLiveCapture) => {
    const size = (value: number) => Math.min(LIVE_FRAME_MAX_SIZE, Math.max(LIVE_FRAME_MIN_SIZE, Math.round(value)));
    const frame = await createFrame({
      x: item.x + item.width + 64,
      y: item.y,
      w: size(capture.width),
      h: size(capture.height),
      z: Math.min(DESIGN_MAX_FRAMES_PER_PAGE, Math.max(0, ...frameViewsRef.current.map((frame) => frame.z + 1))),
    }, capture.title, false, { kind: "capture", html: capture.html });
    return frame !== null;
  }, [createFrame]);

  /** Title edits are surgical source splices; filenames remain Git-stable. */
  /** Enter and blur both finish a rename; Escape cancels it. One gesture is
   * one write however many of those events reach the field. */
  const renameSettledRef = useRef(false);
  const startFrameRenameRef = useRef<(frame: DesignCanvasFrameWire) => void>(() => {});
  const commitRename = useCallback(
    async (frame: DesignCanvasFrameWire) => {
      if (renameSettledRef.current) return;
      renameSettledRef.current = true;
      const title = renameDraft.trim();
      setRenamingFrame(null);
      if (!workspaceId || !title || title === frame.title) return;
      try {
        await renameDesignFrameAndRefresh(workspaceId, frame.file, title);
      } catch (renameError) {
        toast.error("Couldn’t rename the design frame", {
          description: errorMessage(renameError),
        });
      }
    },
    [renameDraft, workspaceId],
  );

  /** Answers whether the words are saved. A `quiet` one says nothing when not. */
  const saveInlineText = useCallback(
    async (
      edit: InlineTextEdit,
      measured: { width: number; height: number },
      quiet: boolean,
    ): Promise<boolean> => {
      const key = edit.id;
      const marked = edit.kind === "existing" && !!edit.marked;
      const draft = marked ? inlineTextDraftRef.current : inlineTextDraftRef.current.slice(0, 10_000);
      const words = marked ? inlineTextWordsRef.current : null;
      const layerStyles = words?.styles ?? {};
      const textChanged = draft !== edit.initialText || (edit.kind === "existing" && edit.marked?.plain === true && !!words?.html);
      if (!workspaceId) {
        setInlineTextEdit(null);
        finishInlineTextCommit(textCommitGuardRef.current, key);
        return true;
      }
      if (edit.kind === "new" && draft.trim().length === 0) {
        if (edit.previousFrame) {
          useDesignWorkspaceUiStore
            .getState()
            .setSelection(
              workspaceId,
              edit.previousFrame,
              edit.previousNodeId,
              edit.previousNodeIds,
              { owner: canvasPageOwner },
            );
        }
        setInlineTextEdit(null);
        finishInlineTextCommit(textCommitGuardRef.current, key);
        return true;
      }
      if (edit.kind === "existing" && !textChanged && !Object.keys(layerStyles).length) {
        if (edit.marked) showDesignMarkedText(edit);
        if (!edit.marked || edit.marked.plain) {
          void clearDesignNodeTextPreviewTransient({
            workspaceId,
            frame: edit.frame,
            sourceVersion: edit.sourceVersion,
            runtime: edit.runtime,
            nodeId: edit.nodeId,
          }).catch(() => {});
        }
        setInlineTextEdit(null);
        finishInlineTextCommit(textCommitGuardRef.current, key);
        return true;
      }
      inlineTextHistoryRef.current = designHistoryPresses(workspaceId);
      setInlineTextEdit((current) =>
        current?.id === edit.id
          ? { ...current, status: "committing" }
          : current,
      );
      try {
        if (edit.kind === "existing") {
          const preserveLineBreaks =
            words?.html == null &&
            draft.includes("\n") &&
            !["pre", "pre-wrap", "pre-line", "break-spaces"].includes(
              edit.whiteSpace,
            );
          // In line at once, so that what comes right after waits for the words.
          const result = await applyDesignEditCached(
            workspaceId,
            { file: edit.frame, sourceVersion: edit.sourceVersion },
            {
              schemaVersion: 1,
              transactionId: `desktop:${crypto.randomUUID()}`,
              actor: { kind: "human", id: "desktop" },
              intent: `Edit text in ${edit.nodeId}`,
              createdAt: Date.now(),
              operations: [
                ...(!textChanged ? [] : [words?.html != null
                  ? {
                      operationId: `text:${crypto.randomUUID()}`,
                      type: "node.set-html" as const,
                      nodeId: edit.nodeId,
                      html: words.html,
                      mode: "replace-inner" as const,
                    }
                  : {
                      operationId: `text:${crypto.randomUUID()}`,
                      type: "node.set-text" as const,
                      nodeId: edit.nodeId,
                      text: draft,
                    }]),
                ...(preserveLineBreaks || Object.keys(layerStyles).length
                  ? ([
                      {
                        operationId: `text-style:${crypto.randomUUID()}`,
                        type: "node.set-styles",
                        nodeId: edit.nodeId,
                        styles: { ...layerStyles, ...(preserveLineBreaks ? { "white-space": "pre-wrap" } : {}) },
                        scope: "auto",
                        responsiveContext: "base",
                        stateContext: "default",
                      },
                    ] as const)
                  : []),
              ],
            },
          );
          const nextFrame = result.snapshot?.frames.find(
            (frame) => frame.file === edit.frame,
          );
          if (!nextFrame) {
            throw new Error("The edited text frame is no longer available.");
          }
          // Keep the host glyphs and clean editing boundary mounted over the
          // paint-suppressed outgoing runtime until the exact incoming source
          // generation has laid out. This prevents the old/new text blink.
          setInlineTextEdit((current) =>
            current?.id === edit.id
              ? {
                  ...edit,
                  sourceVersion: nextFrame.sourceVersion,
                  status: "settling",
                  unsaved: false,
                }
              : current,
          );
        } else {
          const selection = designWorkspaceView(workspaceId);
          // The save that was refused may have arrived, and only its answer was lost.
          const before = edit.unsaved ? await readDesignNewText(workspaceId, edit) : null;
          let there = before?.words == null ? null : before.frame;
          if (there && before?.words !== draft) {
            const { file } = there;
            const result = await applyDesignEditCached(workspaceId, there, {
              schemaVersion: 1,
              transactionId: `desktop:${crypto.randomUUID()}`,
              actor: { kind: "human", id: "desktop" },
              intent: `Edit text in ${edit.nodeId}`,
              createdAt: Date.now(),
              operations: [{ operationId: `text:${crypto.randomUUID()}`, type: "node.set-text", nodeId: edit.nodeId, text: draft }],
            });
            there = result.snapshot?.frames.find((frame) => frame.file === file) ?? null;
            if (!there) throw new Error("The created text frame is no longer available.");
          }
          if (edit.owner === "canvas" && !edit.frame) {
            const width = Math.min(
              16_384,
              Math.max(1, Math.ceil(edit.width ?? measured.width)),
            );
            const height = Math.min(
              16_384,
              Math.max(1, Math.ceil(edit.height ?? measured.height)),
            );
            const result = there ? null : await createDesignFrameAndRefresh(
              workspaceId,
              draft.trim().split(/\r?\n/, 1)[0]?.slice(0, 48) || "Text",
              {
                x: edit.canvasX,
                y: edit.canvasY,
                w: width,
                h: height,
                z: Math.min(
                  DESIGN_MAX_FRAMES_PER_PAGE,
                  Math.max(
                    0,
                    ...frameViews.map((frame) => frame.z + 1),
                  ),
                ),
              },
              {
                kind: "text",
                nodeId: edit.nodeId,
                text: draft,
                fixedSize: edit.width !== undefined,
                ...(edit.typography ? { typography: designTextTypographyProperties(edit.typography) } : {}),
              },
              canvasPageOwner?.pageId,
            );
            const created = there ?? result?.snapshot.frames.find(
              (frame) => frame.file === result.frame.file,
            );
            if (!created) {
              throw new Error("The created canvas text is unavailable.");
            }
            if (!designSelectionUnchangedSince(workspaceId, selection)) {
              setInlineTextEdit((current) => current?.id === edit.id ? null : current);
              return true;
            }
            useDesignWorkspaceUiStore
              .getState()
              .setSelection(workspaceId, created.file, edit.nodeId, undefined, { owner: canvasPageOwner });
            setInlineTextEdit((current) =>
              current?.id === edit.id
                ? {
                    ...edit,
                    frame: created.file,
                    sourceVersion: created.sourceVersion,
                    canvasX: 0,
                    canvasY: 0,
                    width,
                    height,
                    status: "settling",
                    unsaved: false,
                  }
                : current,
            );
            return true;
          }
          const sourceVersion = before ? before.frame?.sourceVersion : edit.sourceVersion;
          if (!edit.frame || !sourceVersion || !edit.parentNodeId) {
            throw new Error("The text insertion owner is no longer available.");
          }
          const html = createDesignTextMarkup({
            nodeId: edit.nodeId,
            text: draft,
            x: edit.x,
            y: edit.y,
            placement: edit.placement,
            typography: edit.typography,
            ...(edit.insertionWidth === undefined || edit.insertionHeight === undefined
              ? {}
              : { width: edit.insertionWidth, height: edit.insertionHeight }),
          });
          const result = there ? null : edit.parentNeedsPosition
            ? await (async () => {
                const key = designFoundationKey(
                  workspaceId,
                  edit.frame!,
                  sourceVersion,
                );
                const foundation = await designFoundationCache.load(
                  key,
                  () => fetchDesignFoundation(key),
                  { maxAgeMs: Number.POSITIVE_INFINITY },
                );
                return applyDesignTransactionCached(workspaceId, edit.frame!, {
                  schemaVersion: 1,
                  transactionId: `desktop:${crypto.randomUUID()}`,
                  documentId: foundation.summary.documentId,
                  baseRevision: foundation.summary.revision,
                  actor: { kind: "human", id: "desktop" },
                  intent: "Insert text",
                  createdAt: Date.now(),
                  operations: [
                    {
                      operationId: `container:${edit.nodeId}`,
                      type: "node.set-styles",
                      nodeId: edit.parentNodeId!,
                      styles: { position: "relative" },
                      scope: "auto",
                      responsiveContext: "base",
                      stateContext: "default",
                    },
                    {
                      operationId: `insert:${edit.nodeId}`,
                      type: "node.set-html",
                      nodeId: edit.parentNodeId!,
                      mode: "append",
                      html,
                    },
                  ],
                });
              })()
            : await appendDesignNodeHtmlCached(workspaceId, {
                frame: edit.frame,
                nodeId: edit.parentNodeId,
                sourceVersion,
                html,
              }, { onlyThisVersion: Boolean(before) });
          const nextFrame = there ?? result?.snapshot?.frames.find(
            (frame) => frame.file === edit.frame,
          );
          if (!nextFrame) {
            throw new Error("The created text frame is no longer available.");
          }
          const editorStillOwnsSelection =
            (!canvasPageOwner || isCurrentDesignPageOwner(canvasPageOwner)) &&
            selection.selectedFrame === edit.frame &&
            selection.selectedNodeId === null &&
            designSelectionUnchangedSince(workspaceId, selection);
          if (editorStillOwnsSelection) {
            useDesignWorkspaceUiStore
              .getState()
              .setSelection(workspaceId, edit.frame, edit.nodeId, undefined, { owner: canvasPageOwner });
          }
          setInlineTextEdit((current) => {
            if (current?.id !== edit.id) return current;
            return editorStillOwnsSelection
              ? {
                  ...edit,
                  sourceVersion: nextFrame.sourceVersion,
                  status: "settling",
                  unsaved: false,
                }
              : null;
          });
        }
        return true;
      } catch (textError) {
        const shown = inlineTextEditRef.current?.id === edit.id;
        // An agent took the text away meanwhile. No save can bring the words
        // into the frame, so the field ends and hands them out.
        const left = edit.kind === "existing" ? designRuntimeFrameState(workspaceId, edit.frame)?.snapshot?.tree : undefined;
        if (left && !designLayerPathIds(left, edit.nodeId).length) {
          setInlineTextEdit((current) => current?.id === edit.id ? null : current);
          handOutText("This text is no longer in the frame", edit, draft);
        } else if (!shown) {
          // Another text or page has taken the place of the field.
          handOutText("Couldn’t save your words", edit, draft, errorMessage(textError));
        } else {
          // The text in the frame stays hidden: the field goes on painting the words.
          setInlineTextEdit((current) =>
            current?.id === edit.id ? { ...edit, status: "editing", unsaved: true } : current,
          );
          if (!quiet) toast.error("Couldn’t save your words", { id: `design-words:${workspaceId}`, description: errorMessage(textError) });
        }
        return false;
      } finally {
        finishInlineTextCommit(textCommitGuardRef.current, key);
      }
    },
    [frameViews, workspaceId, canvasPageOwner],
  );

  const inlineTextSaveRef = useRef<Promise<boolean>>(Promise.resolve(true));
  const commitInlineText = useCallback((edit: InlineTextEdit, measured: { width: number; height: number }, quiet = false) => {
    if (canvasPageOwner && !isCurrentDesignPageOwner(canvasPageOwner)) return;
    if (!beginInlineTextCommit(textCommitGuardRef.current, edit, edit.id)) return;
    inlineTextSaveRef.current = saveInlineText(edit, measured, quiet);
    if (edit.unsaved) void inlineTextSaveRef.current.then((saved) => { if (saved) toast.dismiss(`design-words:${workspaceId}`); });
  }, [canvasPageOwner, saveInlineText, workspaceId]);

  const inlineTextField = () => viewportRef.current?.querySelector<HTMLElement>("[data-design-inline-text-editor]");
  /** Words of a refused save are tried once more before their field makes room
   * for another text. Answers whether it may. */
  const saveUnsavedText = useLatestCallback(async (quiet?: boolean): Promise<boolean> => {
    const edit = inlineTextEditRef.current, field = inlineTextField();
    if (!edit?.unsaved) return true;
    if (edit.status === "editing" && field) commitInlineText(edit, measureDesignInlineText(field), quiet);
    return inlineTextSaveRef.current;
  });
  /** The field that already holds this text with unsaved words. */
  const returnToUnsavedText = useLatestCallback((frame: string, nodeId: string): boolean => {
    const edit = inlineTextEditRef.current, field = inlineTextField();
    if (!field || !edit?.unsaved || edit.status !== "editing" || edit.frame !== frame || edit.nodeId !== nodeId) return false;
    field.focus({ preventScroll: true });
    window.getSelection()?.selectAllChildren(field);
    window.getSelection()?.collapseToEnd();
    return true;
  });

  const editTextOnceReadRef = useRef<(frame: DesignCanvasFrameWire, nodeId: string) => void>(() => {});
  /** Text targeting is one-shot. Once an editable leaf is found, return to
   * Select while the independent inline editor owns keyboard input. `read` says
   * that the layer was read with everything done to it by now. */
  const finishInlineTextTool = useCallback(
    (frame: DesignCanvasFrameWire, details: DesignRuntimeNodeDetails, marked?: DesignMarkedTextEdit, read = Boolean(marked)) => {
      // A part is read only, and text a main component's option fills is
      // that option's to set.
      const lock = designComponentTextLock(frame, details.oid);
      if (lock) {
        toast.info(lock.message);
        return;
      }
      const before = inlineTextEditRef.current;
      if (!read && before?.unsaved) {
        if (!returnToUnsavedText(frame.file, details.oid)) editTextOnceReadRef.current(frame, details.oid);
        return;
      }
      const typed = before?.kind === "existing" && before.status !== "editing" && before.frame === frame.file && before.nodeId === details.oid;
      if (!read && workspaceId) {
        // The last words typed in it may still be on their way into the frame,
        // and an undo or redo may be changing the ones that were read.
        if (typed && inlineTextWordsRef.current?.html == null && !designTextKeysHeld() && designHistoryPresses(workspaceId) === inlineTextHistoryRef.current)
          details = { ...details, text: inlineTextDraftRef.current };
        else if (typed || designTextKeysHeld() || designHistoryRunning(workspaceId)) {
          editTextOnceReadRef.current(frame, details.oid);
          return;
        }
      }
      // Words of any text can get a style while it is typed in.
      marked ??= newDesignTab && (details.text?.length ?? 0) <= DESIGN_MARKED_TEXT_MAX_LENGTH
        ? designPlainTextEdit(details, designCanvasStyleToolsBlocked(frame, [details.oid])) : undefined;
      const initialText = !marked ? details.text ?? ""
        : marked.plain ? designMarkedTextLetters(marked.text.runs, marked.text.keeps) : designMarkedTextHtml(marked.text);
      inlineTextDraftRef.current = initialText;
      inlineTextWordsRef.current = null;
      inlineTextPreviewRef.current.styled = null;
      activateTool("select");
      setInlineTextEdit({
        id: crypto.randomUUID(),
        kind: "existing",
        runtime: workspaceId ? designFrameRuntime(workspaceId, frame.file) : null,
        frame: frame.file,
        nodeId: details.oid,
        sourceVersion: frame.sourceVersion,
        initialText,
        whiteSpace: details.styles.whiteSpace ?? "normal",
        status: "editing",
        initialDetails: details,
        ...(marked ? { marked } : {}),
      });
    },
    [activateTool, newDesignTab, returnToUnsavedText, workspaceId],
  );

  /** Undo and redo pressed while a text is on its way come after its words. */
  const openText = (workspaceId: string, opening: () => Promise<boolean>) => {
    const opened = holdDesignTextKeys(viewportRef.current, inlineTextEditRef.current?.unsaved
      ? async () => await saveUnsavedText() && opening() : opening);
    holdDesignHistory(workspaceId, opened);
    opened.catch((textError) => {
      toast.error("Couldn’t start text editing", { description: errorMessage(textError) });
    });
  };

  /** A new text comes once the words of a refused save have left the field. */
  const startNewText = useLatestCallback((edit: NewInlineTextEdit) => {
    const open = async () => {
      inlineTextDraftRef.current = "";
      setInlineTextEdit(edit);
      return true;
    };
    if (workspaceId && inlineTextEditRef.current?.unsaved) openText(workspaceId, open);
    else void open();
  });

  /** Opens a text whose words carry styles of their own, as `around` holds it. */
  const openMarkedText = async (
    workspaceId: string, frame: DesignCanvasFrameWire, runtime: DesignFrameRuntimeConnection, around: string,
    target: { nodeId: string; tool: typeof activeToolRef.current; whole: boolean }, otherwise: () => void,
  ): Promise<boolean> => {
    if (!folder) return false;
    const details = await runtime.getNodeDetails(around);
    const lock = designComponentTextLock(frame, around);
    const marked = lock ? null : await readDesignMarkedTextEdit({
      workspaceId, frame, details, runtime, fixed: designCanvasStyleToolsBlocked(frame, [around]),
    });
    const selection = designWorkspaceView(workspaceId);
    if (activeToolRef.current !== target.tool || inlineTextEditRef.current?.status === "editing" || designFrameRuntime(workspaceId, frame.file) !== runtime ||
      (!target.whole && (selection.selectedFrame !== frame.file || selection.selectedNodeId !== target.nodeId))) return false;
    if (lock) toast.info(lock.message);
    else if (!marked) otherwise();
    else {
      if (selection.selectedNodeId !== around)
        void selectDesignNode({ workspaceId, folder, frame, nodeId: around, details }).catch(() => {});
      finishInlineTextTool(frame, details, marked);
    }
    return !lock && !!marked;
  };

  /** Starts typing in a text whose words carry styles of their own. False when
   * the layer is no such text; `otherwise` runs when only its file shows that
   * it can't be edited as a whole. */
  const editMarkedText = useLatestCallback((frame: DesignCanvasFrameWire, nodeId: string, otherwise: () => void, whole?: boolean): boolean => {
    if (!newDesignTab || !workspaceId || !folder) return false;
    const tree = designRuntimeFrameState(workspaceId, frame.file)?.snapshot?.tree ?? [];
    const around = designMarkedTextAround(tree, nodeId);
    // An instance's part is read only.
    if (!around || (around !== nodeId && !whole) || isDesignComponentPartNodeId(around)) return false;
    const runtime = designFrameRuntime(workspaceId, frame.file);
    if (!runtime) return false;
    if (returnToUnsavedText(frame.file, around)) return true;
    const target = { nodeId, tool: activeToolRef.current, whole: whole === true };
    const undoing = designHistoryRunning(workspaceId);
    openText(workspaceId, async () => {
      // The words typed before may still be on their way into the frame, and
      // an undo on its way into the file they are read from.
      if (!inlineTextEditRef.current && !undoing) return openMarkedText(workspaceId, frame, runtime, around, target, otherwise);
      const saved = await settledDesignFrame(workspaceId, frame, undoing);
      const current = saved && await settledDesignRuntime(workspaceId, saved);
      return !!saved && !!current && openMarkedText(workspaceId, saved, current, around, target, otherwise);
    });
    return true;
  });

  /** Starts typing once the layer is read. After a save the frame reads it
   * anew, and the letters pressed meanwhile would be commands. */
  const editTextOnceRead = useLatestCallback((frame: DesignCanvasFrameWire, nodeId: string) => {
    if (!workspaceId || returnToUnsavedText(frame.file, nodeId)) return;
    const tool = activeToolRef.current, undoing = designHistoryRunning(workspaceId);
    openText(workspaceId, async () => {
      // An undo is drawn long before it is saved.
      let painted = designHistoryPainted(workspaceId, frame.file) ? designFrameRuntime(workspaceId, frame.file) : null;
      for (let reads = 0; reads < 3; reads++, painted = null) {
        const current = painted ? frame : await settledDesignFrame(workspaceId, frame, undoing);
        const runtime = painted ?? (current && await settledDesignRuntime(workspaceId, current));
        if (!current || !runtime) return false;
        const replaced = () => designFrameRuntime(workspaceId, frame.file) !== runtime;
        const details = await runtime.getNodeDetails(nodeId).catch((readError: unknown) => {
          if (!replaced()) throw readError;
        });
        if (replaced()) continue;
        const selection = designWorkspaceView(workspaceId);
        if (!details || activeToolRef.current !== tool || inlineTextEditRef.current?.status === "editing" ||
          selection.selectedFrame !== frame.file || selection.selectedNodeId !== nodeId) return false;
        if (canEditDesignNodeText(details)) {
          finishInlineTextTool(current, details, undefined, true);
          return true;
        }
        // Its words got styles of their own by then.
        const tree = designRuntimeFrameState(workspaceId, frame.file)?.snapshot?.tree ?? [];
        return newDesignTab && designMarkedTextAround(tree, nodeId) === nodeId && !isDesignComponentPartNodeId(nodeId) &&
          openMarkedText(workspaceId, current, runtime, nodeId, { nodeId, tool, whole: false }, () => {});
      }
      return false;
    });
  });
  editTextOnceReadRef.current = editTextOnceRead;

  /** Runtime glyph paint is suppressed only after the host editor has
   * actually mounted with the same text. Requesting suppression before the
   * editor exists made the node invisible whenever selection readback was
   * slow or failed; in the worst remaining case identical glyphs briefly
   * double-paint instead. */
  const suppressInlineTextGlyphs = useCallback(
    (edit: InlineTextEdit) => {
      if (edit.kind !== "existing" || !workspaceId) return;
      if (edit.marked && !edit.marked.plain) {
        hideDesignMarkedText(edit);
        return;
      }
      void previewDesignNodeTextTransient({
        workspaceId,
        frame: edit.frame,
        sourceVersion: edit.sourceVersion,
        runtime: edit.runtime,
        nodeId: edit.nodeId,
        text: inlineTextDraftRef.current || edit.initialText,
      }).catch(() => {
        // The host editor is still authoritative if a source handoff wins
        // this speculative paint-suppression request.
      });
    },
    [workspaceId],
  );

  /** The field stands where the frame has the text now. */
  const followInlineText = useCallback((edit: ExistingInlineTextEdit, details: DesignRuntimeNodeDetails | null) => {
    if (details) setInlineTextEdit((current) =>
      current?.id === edit.id && current.kind === "existing" && !designGestureRectUnchanged(current.initialDetails.rect, details.rect)
        ? { ...current, initialDetails: details } : current);
  }, []);

  const previewInlineTextDraft = useCallback(
    (edit: InlineTextEdit, text: string, words?: InlineTextWords) => {
      const draft = edit.kind === "existing" && edit.marked ? text : text.slice(0, 10_000);
      inlineTextDraftRef.current = draft;
      inlineTextWordsRef.current = words ?? null;
      if (
        edit.kind !== "existing" ||
        edit.status !== "editing" ||
        !workspaceId
      ) {
        return;
      }
      const queue = inlineTextPreviewRef.current;
      queue.pending = { edit, text: draft, words };
      if (queue.active) return;
      const request = (async () => {
        while (queue.pending) {
          const pending = queue.pending;
          queue.pending = null;
          if (inlineTextEditRef.current?.id !== pending.edit.id) continue;
          const { marked } = pending.edit;
          if (marked && pending.words) {
            if (marked.plain && queue.styled !== pending.edit.id) {
              await clearDesignNodeTextPreviewTransient({ ...pending.edit, workspaceId }).catch(() => {});
              hideDesignMarkedText(pending.edit);
            }
            queue.styled = pending.edit.id;
            followInlineText(pending.edit, await resizeDesignMarkedText(pending.edit, pending.words));
            continue;
          }
          const details = await previewDesignNodeTextTransient({
            workspaceId,
            frame: pending.edit.frame,
            sourceVersion: pending.edit.sourceVersion,
            runtime: pending.edit.runtime,
            nodeId: pending.edit.nodeId,
            text: pending.text,
          }).catch(() => {
            // A source handoff or cancellation invalidates the speculative
            // preview. The uncontrolled editor still owns the visible draft.
            return null;
          });
          if (marked) followInlineText(pending.edit, details);
        }
      })().finally(() => {
        if (queue.active === request) queue.active = null;
      });
      queue.active = request;
    },
    [followInlineText, workspaceId],
  );

  // The save of a text typed in before, or an agent, can load the frame anew
  // while somebody types. The field stays, and the new document hides its
  // letters too. The text can have another place in it.
  useEffect(() => {
    const edit = inlineTextEdit;
    if (!workspaceId || edit?.kind !== "existing" || edit.status !== "editing") return;
    const sourceVersion = designFrameVersionSince(workspaceId, edit.frame, edit.sourceVersion);
    const controller = new AbortController();
    void waitForDesignFrameRuntime(workspaceId, edit.frame, 10_000, { sourceVersion, signal: controller.signal }).then((runtime) => {
      if (!runtime || controller.signal.aborted || (runtime === edit.runtime && sourceVersion === edit.sourceVersion)) return;
      const next = { ...edit, runtime, sourceVersion };
      setInlineTextEdit((current) => current === edit ? next : current);
      void runtime.getNodeDetails(edit.nodeId).then((details) => followInlineText(edit, details), () => {});
      if (runtime === edit.runtime) return;
      const words = inlineTextWordsRef.current;
      inlineTextPreviewRef.current.styled = null;
      if (!words || !next.marked?.plain) suppressInlineTextGlyphs(next);
      if (words) previewInlineTextDraft(next, inlineTextDraftRef.current, words);
    });
    return () => controller.abort();
  }, [followInlineText, frameViews, inlineTextEdit, previewInlineTextDraft, suppressInlineTextGlyphs, workspaceId]);

  // Words can't be saved any more once their frame is deleted, nor unsaved
  // ones once their text is.
  const typedIn = inlineTextEdit?.status === "editing" ? inlineTextEdit.frame : null;
  const unsavedTree = useDesignRuntimeStore((state) => workspaceId && typedIn && inlineTextEdit?.unsaved ? state.byWorkspace[workspaceId]?.frames[typedIn]?.snapshot?.tree : undefined);
  useEffect(() => {
    const edit = inlineTextEditRef.current;
    if (!typedIn || !edit) return;
    const there = frameViews.some((frame) => frame.file === typedIn);
    if (there && (edit.kind === "new" || !unsavedTree || designLayerPathIds(unsavedTree, edit.nodeId).length)) return;
    if (!beginInlineTextCommit(textCommitGuardRef.current, edit, edit.id)) return;
    const draft = inlineTextDraftRef.current;
    setInlineTextEdit(null);
    if (edit.unsaved || draft !== edit.initialText) handOutText(there ? "This text is no longer in the frame" : "This frame is no longer on the page", edit, draft);
  }, [frameViews, typedIn, unsavedTree]);

  // Words typed without a connection are saved once there is one again.
  const connected = useBridgeStatus(folder) === "connected";
  useEffect(() => {
    const save = () => { if (document.activeElement !== inlineTextField()) void saveUnsavedText(true); };
    if (connected) save();
    window.addEventListener("online", save);
    return () => window.removeEventListener("online", save);
  }, [connected, saveUnsavedText]);

  const finishInlineTextEditing = useCallback(
    (edit: InlineTextEdit, measured: { width: number; height: number }) => {
      // Escape keeps what was typed: it ends the edit through the same commit
      // as blur and Cmd/Ctrl+Enter, then the canvas takes the next shortcut.
      commitInlineText(edit, measured);
      activateTool("select");
      // Before the field stops taking keys: it would leave them to nobody.
      viewportRef.current?.focus({ preventScroll: true });
      window.requestAnimationFrame(() => {
        // A rapid double-click can already have opened a new editor. The
        // finished edit must not steal its focus and trigger an immediate blur.
        if (!inlineTextEditRef.current || inlineTextEditRef.current.status !== "editing") {
          viewportRef.current?.focus({ preventScroll: true });
        }
      });
    },
    [activateTool, commitInlineText],
  );

  // Created and edited text settles only when the exact committed document is
  // the *displayed* buffer, not merely when its incoming runtime reports ready.
  // Runtime readback intentionally precedes the two-frame compositor swap. If
  // editor teardown follows that early readback it creates a blank interval;
  // if it follows a durable selection request it can leave host + iframe glyphs
  // painted together. Observe the actual buffer handoff, hide the host glyph in
  // the same microtask, then unmount and persist selection independently.
  useLayoutEffect(() => {
    const edit = inlineTextEdit;
    if (!workspaceId || !folder || !edit?.frame || !edit.sourceVersion || edit.status !== "settling") return;
    // A value changed right after typing makes a version of its own, and only
    // that one is ever displayed.
    const sourceVersion = designFrameVersionSince(workspaceId, edit.frame, edit.sourceVersion);
    const editedFrame = inlineTextSettleFrame(frameViews.filter(isPreparedDesignFrame), { frame: edit.frame, sourceVersion });
    if (!editedFrame) return;
    const viewport = viewportRef.current;
    const frameElement = viewport?.querySelector<HTMLElement>(
      `[data-design-frame="${CSS.escape(editedFrame.file)}"]`,
    );
    if (!frameElement) return;
    let settled = false;
    const settleDisplayedText = () => {
      if (settled) return true;
      const displayed = frameElement.querySelector<HTMLIFrameElement>(
        'iframe[data-design-document-buffer="displayed"]',
      );
      // A style on all of the text is taken over by the document in place.
      const kept = edit.kind === "existing" && edit.runtime !== null && designFrameRuntime(workspaceId, edit.frame!) === edit.runtime;
      const holds = (version?: string) => designFrameVersionHolds(workspaceId, edit.frame!, edit.sourceVersion!, version);
      if (!holds(displayed?.dataset.designDocumentSourceVersion) && !(kept && holds(edit.runtime?.sourceVersion))) {
        return false;
      }
      settled = true;
      if (kept) showDesignMarkedText(edit);
      // An undo can come before the document with the words is shown. Then the
      // one from before them stays, and they were only painted on it.
      if (sourceVersion !== edit.sourceVersion) {
        void waitForDesignFrameRuntime(workspaceId, editedFrame.file, 2_000, { sourceVersion }).then((runtime) => {
          const next = inlineTextEditRef.current;
          if (next && next.id !== edit.id && next.nodeId === edit.nodeId) return;
          // The next edit can have changed that document in place meanwhile.
          return (runtime ?? designFrameRuntime(workspaceId, editedFrame.file))?.clearPreviewText(edit.nodeId);
        }).catch(() => {});
      }
      const editor = frameElement.querySelector<HTMLElement>(
        "[data-design-inline-text-editor]",
      );
      if (editor) {
        editor.style.visibility = "hidden";
        editor.style.pointerEvents = "none";
      }
      setInlineTextEdit((current) =>
        current?.id === edit.id ? null : current,
      );
      if (!inlineTextKeepsSelection(designWorkspaceView(workspaceId), edit) || designPressIsLooking(workspaceId)) return true;
      const exactDetails =
        selectedNodeDetails?.oid === edit.nodeId &&
        selectedNodeDetails.sourceVersion === sourceVersion
          ? selectedNodeDetails
          : undefined;
      void selectDesignNode({
        workspaceId,
        folder,
        frame: editedFrame,
        nodeId: edit.nodeId,
        ...(exactDetails
          ? { details: exactDetails }
          : { forceRuntimeRead: true }),
      }).catch(() => {
        // Local semantic selection remains authoritative. A later exact ready
        // event republishes it if this generation changes again mid-request.
      });
      return true;
    };
    if (settleDisplayedText()) return;
    const observer = new MutationObserver(settleDisplayedText);
    observer.observe(frameElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [
        "data-design-document-buffer",
        "data-design-document-source-version",
      ],
    });
    return () => {
      observer.disconnect();
    };
  }, [folder, frameViews, inlineTextEdit, selectedNodeDetails, workspaceId]);

  const insertAsset = useCallback(
    async (
      frame: DesignCanvasFrameWire,
      assetPath: string,
      point: { x: number; y: number },
    ) => {
      if (!workspaceId) return;
      try {
        await insertDesignAssetCached(workspaceId, {
          frame: frame.file,
          sourceVersion: frame.sourceVersion,
          assetPath,
          x: point.x,
          y: point.y,
        });
      } catch (assetError) {
        toast.error("Couldn’t insert the design asset", {
          description: errorMessage(assetError),
        });
      }
    },
    [workspaceId],
  );

  /** The copies of ⌘D take the selection once they are saved. An arrow key
   * pressed until then is about them, not about what was copied. */
  const followCopies = useCallback((selecting: Promise<boolean>) => {
    if (!workspaceId) return;
    const followed = { selectionEvent: designWorkspaceView(workspaceId).selectionEvent };
    followedCopyRef.current = followed;
    void selecting.catch(() => false).then((selected) => {
      if (followedCopyRef.current === followed) followedCopyRef.current = null;
      const queued = queuedNudgeRef.current, view = designWorkspaceView(workspaceId);
      if (queued?.follows !== followed) return;
      // Nothing was made: the arrow is about what is still selected.
      queuedNudgeRef.current = (selected || view.selectionEvent === followed.selectionEvent) && view.selectedFrame ? { ...queued, follows: undefined, frame: view.selectedFrame, selectionEvent: view.selectionEvent,
        frames: view.selectedTargets.every((target) => !target.nodeId) } : null;
      setNudgeCommitVersion((version) => version + 1);
    });
  }, [workspaceId]);

  const pressWaitingKeys = useCallback((keys: KeyboardEvent[], after: Promise<void> | null, selection?: DesignWorkspaceViewState) => {
    const lifetime = canvasLifetimeRef.current;
    keysAfterArrowRef.current = keys;
    void Promise.resolve(after).then(() => {
      if (!keys.length || keysAfterArrowRef.current !== keys) return;
      if (lifetime !== canvasLifetimeRef.current || (selection && (!workspaceId || !designSelectionUnchangedSince(workspaceId, selection)))) {
        keys.length = 0;
        return;
      }
      for (const key of keys.splice(0)) viewportRef.current?.dispatchEvent(key);
    });
  }, [workspaceId]);

  const nodeCommands = useRef(new AbortController());
  const cancelWaitingCommands = useCallback(() => {
    nodeCommands.current.abort();
    nodeCommands.current = new AbortController();
  }, []);

  const duplicateSelectedNode = useCallback(
    async (duplicateMode: "copy" | "duplicate" = "duplicate"): Promise<boolean> => {
      if (!workspaceId || !folder) return false;
      try {
        const save = applyDesignNodeAction({ workspaceId, folder, signal: nodeCommands.current.signal, action: "duplicate", copy: duplicateMode === "copy" });
        savedEditingSession?.retain(save);
        const copies = (await save)?.copies, { selectedNodeIds } = designWorkspaceView(workspaceId);
        return !!copies && selectedNodeIds.length === copies.length && copies.every((id) => selectedNodeIds.includes(id));
      } catch (error) {
        toast.error(duplicateMode === "copy" ? "Couldn’t copy the element" : "Couldn’t duplicate the element", { id: `design-duplicate:${workspaceId}`, description: errorMessage(error) });
        return false;
      }
    },
    [workspaceId, folder, savedEditingSession],
  );

  const duplicateSelectedFrame = useCallback(
    async (duplicateMode: "copy" | "duplicate" | "independent" = "duplicate", target?: {
      frame: DesignFrameView;
      owner: ReturnType<typeof captureDesignPageOwner>;
      /** A paste: the copy goes to the owner's page, wherever its frame is. */
      anyPage?: boolean;
      /** One of several copies. Who asked for all of them selects them, brings
       * them into view and says what went wrong. */
      among?: { geometry?: DesignFrameGeometryWire };
      /** The frame's source at the copy, since the frame has changed. */
      kept?: string;
    }): Promise<DesignCanvasFrameWire | null> => {
      if (!workspaceId) return null;
      const selected = designWorkspaceView(workspaceId);
      const frameView = target?.frame ?? designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data)
        .find(candidate => candidate.file === selected.selectedFrame);
      const capture = duplicateMode === "independent" ? null : captureDesignFrameComponentCopy(workspaceId, frameView);
      const frame = capture?.frame ?? (duplicateMode === "independent" ? frameView : designPresentedFrame(frameView));
      if (!frame) {
        toast.error(DESIGN_COPY_PREPARING, { id: DESIGN_COPY_PREPARING });
        return null;
      }
      if (capture?.identityUnknown && duplicateMode !== "independent") {
        toast.error("Couldn’t safely duplicate this frame", {
          description: "Component identity is unavailable. Update the Local engine or choose Duplicate as independent frame.",
        });
        return null;
      }
      const componentCopy = capture?.componentCopy;
      const sourceVersion = capture?.sourceVersion ?? (isPreparedDesignFrame(frame) ? frame.sourceVersion : undefined);
      if (capture?.statePreview) toast.info("State-preview copies use Default.");
      if (frameActionPendingRef.current >= 256) {
        toast.error("Let the pending copies finish before adding more");
        return null;
      }
      const owner = target?.owner ?? captureDesignPageOwner(workspaceId);
      if (!isCurrentDesignPageOwner(owner) || (target && !target.anyPage && frame.pageId !== owner.pageId)) {
        toast.error("The frame's page changed before it could be copied.");
        return null;
      }
      const intent = ++frameActionIntentRef.current;
      frameActionPendingRef.current++;
      // Paint the copy where the engine will place it, before the save is
      // answered: the page's frames plus earlier copies still saving.
      const canvasLifetime = canvasLifetimeRef.current;
      const catalog = normalizeDesignPagesSnapshot(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!);
      const pageId = owner.pageId ?? catalog.pages[0]?.id;
      const page = [
        ...designFrameViews(catalog).filter(candidate => candidate.pageId === pageId),
        ...[...pendingFrameCopySlotsRef.current.values()].filter(slot => slot.pageId === pageId),
      ];
      const geometry = target?.among?.geometry ?? designFrameCopyGeometry(page, frame);
      const title = designFrameCopyTitle(frame.title, page.map(item => item.title));
      pendingFrameCopySlotsRef.current.set(intent, { pageId, title, x: geometry.x, y: geometry.y, width: geometry.w, height: geometry.h });
      const kept = target?.kept;
      const article = kept === undefined ? frameElementsRef.current.get(frame.file) : undefined;
      const provisional = article && isPreparedDesignFrame(frame) ? presentDesignFrameCopy({
        workspaceId, frame, article, geometry,
        current: () => isCurrentDesignPageOwner(owner) && canvasLifetimeRef.current === canvasLifetime,
        zoom: (wheelViewportRef.current ?? designWorkspaceView(workspaceId)).zoom,
      }) : null;
      if (provisional) {
        provisionalCopiesRef.current.add(provisional.retire);
        if (!target?.among) revealAgentRects([{ x: geometry.x, y: geometry.y, width: geometry.w, height: geometry.h }]);
      }
      const place = target?.among?.geometry;
      const save = duplicateDesignFrameCached(workspaceId, frame.file, owner.pageId, kept !== undefined
        ? { sourceVersion, geometry: { ...geometry, w: frame.width, h: frame.height }, cutSource: kept, cutTitle: title, cutKind: frame.kind }
        : componentCopy || place ? { sourceVersion, ...(componentCopy ? { componentCopy } : {}), ...(place ? { geometry: place } : {}) } : undefined);
      const pending = { owner, selectionEvent: selected.selectionEvent, frame: frame.file,
        result: save.then(result => result.snapshot.frames.find(candidate => candidate.file === result.frame.file) ?? null) };
      if (!target?.among) pendingFrameCopyRef.current = pending;
      try {
        savedEditingSession?.retain(save);
        const duplicate = await pending.result;
        if (duplicate) provisional?.handoff(duplicate, (file) => frameElementsRef.current.get(file));
        else provisional?.retire();
        if (duplicate && !target?.among && frameActionIntentRef.current === intent && isCurrentDesignPageOwner(owner) &&
          designWorkspaceView(workspaceId).selectionEvent === selected.selectionEvent) {
          // A main's copy is an instance with its own panel; anything else
          // shows what the original showed until the copy reads back.
          if (!componentCopy && kept === undefined) handDesignSelectionPresentation(workspaceId, { frame: frame.file, nodeId: null }, { frame: duplicate.file, nodeId: null });
          void selectDesignFrame(workspaceId, duplicate, { selected: true, reveal: true, owner }).catch(() => {});
        }
        return duplicate;
      } catch (error) {
        provisional?.retire();
        if (target?.among) throw error;
        toast.error(duplicateMode === "copy" ? "Couldn’t copy the frame" : "Couldn’t duplicate the frame", { description: errorMessage(error) });
        return null;
      } finally {
        if (provisional) provisionalCopiesRef.current.delete(provisional.retire);
        pendingFrameCopySlotsRef.current.delete(intent);
        frameActionPendingRef.current--;
        if (pendingFrameCopyRef.current === pending) pendingFrameCopyRef.current = null;
      }
    },
    [workspaceId, savedEditingSession, revealAgentRects],
  );

  /** ⌘D for several frames, or layers of several: one change, one Undo. */
  const duplicateAcrossFrames = useCallback((): boolean => {
    const selection = newDesignTab && workspaceId && folder ? designAcrossSelection(workspaceId) : null;
    if (!selection) return false;
    const id = workspaceId!, { partly } = selection, owner = captureDesignPageOwner(id);
    // From left to right, so that without a place of their own they keep their order too.
    const whole = [...selection.whole].sort((a, b) => a.x - b.x || a.y - b.y);
    if (partly.some(({ nodeIds }) => nodeIds.some(isDesignComponentPartNodeId))) {
      toast.error("Couldn’t duplicate everything", { description: errorMessage(new DesignComponentPartWriteError()) });
      return true;
    }
    const sources = whole.map((frame) => designPresentedFrame(frame));
    if (sources.some((frame) => !frame) || partly.some(({ frame }) => !isPreparedDesignFrame(frame))) {
      toast.error(DESIGN_COPY_PREPARING, { id: DESIGN_COPY_PREPARING });
      return true;
    }
    const page = [...designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(id).data).filter(({ pageId }) => pageId === owner.pageId),
      ...[...pendingFrameCopySlotsRef.current.values()].filter(({ pageId }) => pageId === owner.pageId)];
    const places = whole.length && getActiveBridge()?.supportsEngineCapability?.(DESIGN_COPY_PLACEMENT_CAPABILITY, id)
      ? designFramesCopyGeometry(page, whole) : [];
    const { selectionEvent, selectedTargets: originals } = designWorkspaceView(id), intent = ++acrossCopyIntentRef.current;
    const saves = [
      ...whole.map(async (frame, index) => {
        const copy = await duplicateSelectedFrame("duplicate", { frame, owner, among: { geometry: places[index] } });
        return copy && { targets: [{ frame: copy.file }], edit: { frame: copy.file, before: DESIGN_NO_PLACE, after: designGroupedPlace(frameGeometry(copy)) } };
      }),
      ...partly.map(async ({ frame, nodeIds }) => {
        const done = await applyDesignNodeAction({ workspaceId: id, folder: folder!, action: "duplicate", layers: { frame: frame.file, nodeIds } });
        return done && { targets: done.copies.map((nodeId) => ({ frame: frame.file, nodeId })), edit: done.edit };
      }),
    ];
    if (places.length) revealAgentRects([designBoundsOf(places.map(({ x, y, w, h }) => ({ x, y, width: w, height: h })))!]);
    const saving = Promise.allSettled(saves).then((all) => {
      const failed = all.find((save) => save.status === "rejected");
      if (failed) toast.error("Couldn’t duplicate everything", { description: errorMessage(failed.reason) });
      return all.flatMap((save) => save.status === "fulfilled" && save.value ? [save.value] : []);
    });
    rememberDesignEditGroup(id, saving.then((done) => done.map(({ edit }) => edit)),
      saving.then((done) => ({ undo: originals, redo: done.flatMap(({ targets }) => targets) })));
    savedEditingSession?.retain(saving);
    const selecting = saving.then(async (done) => {
      if (!done.length || acrossCopyIntentRef.current !== intent || !isCurrentDesignPageOwner(owner) || designWorkspaceView(id).selectionEvent !== selectionEvent) return false;
      await selectDesignTargets({ workspaceId: id, folder: folder!, owner, targets: done.flatMap(({ targets }) => targets), ...designSelectsWhatItMade(id) }).catch(() => {});
      return true;
    });
    const copying = { owner, selectionEvent, selecting };
    acrossCopyRef.current = copying;
    void selecting.finally(() => { if (acrossCopyRef.current === copying) acrossCopyRef.current = null; });
    followCopies(selecting);
    return true;
  }, [workspaceId, folder, newDesignTab, duplicateSelectedFrame, followCopies, revealAgentRects, savedEditingSession]);

  const deleteSelectedFrame = useCallback(async (frame: DesignCanvasFrameWire) => {
    const pending = pendingFrameCopyRef.current;
    if (workspaceId && pending?.frame === frame.file && isCurrentDesignPageOwner(pending.owner) &&
      pending.selectionEvent === designWorkspaceView(workspaceId).selectionEvent) {
      // Delete follows the latest copy command even before its file exists.
      // A fresh explicit selection of the original retires that follow intent.
      frameActionIntentRef.current++;
      pendingFrameCopyRef.current = null;
      useDesignWorkspaceUiStore.getState().setSelection(workspaceId, frame.file, null, undefined, { owner: pending.owner });
      const copy = await pending.result.catch(() => null);
      if (copy && isCurrentDesignPageOwner(pending.owner)) await onDeleteFrame(copy);
      return;
    }
    await onDeleteFrame(frame);
  }, [workspaceId, onDeleteFrame]);

  const boundDelete = useDesignBoundDelete(workspaceId, active);
  const { ask: askBoundDelete, confirmable: boundDeleteConfirmable } = boundDelete;
  const deleteSelectedNode = useCallback(async (confirmed?: DesignPendingDeletion, cut?: DesignWorkspaceViewState) => {
    if (!workspaceId || !folder) return;
    // Before any branch that deletes: a confirmation must be this
    // workspace's, for the selection it asked about, on the active surface.
    if (confirmed && !boundDeleteConfirmable(confirmed)) return;
    const selected = cut ?? designWorkspaceView(workspaceId);
    const frame = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames.find(candidate => candidate.file === selected.selectedFrame);
    if (frame?.kind === "text") {
      await deleteSelectedFrame(frame);
      return;
    }
    // A main's layer that controls drive (or one holding such layers) is
    // deleted only once a person confirms; the selection stays meanwhile.
    if (!confirmed && frame && typeof frame.sourceVersion === "string") {
      const tree = useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[frame.file]?.snapshot?.tree ?? [];
      const nodeIds = selected.selectedNodeIds.length ? selected.selectedNodeIds : selected.selectedNodeId ? [selected.selectedNodeId] : [];
      const controls = designDeleteBoundControls(workspaceId, frame as never, tree, nodeIds);
      // Confirmation belongs only to the selection it describes.
      if (controls.length && cut && !designSelectionUnchangedSince(workspaceId, cut)) return;
      const pending = controls.length ? captureDesignPendingDeletion(workspaceId) : null;
      if (pending) {
        askBoundDelete(controls, pending);
        return;
      }
    }
    try {
      const save = applyDesignNodeAction({ workspaceId, folder, signal: nodeCommands.current.signal, action: "delete", cut, ...(confirmed ? { expect: confirmed } : {}) });
      savedEditingSession?.retain(save);
      await save;
    } catch (error) {
      toast.error("Couldn’t delete the element", { id: `design-delete:${workspaceId}`, description: errorMessage(error) });
    }
  }, [workspaceId, folder, boundDeleteConfirmable, askBoundDelete, deleteSelectedFrame, savedEditingSession]);

  /** What is selected in several frames goes together, or all of it stays.
   * False when one frame has it all. */
  const deleteAcrossFrames = useCallback((confirmed?: DesignPendingDeletion): boolean => {
    const selection = newDesignTab && workspaceId && folder ? designAcrossSelection(workspaceId) : null;
    if (!selection || !workspaceId || !folder) return false;
    const { selectedFrame, selectionEvent, selectedTargets: deleted } = designWorkspaceView(workspaceId), copying = acrossCopyRef.current;
    if (copying && copying.selectionEvent === selectionEvent && isCurrentDesignPageOwner(copying.owner)) {
      // Delete right after ⌘D is about the copies, which don't exist yet.
      void copying.selecting.then((selected) => { if (selected) deleteAcrossFramesRef.current(); });
      return true;
    }
    const { whole, partly } = selection;
    const runtime = useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames;
    const treeOf = (file: string) => runtime?.[file]?.snapshot?.tree;
    // One of them is still being read.
    if (partly.some(({ frame }) => !treeOf(frame.file))) return true;
    if (partly.some(({ nodeIds }) => nodeIds.some(isDesignComponentPartNodeId))) {
      toast.error("Couldn’t delete everything", { description: errorMessage(new DesignComponentPartWriteError()) });
      return true;
    }
    const controls = [...new Set(partly.flatMap(({ frame, nodeIds }) => designDeleteBoundControls(workspaceId, frame as never, treeOf(frame.file)!, nodeIds)))];
    const pending = controls.length && !confirmed ? captureDesignPendingDeletion(workspaceId) : null;
    if (pending) {
      askBoundDelete(controls, pending);
      return true;
    }
    if (whole.length) void selectDesignTargets({ workspaceId, folder, explicit: false, targets: whole.map(({ file }) => ({ frame: file })) }).catch(() => {});
    else void selectDesignFrame(workspaceId, (partly.find(({ frame }) => frame.file === selectedFrame) ?? partly[0]!).frame, { removed: true }).catch(() => {});
    const edits: DesignGroupedEdit[] = [];
    const save = (async () => {
      for (const { frame, nodeIds } of partly) {
        const done = await applyDesignNodeAction({ workspaceId, folder, action: "delete", layers: { frame: frame.file, nodeIds } });
        if (done) edits.push(done.edit);
      }
      // A main last: by then its instances may be gone, and nobody has to be asked.
      const isMain = (frame: DesignFrameView) => "component" in frame && Boolean(frame.component);
      await onDeleteFrame(...whole.filter((frame) => !isMain(frame)), ...whole.filter(isMain));
      const left = new Set(designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data).map(({ file }) => file));
      for (const frame of whole) if (!left.has(frame.file)) edits.push({ frame: frame.file, before: designGroupedPlace(frameGeometry(frame)), after: DESIGN_NO_PLACE });
    })();
    // One save after the other: an undo waits until all of them are through.
    holdDesignHistory(workspaceId, save);
    rememberDesignEditGroup(workspaceId, save.then(() => edits, () => edits), Promise.resolve({ undo: deleted, redo: [] }));
    savedEditingSession?.retain(save);
    void save.catch((error: unknown) => toast.error("Couldn’t delete everything", { description: errorMessage(error) }));
    return true;
  }, [workspaceId, folder, newDesignTab, askBoundDelete, onDeleteFrame, savedEditingSession]);
  deleteAcrossFramesRef.current = deleteAcrossFrames;

  const navigateToNode = useCallback(
    (nodeId: string) => {
      if (!workspaceId || !folder || !selectedFrame) return;
      void selectDesignNode({
        workspaceId,
        folder,
        frame: selectedFrame,
        nodeId,
      }).catch((selectionError) => {
        toast.error("Couldn’t navigate to that design layer", {
          description: errorMessage(selectionError),
        });
      });
    },
    [folder, selectedFrame, workspaceId],
  );

  // Canvas frame movement depends on confirmed metadata, not the document's
  // loading state. Held keys produce one write and undo step on release;
  // Escape, blur and owner changes restore the confirmed geometry.
  const nudgeSelectedFrames = useCallback(
    (files: readonly string[], deltaX: number, deltaY: number, stack?: DesignStackKey): boolean => {
      const viewport = viewportRef.current;
      if (!workspaceId || !selectedFrame || !viewport) return false;
      const selection = designWorkspaceView(workspaceId);
      const selectionKey = [...files].sort().join("\0");
      const previous = nudgeGestureRef.current;
      if (previous && (previous.mode !== "frames" || previous.selectionKey !== selectionKey ||
        !isCurrentDesignPageOwner(previous.owner) || previous.selectionEvent !== selection.selectionEvent)) {
        previous.retired = true;
        return true;
      }
      let gesture = previous?.mode === "frames" ? previous : null;
      if (!gesture) {
        const confirmed = new Map(designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data).map((frame) => [frame.file, frame]));
        const heights = stack && designFramesStacked(frameViewsRef.current.flatMap(({ file }) => confirmed.get(file) ?? []),
          new Set(files), stack, DESIGN_MAX_FRAMES_PER_PAGE);
        if (heights === null || (heights && heights.size > DESIGN_FRAMES_MOVE_LIMIT)) {
          toast.error("Too many frames lie on top of each other", { description: "Nothing was changed. Move some of them apart first." });
          return true;
        }
        const moving = heights ? [...heights.keys()] : files;
        const members = moving.flatMap((file) => {
          const frame = confirmed.get(file);
          const element = frameElementsRef.current.get(file) ?? null;
          const key = `${canvasDocumentOwner}\0${file}`;
          return frame && !frameGeometryPreviewsRef.current.has(key)
            ? [{ file, key, start: frameGeometry(frame), element, preview: { geometry: { ...frameGeometry(frame), z: heights?.get(file) ?? frame.z }, settled: false } }]
            : [];
        });
        // A deleted frame or pending move keeps the whole selection in place.
        // Offscreen members move from metadata without needing DOM residency.
        if (!members.length || members.length !== moving.length) return true;
        gesture = {
          mode: "frames", frame: selectedFrame, selectionKey, members, dx: 0, dy: 0, stacked: Boolean(stack),
          owner: captureDesignPageOwner(workspaceId), selectionEvent: selection.selectionEvent,
          lifetime: nudgeLifetimeRef.current, canvasLifetime: canvasLifetimeRef.current, retired: false,
          runtime: null, runtimeRevision: undefined, theme: selection.activeTheme,
        };
      }
      const current = gesture;
      current.dx += deltaX;
      current.dy += deltaY;
      for (const member of current.members) {
        member.preview.geometry = {
          ...member.preview.geometry,
          x: Math.max(-DESIGN_FRAME_COORDINATE_LIMIT, Math.min(DESIGN_FRAME_COORDINATE_LIMIT, member.start.x + current.dx)),
          y: Math.max(-DESIGN_FRAME_COORDINATE_LIMIT, Math.min(DESIGN_FRAME_COORDINATE_LIMIT, member.start.y + current.dy)),
        };
        frameGeometryPreviewsRef.current.set(member.key, member.preview);
        member.element = frameElementsRef.current.get(member.file) ?? null;
        if (member.element) paintFrameGeometry(member.element, member.preview.geometry);
      }
      frameNudgeChrome.hold(current.members.map((member) => member.element));
      nudgeGestureRef.current = current;
      refreshFrameResidency();
      return true;
    },
    [canvasDocumentOwner, selectedFrame, workspaceId, refreshFrameResidency, frameNudgeChrome],
  );

  const nudgeSelectedNode = useCallback(
    (deltaX: number, deltaY: number, keys: readonly (DesignOrderKey | DesignStackKey)[] | "resize", held = false) => {
      if (!workspaceId || !selectedDescription) return false;
      if (gestureCancelRef.current) return true;
      const selection = designWorkspaceView(workspaceId);
      if (keys === "resize" && selection.selectedNodeIds.length !== 1) return false;
      if (selection.selectedNodeIds.some(isDesignComponentPartNodeId)) return true;
      const followed = followedCopyRef.current?.selectionEvent === selection.selectionEvent ? followedCopyRef.current : null;
      const wait = () => {
        const previous = queuedNudgeRef.current;
        const queued = previous && previous.selectionEvent === selection.selectionEvent && previous.lifetime === nudgeLifetimeRef.current && previous.frame === selectedDescription.file && previous.theme === selection.activeTheme && isCurrentDesignPageOwner(previous.owner) ? previous : {
          owner: captureDesignPageOwner(workspaceId), frame: selectedDescription.file,
          selectionEvent: selection.selectionEvent, lifetime: nudgeLifetimeRef.current, theme: selection.activeTheme,
          frames: selection.selectedTargets.every((target) => !target.nodeId),
          dx: 0, dy: 0, dw: 0, dh: 0, keys: [], released: false,
        };
        if (keys === "resize") {
          queued.dw += deltaX;
          queued.dh += deltaY;
        } else {
          queued.dx += deltaX;
          queued.dy += deltaY;
          if (!held || !queued.keys.length) queued.keys.push(...keys);
        }
        queued.released = false;
        if (followed) queued.follows = followed;
        queuedNudgeRef.current = queued;
        return queued;
      };
      if (followed || nudgeCommitRef.current || queuedNudgeRef.current || pendingEdits) return !!wait();
      if (!selectedFrame) {
        // A file notice can leave just the last confirmed picture. Keep the
        // keys for that version, but never measure or edit from the picture.
        const shown = designPresentedFrame(selectedDescription);
        if (!shown || !selection.selectedTargets.length) return false;
        wait().sourceVersion = shown.sourceVersion;
        return true;
      }
      const roots = designSelectionMutationTargets(selection.selectedTargets, new Map([[selectedFrame.file, selectedRuntimeTree]]));
      if (!roots.length) return false;
      if (keys !== "resize" && roots.every((target) => !target.nodeId))
        return nudgeSelectedFrames(roots.map((target) => target.frame), deltaX, deltaY, keys.filter(isDesignStackKey).at(-1));
      if (roots.some((target) => target.frame !== selectedFrame.file)) {
        tellMixedMove();
        return true;
      }
      const runtime = designFrameRuntime(workspaceId, selectedFrame.file);
      if (!runtime || runtime.sourceVersion !== selectedFrame.sourceVersion) {
        // A change that was just saved is still being shown.
        const queued = wait();
        void waitForDesignFrameRuntime(workspaceId, selectedFrame.file, 2_000, { sourceVersion: selectedFrame.sourceVersion }).catch(() => null).then((ready) => {
          if (ready) setNudgeCommitVersion((version) => version + 1);
          else if (queuedNudgeRef.current === queued) {
            queuedNudgeRef.current = null;
            toast.error("Wait for the selected scene to finish loading");
          }
        });
        return true;
      }
      const previous = nudgeGestureRef.current;
      if (previous && (previous.frame.sourceVersion !== selectedFrame.sourceVersion || !isCurrentDesignPageOwner(previous.owner) || previous.selectionEvent !== selection.selectionEvent)) {
        previous.retired = true;
        return true;
      }
      const runtimeState = useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[selectedFrame.file];
      const context = { owner: captureDesignPageOwner(workspaceId), selectionEvent: selection.selectionEvent, lifetime: nudgeLifetimeRef.current, canvasLifetime: canvasLifetimeRef.current, retired: false, runtime, runtimeRevision: runtimeState?.snapshot?.revision, theme: selection.activeTheme };
      if (!selectedNodeDetails) return false;
      if (roots.length > 1) {
        const known = new Set<string>();
        const pending = [...selectedRuntimeTree];
        while (pending.length) { const node = pending.pop()!; known.add(node.oid); pending.push(...node.children); }
        if (runtimeState?.sourceVersion !== selectedFrame.sourceVersion || selection.selectedTargets.some((target) => target.nodeId && !known.has(target.nodeId))) {
          toast.error("The selected ancestry is not ready", { description: "Nothing was moved; select fewer layers or wait for this scene to refresh." });
          return true;
        }
      }
      const topLevelIds = roots.flatMap((target) => target.nodeId ? [target.nodeId] : []);
      const detailsById = new Map(
        selectedNodeDetailsList.map((details) => [details.oid, details]),
      );
      const nodes = topLevelIds.flatMap((nodeId) => {
        const details = detailsById.get(nodeId);
        return details
          ? [
              {
                nodeId,
                details,
              },
            ]
          : [];
      });
      if (nodes.length !== topLevelIds.length || nodes.some((node) => node.details.sourceVersion !== selectedFrame.sourceVersion)) {
        toast.error("Wait for the selected layers to finish loading", { description: "Nothing was moved." });
        return true;
      }
      if (keys === "resize") {
        if (!designLayerIsDrawn(selectedNodeDetails)) return true;
        const bound = designBoundSizeAxes(workspaceId, selectedFrame, selectedNodeDetails.oid);
        if (bound.width) deltaX = 0;
        if (bound.height) deltaY = 0;
        if (!deltaX && !deltaY) return true;
        // Rotation enlarges the bounding box, but the first step must start
        // from the layer's own size.
        const box = designSelectionBox(selectedNodeDetails);
        const gesture: NonNullable<typeof nudgeGestureRef.current> =
          previous?.mode === "resize" && previous.frame.file === selectedFrame.file && previous.nodeId === selectedNodeDetails.oid
            ? previous
            : {
                ...context, mode: "resize", details: selectedNodeDetails, frame: selectedFrame, nodeId: selectedNodeDetails.oid,
                width: Math.max(1, box.width), height: Math.max(1, box.height), dw: 0, dh: 0,
              };
        gesture.dw += deltaX;
        gesture.dh += deltaY;
        nudgeGestureRef.current = gesture;
        setSelectionOverlaySuppressed(true);
        gesture.pending = previewDesignNodeStylesTransient({
          workspaceId, frame: gesture.frame.file, sourceVersion: gesture.frame.sourceVersion, nodeId: gesture.nodeId,
          styles: preserveDesignLayoutPins(gesture.details, designKeyboardResizeStyles(workspaceId, gesture)),
        }).catch(() => {});
        return true;
      }
      const selectionKey = nodes.map((node) => node.nodeId).join("\u0000");
      const current = nudgeGestureRef.current;
      const stacked = keys.some(isDesignStackKey), details = nodes.map((node) => node.details);
      // A layer in a row or a column has its place from its parent.
      if (stacked && !designLayersStandFree(details, selectedRuntimeTree)) return false;
      if (stacked || (newDesignTab && designLayersAreOrdered(details, selectedRuntimeTree))) {
        type Ordering = Extract<NonNullable<typeof nudgeGestureRef.current>, { mode: "order" }>;
        let ordering = current?.mode === "order" && current.selectionKey === selectionKey ? current : null;
        if (!ordering) {
          const started: Ordering = {
            ...context, mode: "order", frame: selectedFrame, selectionKey,
            order: startDesignOrderKeys({
              workspaceId, frame: selectedFrame, nodeIds: topLevelIds,
              isCurrent: () => !started.retired && started.canvasLifetime === canvasLifetimeRef.current,
              paint: (geometries) => {
                for (const geometry of geometries) {
                  const overlay = frameElementsRef.current.get(selectedFrame.file)?.querySelector<HTMLElement>(`[data-design-element-overlay="${CSS.escape(geometry.oid)}"]`);
                  if (overlay) paintDesignNodeOverlayGeometry(overlay, designSelectionOverlayFrame(designSelectionBox(geometry)));
                }
              },
              failed: (error) => toast.error("Couldn’t change the order", { description: errorMessage(error) }),
            }),
          };
          ordering = started;
          nudgeGestureRef.current = started;
          setChangingOrder(true);
        }
        for (const key of keys) ordering.order.step(key, held);
        return true;
      }
      const gesture: NonNullable<typeof nudgeGestureRef.current> =
        current?.mode === "move" &&
        current.frame.file === selectedFrame.file &&
        current.selectionKey === selectionKey &&
        current.selectionEvent === selection.selectionEvent
          ? current
          : {
              mode: "move" as const,
              frame: selectedFrame,
              selectionKey,
              nodes,
              dx: 0,
              dy: 0,
              ...context,
            };
      gesture.dx += deltaX;
      gesture.dy += deltaY;
      let updates;
      try {
        updates = gesture.nodes.map((node) => ({ nodeId: node.nodeId, styles: designNodeMovementStyles(node.details, { x: gesture.dx, y: gesture.dy }) }));
      } catch (error) {
        toast.error("This selection cannot be moved safely", { description: errorMessage(error) });
        return true;
      }
      nudgeGestureRef.current = gesture;
      setSelectionOverlaySuppressed(true);
      gesture.pending = Promise.all([
        gesture.pending,
        ...updates.map((node) =>
          previewDesignNodeStylesTransient({
            workspaceId,
            frame: gesture.frame.file,
            sourceVersion: gesture.frame.sourceVersion,
            nodeId: node.nodeId,
            styles: node.styles,
          }),
        ),
      ]).catch(() => {});
      return true;
    },
    [
      selectedFrame,
      selectedDescription,
      selectedNodeDetails,
      selectedNodeDetailsList,
      selectedRuntimeTree,
      nudgeSelectedFrames,
      newDesignTab,
      pendingEdits,
      workspaceId,
    ],
  );

  const finishNodeNudge = useCallback((cancelled = false) => {
    if (cancelled) {
      queuedNudgeRef.current = null;
      frameNudgeChrome.release();
    }
    else if (queuedNudgeRef.current) queuedNudgeRef.current.released = true;
    const gesture = nudgeGestureRef.current;
    nudgeGestureRef.current = null;
    if (!gesture || !workspaceId) {
      setSelectionOverlaySuppressed(false);
      return;
    }
    gesture.retired ||= cancelled || gesture.lifetime !== nudgeLifetimeRef.current || designWorkspaceView(workspaceId).selectionEvent !== gesture.selectionEvent;
    if (gesture.mode === "order") {
      const settled: Promise<void> = (gesture.retired ? gesture.order.cancel() : gesture.order.finish()).finally(() => {
        if (nudgeCommitRef.current === settled) nudgeCommitRef.current = null;
        if (nudgeGestureRef.current?.mode !== "order") setChangingOrder(false);
        setNudgeCommitVersion((version) => version + 1);
      });
      nudgeCommitRef.current = settled;
      savedEditingSession?.retain(settled);
      return;
    }
    // Canvas frames move by metadata alone. Layer edits retain the exact live
    // document and layout revision they previewed in.
    const ownsCanvas = () => !gesture.retired && gesture.canvasLifetime === canvasLifetimeRef.current &&
      isCurrentDesignPageOwner(gesture.owner);
    const isCurrent = () => ownsCanvas() &&
      (gesture.mode === "frames" || (
        designWorkspaceView(workspaceId).activeTheme === gesture.theme &&
        gesture.runtime?.isActive?.() === true &&
        designFrameRuntime(workspaceId, gesture.frame.file) === gesture.runtime &&
        useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[gesture.frame.file]?.snapshot?.revision === gesture.runtimeRevision));
    const restore = async () => {
      if (gesture.mode === "frames") {
        const confirmed = designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data);
        for (const member of gesture.members) {
          if (frameGeometryPreviewsRef.current.get(member.key) !== member.preview) continue;
          frameGeometryPreviewsRef.current.delete(member.key);
          const frame = confirmed?.find((candidate) => candidate.file === member.file);
          member.element = frameElementsRef.current.get(member.file) ?? null;
          if (member.element?.isConnected && isCurrentDesignPageOwner(gesture.owner))
            paintFrameGeometry(member.element, frame ? frameGeometry(frame) : member.start);
        }
        refreshFrameResidency();
      } else if (!nudgeGestureRef.current && !gestureCancelRef.current && gesture.runtime &&
        designFrameRuntime(workspaceId, gesture.frame.file) === gesture.runtime && gesture.runtime.sourceVersion === gesture.frame.sourceVersion) {
        const ids = gesture.mode === "move" ? gesture.nodes.map((node) => node.nodeId) : [gesture.nodeId];
        await Promise.all(ids.map((nodeId) => {
          clearDesignLivePreview(workspaceId, gesture.frame.file, nodeId);
          return gesture.runtime!.clearPreviewStyles(nodeId).catch(() => {});
        }));
      }
    };
    const pending = (async () => {
      await gesture.pending;
      // Our own write can reach the watcher between preview and keyup.
      // Wait before entering the mutation lane, which defers file notices.
      if (gesture.mode !== "frames" && ownsCanvas()) {
        const preparation = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.preparation;
        if (preparation && !preparation.current.includes(gesture.frame.file)) {
          const frame = await settledDesignFrame(workspaceId, gesture.frame);
          if (frame?.sourceVersion !== gesture.frame.sourceVersion) throw new Error("The frame changed during the move. Try again.");
        }
      }
      if (!isCurrent() || (gesture.mode !== "resize" && gesture.dx === 0 && gesture.dy === 0 && !(gesture.mode === "frames" && gesture.stacked))) {
        if (isCurrent() && queuedNudgeRef.current) queuedNudgeRef.current.sourceVersion = gesture.frame.sourceVersion;
        await restore();
        return;
      }
      if (gesture.mode === "frames") {
        const moved = await moveDesignFramesCached(workspaceId, gesture.members.map((member) => ({
          frame: member.file, from: member.start, to: member.preview.geometry,
        })));
        const queued = queuedNudgeRef.current;
        if (queued) queued.sourceVersion = moved.frames.find((frame) => frame.file === queued.frame)?.sourceVersion;
        await restore();
        return;
      }
      const updates = gesture.mode === "move"
        ? gesture.nodes.map((node) => ({ nodeId: node.nodeId, styles: designNodeMovementStyles(node.details, { x: gesture.dx, y: gesture.dy }) }))
        : [{ nodeId: gesture.nodeId, styles: preserveDesignLayoutPins(gesture.details, designKeyboardResizeStyles(workspaceId, gesture)) }];
      const operations: DesignOperation[] = updates.map((update) => ({ operationId: crypto.randomUUID(), type: "node.set-styles", nodeId: update.nodeId, styles: update.styles, scope: "auto", responsiveContext: "base", stateContext: "default" }));
      const result = await applyDesignEditCached(workspaceId, gesture.frame, { schemaVersion: 1, transactionId: `desktop:${crypto.randomUUID()}`, actor: { kind: "human", id: "desktop" }, intent: `Move ${updates.length} selected layers`, createdAt: Date.now(), operations }, {
        movementGuard: { sourceVersion: gesture.frame.sourceVersion, geometry: frameGeometry(gesture.frame) },
        isCurrent,
      });
      const queued = queuedNudgeRef.current;
      if (queued) queued.sourceVersion = result.snapshot?.frames.find((frame) => frame.file === queued.frame)?.sourceVersion;
    })().catch(async (error) => {
      queuedNudgeRef.current = null;
      await restore();
      if (ownsCanvas()) tellNudgeFailure(workspaceId, errorMessage(error));
    }).finally(() => {
      if (nudgeCommitRef.current === pending) nudgeCommitRef.current = null;
      if (!nudgeGestureRef.current) setSelectionOverlaySuppressed(false);
      setNudgeCommitVersion((version) => version + 1);
    });
    nudgeCommitRef.current = pending;
    savedEditingSession?.retain(pending);
  }, [workspaceId, savedEditingSession, refreshFrameResidency, frameNudgeChrome]);

  useEffect(() => {
    const queued = queuedNudgeRef.current;
    if (!queued || queued.follows || nudgeCommitRef.current || !workspaceId) return;
    const selection = designWorkspaceView(workspaceId);
    if (!active || !isCurrentDesignPageOwner(queued.owner) || queued.lifetime !== nudgeLifetimeRef.current ||
      queued.selectionEvent !== selection.selectionEvent || queued.theme !== selection.activeTheme ||
      selectedDescription?.file !== queued.frame) {
      queuedNudgeRef.current = null;
      return;
    }
    const snapshot = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
    if (!selectedFrame) {
      if (designFramePreparationProblem(snapshot, selectedDescription)) queuedNudgeRef.current = null;
      return;
    }
    const confirmed = snapshot?.frames.find((frame) => frame.file === queued.frame);
    if (!confirmed) return;
    if (!queued.sourceVersion) {
      if (pendingEdits || selectedFrame.sourceVersion !== confirmed.sourceVersion) return;
      queued.sourceVersion = confirmed.sourceVersion;
    }
    if (confirmed.sourceVersion !== queued.sourceVersion) {
      queuedNudgeRef.current = null;
      tellNudgeFailure(workspaceId, "The frame changed during the move. Try again.");
      return;
    }
    if (selectedFrame.sourceVersion !== queued.sourceVersion) return;
    if (!queued.frames && (designFrameRuntime(workspaceId, queued.frame)?.sourceVersion !== queued.sourceVersion ||
      (selection.selectedTargets.some((target) => target.nodeId) &&
        selection.selectedTargets.some((target) => target.nodeId && !selectedNodeDetailsList.some((details) => details.oid === target.nodeId && details.sourceVersion === queued.sourceVersion))))) return;
    queuedNudgeRef.current = null;
    const stack = queued.keys.filter(isDesignStackKey), arrows = queued.keys.filter((key) => !isDesignStackKey(key));
    const resize = queued.dw || queued.dh;
    if (arrows.length) {
      nudgeSelectedNode(queued.dx, queued.dy, arrows);
      if (queued.released || resize) finishNodeNudge();
    }
    if (resize && nudgeSelectedNode(queued.dw, queued.dh, "resize") && queued.released) finishNodeNudge();
    // An arrow still held goes on, so the other key has to be pressed again.
    if (stack.length && !nudgeGestureRef.current && nudgeSelectedNode(0, 0, stack)) finishNodeNudge();
    if (queued.then?.length) pressWaitingKeys(queued.then, nudgeCommitRef.current, selection);
  }, [active, workspaceId, nudgeCommitVersion, selectedDescription, selectedFrame, selectedNodeDetailsList, pendingEdits, nudgeSelectedNode, finishNodeNudge, pressWaitingKeys]);

  // A drag of several layers, let go while a save before it still ran.
  const dropWaitingMoveRef = useRef<(() => void) | null>(null);
  /** A drag let go while a save before it still ran, until its layers have
   * their place: a copy or a deletion made meanwhile comes after it. */
  const waitedMoveRef = useRef<Promise<void> | null>(null);

  // An arrow key that still waits for a save has written nothing: Undo drops
  // it, or the copy that waits behind it, and there is nothing to redo. The
  // same goes for a drag that waits.
  useEffect(() => {
    if (!active || !workspaceId) return;
    const undoKey = (keys: KeyboardEvent[]) => {
      if (keys.pop()?.type === "keyup") keys.pop();
    };
    return answerWaitingDesignHistory(workspaceId, (direction) => {
      if (keysAfterArrowRef.current.length) {
        if (direction === "undo") undoKey(keysAfterArrowRef.current);
        return true;
      }
      if (dropWaitingMoveRef.current) {
        if (direction === "undo") {
          dropWaitingMoveRef.current();
          dropWaitingMoveRef.current = null;
        }
        return true;
      }
      const queued = queuedNudgeRef.current;
      if (!queued || !isCurrentDesignPageOwner(queued.owner) || queued.lifetime !== nudgeLifetimeRef.current ||
        queued.selectionEvent !== designWorkspaceView(workspaceId).selectionEvent) return false;
      if (direction === "undo") {
        if (queued.then?.length) undoKey(queued.then);
        else queuedNudgeRef.current = null;
      }
      return true;
    });
  }, [active, workspaceId]);

  /** Move/resize previews paint one node; release publishes one engine write. */
  /** Frames and layers of different frames don't move together. A click on one
   * of them still picks it, or takes it out. */
  const refuseMixedMove = useCallback((event: React.PointerEvent<HTMLElement>, onClick: () => void) => {
    gestureCancelRef.current?.();
    gestureCancelRef.current = beginDesignClickGesture({
      event,
      onClick: () => { gestureCancelRef.current = null; onClick(); },
      onEnd: (moved) => {
        gestureCancelRef.current = null;
        if (moved) tellMixedMove();
      },
    });
  }, []);

  /** Several selected frames follow the pointer together, snap as one box
   * and commit in one canvas write and one undo step. A click that moves
   * nothing picks the `pressed` one alone. */
  const startFrameGroupMove = useCallback(
    (event: React.PointerEvent<HTMLElement>, files: readonly string[], pressed: DesignFrameView) => {
      const viewport = viewportRef.current;
      if (!workspaceId || !viewport) return;
      const confirmed = designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data ?? snapshot);
      const wanted = new Set(files);
      const members = confirmed
        .filter((frame) => wanted.has(frame.file))
        .map((frame) => ({
          frame,
          key: `${canvasDocumentOwner}\0${frame.file}`,
          start: frameGeometry(frame),
          element: frameElementsRef.current.get(frame.file) ?? null,
        }));
      if (members.length < 2 || members.length !== wanted.size) return;
      // A previous move of one of these frames is still being saved; its
      // confirmed geometry is what this move must start from.
      if (members.some((member) => frameGeometryPreviewsRef.current.has(member.key))) {
        toast.error("Wait for the last move to finish", {
          description: "Nothing was moved.",
        });
        return;
      }
      const pageOwner = captureDesignPageOwner(workspaceId);
      const selectionEvent = designWorkspaceView(workspaceId).selectionEvent;
      const lifetime = ++nudgeLifetimeRef.current;
      const canvasLifetime = canvasLifetimeRef.current;
      let completed = false;
      const ownerIsCurrent = () =>
        canvasDocumentOwnerRef.current === canvasDocumentOwner &&
        designWorkspaceView(workspaceId).directoryId === canvasDirectoryId &&
        isCurrentDesignPageOwner(pageOwner) &&
        canvasLifetimeRef.current === canvasLifetime &&
        (completed ||
          (nudgeLifetimeRef.current === lifetime &&
            designWorkspaceView(workspaceId).selectionEvent === selectionEvent));
      const left = Math.min(...members.map((member) => member.start.x));
      const top = Math.min(...members.map((member) => member.start.y));
      const box = {
        x: left,
        y: top,
        width: Math.max(...members.map((member) => member.start.x + member.start.w)) - left,
        height: Math.max(...members.map((member) => member.start.y + member.start.h)) - top,
      };
      const peers = confirmed
        .filter((frame) => !wanted.has(frame.file))
        .map((frame) => ({ x: frame.x, y: frame.y, width: frame.width, height: frame.height }));
      const camera = () => wheelViewportRef.current ?? designWorkspaceView(workspaceId);
      const startWorld = designCanvasPointFromClient(
        { x: event.clientX, y: event.clientY },
        viewport.getBoundingClientRect(),
        camera(),
      );
      const grab = { x: startWorld.x - box.x, y: startWorld.y - box.y };
      let offset = { x: 0, y: 0 };
      let moved = false;
      const paintGuides = (guides: { x?: number; y?: number }) => {
        if (verticalGuideRef.current) {
          verticalGuideRef.current.style.display = guides.x === undefined ? "none" : "block";
          if (guides.x !== undefined) verticalGuideRef.current.style.left = `${guides.x}px`;
        }
        if (horizontalGuideRef.current) {
          horizontalGuideRef.current.style.display = guides.y === undefined ? "none" : "block";
          if (guides.y !== undefined) horizontalGuideRef.current.style.top = `${guides.y}px`;
        }
      };
      const paint = (shift: { x: number; y: number }) => {
        for (const member of members) {
          const geometry = {
            ...member.start,
            x: member.start.x + shift.x,
            y: member.start.y + shift.y,
          };
          frameGeometryPreviewsRef.current.set(member.key, { geometry, settled: false });
          member.element = frameElementsRef.current.get(member.frame.file) ?? null;
          if (member.element) paintFrameGeometry(member.element, geometry);
        }
        refreshFrameResidency();
      };
      const move = (pointerEvent: PointerEvent) => {
        if (!ownerIsCurrent()) return;
        const zoom = liveDesignZoom();
        const delta = designMovementDelta(
          { x: pointerEvent.clientX, y: pointerEvent.clientY },
          viewport.getBoundingClientRect(),
          camera(),
          box,
          grab,
        );
        if (!moved) {
          if (Math.hypot(delta.x, delta.y) < 3 / zoom) return;
          moved = true;
          frameNudgeChrome.release();
          for (const member of members) paintDesignFrameGestureChrome(member.element, "move");
        }
        document.body.style.cursor = DESIGN_ARROW_CURSOR;
        const moving = { ...box, x: box.x + delta.x, y: box.y + delta.y };
        const snapped =
          pointerEvent.metaKey || pointerEvent.ctrlKey
            ? { rect: moving, guides: {} }
            : snapDesignRect(moving, peers, 6 / zoom);
        paintGuides(snapped.guides);
        const position = clampDesignRectPosition(snapped.rect, DESIGN_FRAME_COORDINATE_LIMIT);
        offset = { x: Math.round(position.x - box.x), y: Math.round(position.y - box.y) };
        paint(offset);
      };
      const releaseChrome = () => {
        for (const member of members) paintDesignFrameGestureChrome(member.element, null);
      };
      const restore = () => {
        for (const member of members) {
          frameGeometryPreviewsRef.current.delete(member.key);
          member.element = frameElementsRef.current.get(member.frame.file) ?? null;
          if (ownerIsCurrent() && member.element?.isConnected)
            paintFrameGeometry(member.element, member.start);
        }
        refreshFrameResidency();
      };
      const cancel = () => {
        paintGuides({});
        releaseChrome();
        gestureCancelRef.current = null;
        restore();
      };
      const finish = () => {
        paintGuides({});
        releaseChrome();
        gestureCancelRef.current = null;
        if (!ownerIsCurrent() || !moved || (offset.x === 0 && offset.y === 0)) {
          restore();
          if (newDesignTab && !moved && ownerIsCurrent()) publishSelection(pressed, { selected: true });
          return;
        }
        completed = true;
        const moves = members.map((member) => ({
          frame: member.frame.file,
          from: member.start,
          to: { ...member.start, x: member.start.x + offset.x, y: member.start.y + offset.y },
        }));
        for (const move of moves)
          frameGeometryPreviewsRef.current.set(`${canvasDocumentOwner}\0${move.frame}`, {
            geometry: move.to,
            settled: false,
          });
        const commit = moveDesignFramesCached(workspaceId, moves);
        savedEditingSession?.retain(commit);
        void commit
          .then((next) => {
            for (const member of members) {
              frameGeometryPreviewsRef.current.delete(member.key);
              const saved = next.frames.find((frame) => frame.file === member.frame.file);
              member.element = frameElementsRef.current.get(member.frame.file) ?? null;
              if (saved && ownerIsCurrent() && member.element?.isConnected)
                paintFrameGeometry(member.element, frameGeometry(saved));
            }
            refreshFrameResidency();
          })
          .catch((moveError) => {
            restore();
            if (ownerIsCurrent())
              toast.error("Couldn’t move the frames", { description: errorMessage(moveError) });
          });
      };
      gestureCancelRef.current?.();
      gestureCancelRef.current = beginDesignPointerGesture({
        target: event.currentTarget,
        pointerId: event.pointerId,
        cursor: DESIGN_ARROW_CURSOR,
        onMove: move,
        onFinish: finish,
        onCancel: cancel,
      });
    },
    [
      canvasDirectoryId,
      canvasDocumentOwner,
      liveDesignZoom,
      savedEditingSession,
      snapshot,
      workspaceId,
      refreshFrameResidency,
      frameNudgeChrome,
      newDesignTab,
      publishSelection,
    ],
  );

  const startFrameGesture = useCallback(
    (
      event: React.PointerEvent<HTMLElement>,
      frame: DesignCanvasFrameWire,
      requestedMode: FrameGestureMode,
    ) => {
      if (
        !workspaceId ||
        !active ||
        spacePressedRef.current ||
        handToolRef.current ||
        activeTool !== "select" ||
        !event.isPrimary ||
        event.button !== 0
      ) {
        return;
      }
      // A frame whose root is an instance keeps its box on the root: an axis
      // a control drives does not resize from the frame edge either.
      // A main's frame is its root's box too, so a control driving the root's
      // size locks that edge the same way.
      const rootInstance = frame.componentIdentity?.kind === "instance" ? frame.componentIdentity.nodeId
        : frame.component ? useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[frame.file]?.snapshot?.frame.oid ?? null
        : null;
      const mode = requestedMode === "move" || !rootInstance ? requestedMode
        : designUnboundResizeHandle(requestedMode, designBoundSizeAxes(workspaceId, frame, rootInstance));
      if (!mode) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      // A frame moves by its name, and by its body once it is selected.
      viewportRef.current?.focus({ preventScroll: true });
      gestureCancelRef.current?.();
      if (event.shiftKey && mode === "move") {
        publishSelection(frame, { selected: true, reveal: true, additive: true });
        return;
      }
      const currentSelection = designWorkspaceView(workspaceId);
      const selectedScene = currentSelection.selectedTargets.some((target) => target.frame === frame.file && !target.nodeId);
      if (mode === "move" && selectedScene && currentSelection.selectedTargets.some((target) => target.frame !== frame.file)) {
        if (event.altKey) {
          toast.error("Copy one canvas frame at a time", { description: "Select a single canvas frame to Option-drag a copy." });
          return;
        }
        // Selected frames move together in one write and one undo step.
        if (currentSelection.selectedTargets.every((target) => !target.nodeId)) {
          startFrameGroupMove(event, currentSelection.selectedTargets.map((target) => target.frame), frame);
          return;
        }
        refuseMixedMove(event, () => publishSelection(frame, { selected: true, reveal: true }));
        return;
      }
      if (selectedScene) useDesignWorkspaceUiStore.getState().setSelectedTargets(workspaceId, currentSelection.selectedTargets, { activeFrame: frame.file });
      else publishSelection(frame, { selected: true, reveal: true });
      const element = event.currentTarget.closest<HTMLElement>(
        "[data-design-frame]",
      );
      if (!element) return;
      if (mode === "move" && event.altKey && folder) {
        const viewport = viewportRef.current;
        if (!viewport) return;
        const bounds = viewport.getBoundingClientRect();
        const lifetime = ++nudgeLifetimeRef.current;
        const canvasLifetime = canvasLifetimeRef.current;
        gestureCancelRef.current = startDesignFrameCopy({ event, workspaceId, folder, frame,
          point: pointer => designCanvasPointFromClient({ x: pointer.clientX, y: pointer.clientY }, bounds,
            wheelViewportRef.current ?? designWorkspaceView(workspaceId)),
          current: () => nudgeLifetimeRef.current === lifetime && canvasLifetimeRef.current === canvasLifetime,
          zoom: () => (wheelViewportRef.current ?? designWorkspaceView(workspaceId)).zoom,
          nest: showNestTarget, finished: () => { gestureCancelRef.current = null; },
          saving: save => savedEditingSession?.retain(save),
          presenting: retire => {
            provisionalCopiesRef.current.add(retire);
            return () => provisionalCopiesRef.current.delete(retire);
          },
          statePreviewed: () => toast.info("State-preview copies use Default."),
          unprepared: () => toast.error(DESIGN_COPY_PREPARING, { id: DESIGN_COPY_PREPARING }),
          failed: error => toast.error("Couldn’t copy the frame", { description: errorMessage(error) }),
        });
        return;
      }
      const previewKey = `${canvasDocumentOwner}\0${frame.file}`;
      const pageOwner = captureDesignPageOwner(workspaceId);
      const selectionEvent = designWorkspaceView(workspaceId).selectionEvent;
      const lifetime = ++nudgeLifetimeRef.current;
      const canvasLifetime = canvasLifetimeRef.current;
      const theme = designWorkspaceView(workspaceId).activeTheme;
      let completed = false;
      const ownerIsCurrent = () =>
        canvasDocumentOwnerRef.current === canvasDocumentOwner &&
        designWorkspaceView(workspaceId).directoryId === canvasDirectoryId &&
        isCurrentDesignPageOwner(pageOwner) && canvasLifetimeRef.current === canvasLifetime &&
        designWorkspaceView(workspaceId).activeTheme === theme &&
        (completed || (nudgeLifetimeRef.current === lifetime &&
          designWorkspaceView(workspaceId).selectionEvent === selectionEvent));
      const previousPreview = frameGeometryPreviewsRef.current.get(previewKey);
      const start = previousPreview?.geometry ?? frameGeometry(frame);
      const preview: FrameGeometryPreview = { geometry: start, settled: false };
      const startX = event.clientX;
      const startY = event.clientY;
      const viewport = viewportRef.current;
      if (!viewport) return;
      const viewportBounds = viewport.getBoundingClientRect();
      const startWorld = designCanvasPointFromClient({ x: startX, y: startY }, viewportBounds, wheelViewportRef.current ?? designWorkspaceView(workspaceId));
      const grab = { x: startWorld.x - start.x, y: startWorld.y - start.y };
      let latest = start;
      const startRect = {
        x: start.x,
        y: start.y,
        width: start.w,
        height: start.h,
      };
      let latestRawRect = startRect;
      let moved = false;
      // Resizing a Hug frame fixes the axes it changes. The root previews that
      // intent while dragging so release commits exactly what is on screen.
      const runtimeFrame =
        useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[
          frame.file
        ];
      const rootId = runtimeFrame?.snapshot?.frame?.oid;
      const resizeRoot =
        mode === "move" || !rootId
          ? null
          : (runtimeFrame?.detailsByNode[rootId] ??
            runtimeFrame?.snapshot?.frame ??
            null);
      const rootModes = designFrameSizeModeValues(resizeRoot);
      const badge = element.querySelector<HTMLElement>(
        "[data-design-frame-size-badge]",
      );
      // The root's padding and gap tools follow the frame on every sample; the
      // runtime measures the reflowed root once the new size is confirmed.
      const rootOverlay = resizeRoot
        ? element.querySelector<HTMLElement>(
            `[data-design-frame-layout-owner][data-design-layout-owner="${CSS.escape(resizeRoot.oid)}"]`,
          )
        : null;
      const rootSpacing =
        rootOverlay?.querySelector<HTMLElement>(
          "[data-design-inline-spacing-root]",
        ) ?? null;
      const paintRootGeometry = (geometry: DesignFrameGeometryWire | null) => {
        if (!resizeRoot || !rootOverlay) return;
        const predicted = geometry
          ? designFrameResizeRootGeometry(resizeRoot, start, geometry)
          : resizeRoot;
        if (!predicted) return;
        const painted = { ...resizeRoot, ...predicted };
        paintDesignNodeOverlayGeometry(
          rootOverlay,
          designSelectionOverlayFrame(designSelectionBox(painted)),
        );
        if (rootSpacing) paintDesignInlinePaddingGeometry(rootSpacing, painted);
      };
      let rootPreviewKeys = "";
      const rootPreviewLane = resizeRoot
        ? `${canvasDocumentOwner}\0${frame.file}\0${resizeRoot.oid}`
        : "";
      const queueRootPreview = (styles: Record<string, string> | null) => {
        if (!resizeRoot) return;
        const nodeId = resizeRoot.oid;
        const cleared = rootPreviewKeys !== "";
        rootPreviewKeys = Object.keys(styles ?? {}).sort().join(",");
        // One lane per root across gestures: a cancelled drag's restore runs
        // before the next drag's preview, never after it.
        void frameRootPreviewQueue.run(rootPreviewLane, async () => {
          if (!ownerIsCurrent()) return;
          // Restore the source first so a narrower intent drops the axis that
          // is no longer being fixed.
          if (cleared)
            await clearDesignNodeStylePreviewTransient({
              workspaceId,
              frame: frame.file,
              sourceVersion: frame.sourceVersion,
              nodeId,
            });
          if (styles && ownerIsCurrent())
            await previewDesignNodeGeometry({
              workspaceId,
              frame,
              nodeId,
              styles,
            });
        });
      };
      // A root size a control drives stays the control's: only the other
      // axis is written, or just the frame's box.
      const unboundRootStyles = (styles: ReturnType<typeof designFrameResizeRootStyles>) =>
        styles && resizeRoot ? designWithoutBoundStyles(workspaceId, frame, resizeRoot.oid, styles) as typeof styles : styles;
      const previewRootSizing = (geometry: DesignFrameGeometryWire) => {
        const fixed = unboundRootStyles(designFrameResizeRootStyles(resizeRoot, start, geometry));
        paintDesignLabelText(
          badge,
          designSizeBadgeText(geometry.w, geometry.h, {
            x: fixed?.width ? undefined : rootModes?.x,
            y: fixed?.height ? undefined : rootModes?.y,
          }),
        );
        const keys = Object.keys(fixed ?? {}).sort().join(",");
        if (keys !== rootPreviewKeys)
          queueRootPreview(fixed as Record<string, string> | null);
      };
      const clearRootPreview = () => {
        if (rootPreviewKeys) queueRootPreview(null);
      };
      const peers =
        frameViews
          .filter((candidate) => candidate.file !== frame.file)
          .map((candidate) => ({
            x: candidate.x,
            y: candidate.y,
            width: candidate.width,
            height: candidate.height,
          })) ?? [];
      const paintGuides = (guides: { x?: number; y?: number }) => {
        if (verticalGuideRef.current) {
          verticalGuideRef.current.style.display =
            guides.x === undefined ? "none" : "block";
          if (guides.x !== undefined) {
            verticalGuideRef.current.style.left = `${guides.x}px`;
          }
        }
        if (horizontalGuideRef.current) {
          horizontalGuideRef.current.style.display =
            guides.y === undefined ? "none" : "block";
          if (guides.y !== undefined) {
            horizontalGuideRef.current.style.top = `${guides.y}px`;
          }
        }
      };

      // As in a design tool, the frame under the pointer is where this one
      // nests on release; it is outlined while it is. Cmd/Ctrl moves the
      // frame over others without nesting.
      const nestable = mode === "move" && frame.kind !== "text" && Boolean(folder);
      let nestTarget: DesignFrameView | undefined;
      let nestPointer: { x: number; y: number } | null = null;
      let nestDwell: number | null = null;
      const trackNestTarget = (pointerEvent: PointerEvent) => {
        if (!nestable || designWorkspaceView(workspaceId).selectedTargets.length !== 1) return;
        nestPointer = designCanvasPointFromClient(
          { x: pointerEvent.clientX, y: pointerEvent.clientY },
          viewportBounds,
          wheelViewportRef.current ?? designWorkspaceView(workspaceId),
        );
        // The confirmed frames now; another frame may have moved meanwhile.
        const target =
          pointerEvent.metaKey || pointerEvent.ctrlKey
            ? undefined
            : designCanvasFrameAt(
                frame.file,
                designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data),
                nestPointer,
              );
        if (target?.file === nestTarget?.file) return;
        nestTarget = target;
        paintNestTarget(target?.file ?? null);
        if (nestDwell !== null) window.clearTimeout(nestDwell);
        nestDwell = target
          ? window.setTimeout(() => {
              nestDwell = null;
              if (ownerIsCurrent()) setNestLiveFile(target.file);
            }, DESIGN_NEST_DWELL_MS)
          : null;
      };
      const releaseNestTarget = () => {
        nestTarget = undefined;
        if (nestDwell !== null) window.clearTimeout(nestDwell);
        nestDwell = null;
        showNestTarget(null);
      };

      const move = (pointerEvent: PointerEvent) => {
        if (!ownerIsCurrent()) return;
        // A trackpad pinch repaints the camera up to 80ms before the store
        // learns the new zoom, so travel divides by what is on screen now.
        const zoom = liveDesignZoom();
        const delta = designMovementDelta({ x: pointerEvent.clientX, y: pointerEvent.clientY }, viewportBounds, wheelViewportRef.current ?? designWorkspaceView(workspaceId), start, grab);
        const dx = delta.x;
        const dy = delta.y;
        if (!moved) {
          if (Math.hypot(dx, dy) < 3 / zoom) return;
          moved = true;
          frameNudgeChrome.release();
          paintDesignFrameGestureChrome(element, mode === "move" ? "move" : "resize");
        }
        if (mode === "move") document.body.style.cursor = DESIGN_ARROW_CURSOR;
        latest =
          mode === "move"
            ? (() => {
                const moving = {
                  x: start.x + dx,
                  y: start.y + dy,
                  width: start.w,
                  height: start.h,
                };
                latestRawRect = moving;
                const snapped =
                  pointerEvent.metaKey || pointerEvent.ctrlKey
                    ? { rect: moving, guides: {} }
                    : snapDesignRect(moving, peers, 6 / zoom);
                paintGuides(snapped.guides);
                const position = clampDesignRectPosition(
                  snapped.rect,
                  DESIGN_FRAME_COORDINATE_LIMIT,
                );
                return {
                  ...start,
                  x: Math.round(position.x),
                  y: Math.round(position.y),
                };
              })()
            : (() => {
                // Canvas metadata stores frames up to 16,384 px. The dragged
                // edge stops there instead of snapping back on release.
                const limits = {
                  minWidth: MIN_FRAME_WIDTH,
                  minHeight: MIN_FRAME_HEIGHT,
                  maxWidth: DESIGN_FRAME_MAX_SIZE,
                  maxHeight: DESIGN_FRAME_MAX_SIZE,
                };
                const resized = resizeDesignRect(
                  { x: start.x, y: start.y, width: start.w, height: start.h },
                  dx,
                  dy,
                  mode,
                  {
                    ...limits,
                    keepAspect: pointerEvent.shiftKey,
                    fromCenter: pointerEvent.altKey,
                  },
                );
                latestRawRect = resized;
                const snapped =
                  pointerEvent.metaKey ||
                  pointerEvent.ctrlKey ||
                  pointerEvent.shiftKey ||
                  pointerEvent.altKey
                    ? { rect: resized, guides: {} }
                    : snapDesignResizeRect(resized, mode, peers, 6 / zoom);
                const rect = clampDesignRectPosition(
                  clampDesignResizeRect(snapped.rect, mode, limits),
                  DESIGN_FRAME_COORDINATE_LIMIT,
                );
                paintGuides({
                  x:
                    rect.width === snapped.rect.width
                      ? snapped.guides.x
                      : undefined,
                  y:
                    rect.height === snapped.rect.height
                      ? snapped.guides.y
                      : undefined,
                });
                return {
                  ...start,
                  x: Math.round(rect.x),
                  y: Math.round(rect.y),
                  w: Math.round(rect.width),
                  h: Math.round(rect.height),
                };
              })();
        preview.geometry = latest;
        frameGeometryPreviewsRef.current.set(previewKey, preview);
        paintFrameGeometry(element, latest);
        publishDesignFrameGeometryLive(workspaceId, frame.file, latest);
        if (mode !== "move") {
          previewRootSizing(latest);
          paintRootGeometry(latest);
        } else trackNestTarget(pointerEvent);
      };

      const finish = () => {
        paintGuides({});
        paintDesignFrameGestureChrome(element, null);
        gestureCancelRef.current = null;
        const releasedNestTarget = nestTarget;
        const releasedNestPointer = nestPointer;
        if (nestDwell !== null) window.clearTimeout(nestDwell);
        nestDwell = null;
        if (!ownerIsCurrent()) {
          cancel();
          return;
        }
        if (!moved) {
          releaseNestTarget();
          return;
        }
        if (releasedNestTarget) setNestLiveFile(releasedNestTarget.file);
        if (
          designGestureRectUnchanged(startRect, latestRawRect) ||
          (latest.x === Math.round(start.x) &&
            latest.y === Math.round(start.y) &&
            latest.w === Math.round(start.w) &&
            latest.h === Math.round(start.h))
        ) {
          cancel();
          return;
        }
        const persist = async () => {
          const acknowledgedFrame = previousPreview?.commit
            ? await previousPreview.commit
            : frame;
          if (!acknowledgedFrame) throw new Error("The preceding move removed this frame.");
          if (!ownerIsCurrent()) return acknowledgedFrame;
          const root =
            useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[
              frame.file
            ]?.snapshot?.frame;
          const currentFrames = designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data ?? snapshot);
          const nestInto =
            releasedNestTarget &&
            currentFrames.find((candidate) => candidate.file === releasedNestTarget.file);
          if (
            mode === "move" &&
            folder &&
            nestInto &&
            releasedNestPointer &&
            designWorkspaceView(workspaceId).selectedTargets.length === 1
          ) {
            // A frame without a seeded root moves whole, by its body.
            const rootId = root?.oid ?? DESIGN_RUNTIME_DOCUMENT_BODY_ID;
            const presentation = root
              ? createDesignDragPresentation(workspaceId, frame, root, element)
              : null;
            presentation?.paint({
              x: latest.x - frame.x,
              y: latest.y - frame.y,
            });
            try {
              const sourceRuntime = await waitForDesignFrameRuntime(workspaceId, frame.file, 2_000, { sourceVersion: acknowledgedFrame.sourceVersion });
              if (!ownerIsCurrent()) return acknowledgedFrame;
              const measured = await sourceRuntime?.getNodeDetails(rootId, undefined, { relocation: true });
              if (!ownerIsCurrent()) return acknowledgedFrame;
              if (!measured)
                throw new Error("This frame's document is still loading. Try again in a moment.");
              if (
                await transferDesignLayerOnCanvas({
                  workspaceId,
                  folder,
                  frame: acknowledgedFrame,
                  details: measured,
                  frames: currentFrames,
                  origin: { x: latest.x, y: latest.y },
                  detach: false,
                  requireRelocation: true,
                  destination: nestInto,
                  pointer: releasedNestPointer,
                  isCurrent: ownerIsCurrent,
                  presented: (target) =>
                    presentation?.handoff(target) ?? Promise.resolve(),
                })
              )
                return undefined;
            } catch (nestError) {
              // A move never fails because nesting could not: the frame stays
              // where it was dropped, and the reason is shown.
              if (ownerIsCurrent())
                toast.error("Couldn’t nest the frame", {
                  description: `${errorMessage(nestError)} It stays where you dropped it.`,
                });
            } finally {
              presentation?.remove();
            }
          }
          if (!ownerIsCurrent()) return acknowledgedFrame;
          if (mode === "move") {
            const result = await applyDesignEditCached(workspaceId, acknowledgedFrame, {
              schemaVersion: 1, transactionId: `desktop:${crypto.randomUUID()}`, actor: { kind: "human", id: "desktop" },
              intent: "Move canvas frame", createdAt: Date.now(),
              operations: [{ operationId: crypto.randomUUID(), type: "frame.set-geometry", frame: frame.file, geometry: { x: latest.x, y: latest.y, width: latest.w, height: latest.h, z: latest.z } }],
            }, { isCurrent: ownerIsCurrent, placeOnly: true, movementGuard: { sourceVersion: acknowledgedFrame.sourceVersion, geometry: frameGeometry(acknowledgedFrame) } });
            return result.snapshot?.frames.find((candidate) => candidate.file === frame.file);
          }
          const rootStyles = unboundRootStyles(designFrameResizeRootStyles(
            resizeRoot,
            start,
            latest,
          ));
          if (resizeRoot && rootStyles) {
            // A quick release must not let the drag's preview land after the
            // committed generation.
            await frameRootPreviewQueue.idle(rootPreviewLane);
            if (!ownerIsCurrent()) return acknowledgedFrame;
            const result = await applyDesignEditCached(workspaceId, acknowledgedFrame, {
              schemaVersion: 1,
              transactionId: `desktop:${crypto.randomUUID()}`,
              actor: { kind: "human", id: "desktop" },
              intent: "Resize canvas frame",
              createdAt: Date.now(),
              operations: [
                {
                  operationId: `layout:${crypto.randomUUID()}`,
                  type: "node.set-styles",
                  nodeId: resizeRoot.oid,
                  styles: rootStyles,
                  scope: "auto",
                  responsiveContext: "base",
                  stateContext: "default",
                },
                {
                  operationId: `layout:${crypto.randomUUID()}`,
                  type: "frame.set-geometry",
                  frame: frame.file,
                  geometry: {
                    x: latest.x,
                    y: latest.y,
                    width: latest.w,
                    height: latest.h,
                    z: latest.z,
                  },
                },
              ],
            });
            return result.snapshot?.frames.find((candidate) => candidate.file === frame.file);
          }
          await updateDesignFrameGeometryCached(
            workspaceId,
            frame.file,
            latest,
          );
          return designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames.find((candidate) => candidate.file === frame.file);
        };
        const settle = (geometry: DesignFrameGeometryWire) => {
          preview.geometry = geometry;
          preview.settled = true;
          if (frameGeometryPreviewsRef.current.get(previewKey) !== preview)
            return;
          frameGeometryPreviewsRef.current.delete(previewKey);
          clearDesignFrameGeometryLive(workspaceId, frame.file);
          if (ownerIsCurrent() && element.isConnected)
            paintFrameGeometry(element, geometry);
        };
        // The release position shows at once, ahead of the throttled gesture.
        publishDesignFrameGeometryLive(workspaceId, frame.file, latest, { settle: true });
        completed = true;
        preview.commit = persist();
        // The destination stays live until the nest that needed it settles.
        void preview.commit.finally(releaseNestTarget).catch(() => {});
        savedEditingSession?.retain(preview.commit);
        void preview.commit
          .then((confirmed) => settle(confirmed ? frameGeometry(confirmed) : latest))
          .catch((geometryError) => {
            const confirmed = designWorkspaceSnapshotCache
              .peekSnapshot(workspaceId)
              .data?.frames.find((candidate) => candidate.file === frame.file);
            const restored = confirmed ? frameGeometry(confirmed) : start;
            settle(restored);
            if (!ownerIsCurrent()) return;
            clearRootPreview();
            if (mode !== "move") paintRootGeometry(restored);
            paintDesignLabelText(
              badge,
              designSizeBadgeText(restored.w, restored.h, rootModes),
            );
            toast.error("Couldn’t update the frame geometry", {
              description: errorMessage(geometryError),
            });
          });
      };

      const cancel = () => {
        releaseNestTarget();
        paintDesignFrameGestureChrome(element, null);
        if (frameGeometryPreviewsRef.current.get(previewKey) === preview) {
          if (ownerIsCurrent() && previousPreview && !previousPreview.settled)
            frameGeometryPreviewsRef.current.set(previewKey, previousPreview);
          else frameGeometryPreviewsRef.current.delete(previewKey);
          clearDesignFrameGeometryLive(workspaceId, frame.file);
          // The label DOM can survive a directory replacement. React has
          // already painted the new owner; the old rollback must not touch it.
          if (ownerIsCurrent()) {
            const restored = previousPreview?.geometry ?? start;
            paintFrameGeometry(element, restored);
            if (mode !== "move") {
              clearRootPreview();
              paintRootGeometry(previousPreview ? restored : null);
              paintDesignLabelText(
                badge,
                designSizeBadgeText(restored.w, restored.h, rootModes),
              );
            }
          }
        }
        paintGuides({});
        gestureCancelRef.current = null;
      };

      gestureCancelRef.current?.();
      gestureCancelRef.current = beginDesignPointerGesture({
        target: event.currentTarget,
        pointerId: event.pointerId,
        cursor:
          mode === "move"
            ? DESIGN_ARROW_CURSOR
            : (DESIGN_RESIZE_HANDLES.find((item) => item.handle === mode)
                ?.cursor ?? designResizeCursor(45)),
        onMove: move,
        onFinish: finish,
        onCancel: cancel,
      });
    },
    [
      active,
      activeTool,
      canvasDirectoryId,
      canvasDocumentOwner,
      folder,
      liveDesignZoom,
      paintNestTarget,
      publishSelection,
      savedEditingSession,
      showNestTarget,
      snapshot,
      frameViews,
      startFrameGroupMove,
      workspaceId,
      frameNudgeChrome,
      refuseMixedMove,
    ],
  );

  /** Rotate one authored element about its own origin with RAF-coalesced
   * runtime preview and one provenance-aware source transaction at release.
   * The gesture measures pointer angles about the pivot, which the browser also
   * turns the element about, so the element tracks the pointer exactly. */
  const startNodeRotation = useCallback(
    (
      event: React.PointerEvent<HTMLButtonElement>,
      frame: DesignCanvasFrameWire,
      details: DesignRuntimeNodeDetails,
      corner: DesignRotationCorner,
    ) => {
      if (
        !workspaceId ||
        !active ||
        activeTool !== "select" ||
        !event.isPrimary ||
        event.button !== 0 ||
        isDesignComponentPartNodeId(details.oid)
      ) {
        return;
      }
      const overlay = event.currentTarget.closest<HTMLElement>(
        "[data-design-element-overlay]",
      );
      if (!overlay) return;
      event.preventDefault();
      event.stopPropagation();
      const pointerOwner = event.currentTarget;
      const pointerId = event.pointerId;
      pointerOwner.setPointerCapture?.(pointerId);
      const box = designSelectionBox(details);
      const overlayFrame = designSelectionOverlayFrame(box);
      // Angles are measured about the same point the browser turns the element
      // about, so the element tracks the pointer exactly however far the pivot
      // sits from the box. The frame element carries the camera transform.
      const frameElement = overlay.closest<HTMLElement>("[data-design-frame]");
      const frameBounds = frameElement?.getBoundingClientRect();
      const pivot = designSelectionPivot(box);
      const scale =
        frameBounds && frame.width > 0 ? frameBounds.width / frame.width : 1;
      const bounds = overlay.getBoundingClientRect();
      const center = frameBounds
        ? {
            x: frameBounds.left + pivot.x * scale,
            y: frameBounds.top + pivot.y * scale,
          }
        : {
            x: bounds.left + bounds.width / 2,
            y: bounds.top + bounds.height / 2,
          };
      const start = { x: event.clientX, y: event.clientY };
      const base = parseDesignTransform(details.styles.transform ?? "none");
      // Independent CSS scale is outside transform's rotation. Reflecting one
      // axis reverses the angle authored inside it, while two flips cancel.
      // A just-clicked flip can still be awaiting its confirmed detail read.
      const previewScale = designLivePreviewValue(
        workspaceId,
        frame.file,
        details.oid,
        "scale",
      );
      const scales = (
        previewScale === undefined
          ? (details.styles.scale ?? "none")
          : (previewScale ?? "none")
      )
        .split(/\s+/)
        .map(Number);
      const rotationDirection =
        scales[0]! * (scales[1] ?? scales[0]!) < 0 ? -1 : 1;
      const feedback = overlay.querySelector<HTMLElement>(
        "[data-design-rotation-feedback]",
      );
      let latestTransform = formatDesignTransform(base);
      let latestRotation = overlayFrame.rotation;
      // The glyph keeps wrapping the pressed corner while the drag turns it.
      const cornerAngle =
        designRotationCornerCursorAngle(
          DESIGN_ROTATION_CORNERS.find((item) => item.corner === corner)!,
          overlayFrame,
        ) - overlayFrame.rotation;
      let latestCursor = designRotationCursor(overlayFrame.rotation + cornerAngle);
      let moved = false;
      const previewInput = {
        workspaceId,
        frame: frame.file,
        sourceVersion: frame.sourceVersion,
        nodeId: details.oid,
      };
      /** Until the runtime answers, and again if it stops, the pointer's angle
       * paints. Once measurements arrive the outline turns with the element:
       * painting the pointer's angle led the element's pixels by one frame. */
      let measuring = false;
      const paintPredicted = (rotation: number) => {
        // An upright or turned overlay is already anchored on the pivot, so it
        // turns about that point with no reflow; a mirrored one is anchored on
        // its corner, which orbits the pivot.
        if (overlayFrame.affine) {
          paintDesignNodeOverlayGeometry(
            overlay,
            designRotatedOverlayFrame(overlayFrame, rotation - overlayFrame.rotation),
          );
          return;
        }
        overlay.style.transform = `rotate(${rotation}deg)`;
        overlay.style.transformOrigin = `${overlayFrame.pivotX}px ${overlayFrame.pivotY}px`;
      };
      const loop = createDesignGestureLoop<DesignRuntimeNodeGeometry>({
        request: (styles) => {
          publishDesignGestureLivePreview(
            workspaceId,
            frame.file,
            details.oid,
            styles,
          );
          return previewDesignNodeGeometry({
            workspaceId,
            frame,
            nodeId: details.oid,
            styles,
          });
        },
        failed: () => {
          measuring = false;
          paintPredicted(latestRotation);
        },
        measured: (geometry) => {
          measuring = true;
          paintDesignNodeOverlayGeometry(
            overlay,
            designSelectionOverlayFrame(designSelectionBox(geometry)),
          );
        },
      });
      const move = (pointerEvent: PointerEvent) => {
        const delta = designPointerRotation(
          center,
          start,
          { x: pointerEvent.clientX, y: pointerEvent.clientY },
          pointerEvent.shiftKey ? 15 : 0,
        );
        if (!moved && Math.abs(delta) < 0.2) return;
        moved = true;
        const rotate =
          Math.round((base.rotate + delta * rotationDirection) * 10) / 10;
        latestTransform = formatDesignTransform({ ...base, rotate });
        // Paint the angle that is actually being authored, so the outline and
        // the element never disagree by a rounding step.
        latestRotation =
          overlayFrame.rotation + (rotate - base.rotate) * rotationDirection;
        if (!measuring) paintPredicted(latestRotation);
        // The cursor keeps pointing the way the drag turns, but each distinct
        // value decodes an SVG image; only assign one the pointer earned.
        const cursor = designRotationCursor(latestRotation + cornerAngle);
        if (cursor !== latestCursor) {
          latestCursor = cursor;
          document.body.style.cursor = cursor;
        }
        if (feedback) {
          feedback.style.display = "inline-flex";
          paintDesignLabelText(feedback, `${rotate}°`);
        }
        loop.author({ transform: latestTransform });
      };
      /** Hold one exact angle on the overlay. Only the pivot-anchored transform
       * changes, so no reflow and no repositioning are involved. */
      const settle = (rotation: number) => {
        paintDesignNodeOverlayGeometry(
          overlay,
          designRotatedOverlayFrame(overlayFrame, rotation - overlayFrame.rotation),
        );
      };
      const cleanup = (committing = false) => {
        if (committing) loop.finish();
        else loop.stop();
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", cancel);
        window.removeEventListener("blur", cancel);
        if (pointerOwner.hasPointerCapture?.(pointerId)) {
          pointerOwner.releasePointerCapture(pointerId);
        }
        if (feedback) feedback.style.display = "none";
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        gestureCancelRef.current = null;
      };
      const restore = () => {
        loop.stop();
        settle(overlayFrame.rotation);
        void clearDesignNodeStylePreviewTransient(previewInput).catch(() => {});
      };
      const finish = () => {
        cleanup(moved);
        if (!moved) {
          settle(overlayFrame.rotation);
          return;
        }
        // Release must hold the released angle. The transient preview keeps the
        // element turned until the committed generation republishes it, so
        // repainting the pre-gesture angle here is what snapped the outline
        // upright for one frame and then jumped it back.
        settle(latestRotation);
        publishDesignGestureLivePreview(
          workspaceId,
          frame.file,
          details.oid,
          { transform: latestTransform },
          { settle: true },
        );
        void updateDesignNodeStylesCached(workspaceId, {
          frame: frame.file,
          nodeId: details.oid,
          sourceVersion: frame.sourceVersion,
          styles: { transform: latestTransform },
        }).catch((rotationError) => {
          restore();
          toast.error("Couldn’t rotate the design element", {
            description: errorMessage(rotationError),
          });
        });
      };
      const cancel = () => {
        cleanup();
        restore();
      };

      gestureCancelRef.current?.();
      gestureCancelRef.current = cancel;
      document.body.style.cursor = latestCursor;
      document.body.style.userSelect = "none";
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", cancel);
      window.addEventListener("blur", cancel);
    },
    [active, activeTool, workspaceId],
  );

  /** Move the pivot every rotation turns about. The origin is authored CSS, not
   * editor state, so it survives reloads and shows up in the inspector — and
   * moving it on an already-transformed element authors the compensating
   * translation that keeps the element itself from jumping. */
  const startNodeOriginGesture = useCallback(
    (
      event: React.PointerEvent<HTMLButtonElement>,
      frame: DesignCanvasFrameWire,
      details: DesignRuntimeNodeDetails,
    ) => {
      if (
        !workspaceId ||
        !active ||
        activeTool !== "select" ||
        !event.isPrimary ||
        event.button !== 0 ||
        isDesignComponentPartNodeId(details.oid)
      ) {
        return;
      }
      const overlay = event.currentTarget.closest<HTMLElement>(
        "[data-design-element-overlay]",
      );
      if (!overlay) return;
      event.preventDefault();
      event.stopPropagation();
      const pointerOwner = event.currentTarget;
      const pointerId = event.pointerId;
      pointerOwner.setPointerCapture?.(pointerId);
      const box = designSelectionBox(details);
      const overlayFrame = designSelectionOverlayFrame(box);
      const base = parseDesignTransform(details.styles.transform ?? "none");
      const anchors = overlay.querySelector<HTMLElement>(
        "[data-design-origin-anchors]",
      );
      const startX = event.clientX;
      const startY = event.clientY;
      let latest = { originX: box.originX, originY: box.originY };
      let latestStyles: Record<string, string> = {};
      let moved = false;
      const previewInput = {
        workspaceId,
        frame: frame.file,
        sourceVersion: frame.sourceVersion,
        nodeId: details.oid,
      };
      // Moving the pivot authors a compensating translate, so the element must
      // not visibly shift. That only holds if the write lands in the same frame
      // as the marker paint.
      const loop = createDesignGestureLoop<DesignRuntimeNodeGeometry>({
        request: (styles) => {
          publishDesignGestureLivePreview(
            workspaceId,
            frame.file,
            details.oid,
            styles,
          );
          return previewDesignNodeGeometry({
            workspaceId,
            frame,
            nodeId: details.oid,
            styles,
          });
        },
      });
      const paintOrigin = (origin: { originX: number; originY: number }) => {
        const marker = overlay.querySelector<HTMLElement>(
          "[data-design-origin-handle]",
        );
        if (!marker) return;
        marker.dataset.designOriginX = `${origin.originX}`;
        marker.dataset.designOriginY = `${origin.originY}`;
        marker.style.left = `${origin.originX * overlayFrame.width}px`;
        marker.style.top = `${origin.originY * overlayFrame.height}px`;
      };
      const move = (pointerEvent: PointerEvent) => {
        // Pointer travel is screen-space; the pivot lives in the element's own
        // rotated axes, so the delta rotates back before it becomes a fraction.
        const zoom = liveDesignZoom();
        const local = designSelectionLocalDelta(
          {
            x: (pointerEvent.clientX - startX) / zoom,
            y: (pointerEvent.clientY - startY) / zoom,
          },
          box,
        );
        if (!moved && Math.hypot(local.x, local.y) < 2 / zoom) return;
        // A held state is view only: a drag lets go of it before its first
        // preview; a click leaves it held.
        if (!moved) releaseDesignNodeStateOn(workspaceId, frame.file, details.oid);
        moved = true;
        const next = designOriginFraction(
          box,
          {
            x: overlayFrame.pivotX + local.x,
            y: overlayFrame.pivotY + local.y,
          },
          pointerEvent.metaKey || pointerEvent.ctrlKey
            ? 0
            : DESIGN_ORIGIN_SNAP_DISTANCE / zoom,
        );
        latest = { originX: next.originX, originY: next.originY };
        latestStyles = designOriginStyles(box, base, latest);
        paintOrigin(latest);
        loop.author(latestStyles);
      };
      const cleanup = (committing = false) => {
        if (committing) loop.finish();
        else loop.stop();
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", cancel);
        window.removeEventListener("blur", cancel);
        if (pointerOwner.hasPointerCapture?.(pointerId)) {
          pointerOwner.releasePointerCapture(pointerId);
        }
        if (anchors) anchors.style.display = "";
        overlay.removeAttribute("data-design-origin-dragging");
        // A drag that ended outside the selection missed its own pointerleave.
        if (!overlay.matches(":hover")) {
          overlay.removeAttribute("data-design-origin-armed");
        }
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        gestureCancelRef.current = null;
      };
      const restore = () => {
        loop.stop();
        paintOrigin({ originX: box.originX, originY: box.originY });
        void clearDesignNodeStylePreviewTransient(previewInput).catch(() => {});
      };
      const finish = () => {
        cleanup(moved);
        if (!moved) return;
        publishDesignGestureLivePreview(
          workspaceId,
          frame.file,
          details.oid,
          latestStyles,
          { settle: true },
        );
        void updateDesignNodeStylesCached(workspaceId, {
          frame: frame.file,
          nodeId: details.oid,
          sourceVersion: frame.sourceVersion,
          styles: latestStyles,
        }).catch((originError) => {
          restore();
          toast.error("Couldn’t move the rotation origin", {
            description: errorMessage(originError),
          });
        });
      };
      const cancel = () => {
        cleanup();
        restore();
      };

      gestureCancelRef.current?.();
      gestureCancelRef.current = cancel;
      if (anchors) anchors.style.display = "block";
      overlay.setAttribute("data-design-origin-dragging", "");
      document.body.style.cursor = DESIGN_ARROW_CURSOR;
      document.body.style.userSelect = "none";
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", cancel);
      window.addEventListener("blur", cancel);
    },
    [active, activeTool, liveDesignZoom, workspaceId],
  );

  /** Return one element's pivot to its center, the CSS default. */
  const centerNodeOrigin = useCallback(
    async (frame: DesignCanvasFrameWire, details: DesignRuntimeNodeDetails) => {
      if (!workspaceId || !active) return;
      const box = designSelectionBox(details);
      if (box.originX === 0.5 && box.originY === 0.5) return;
      try {
        await updateDesignNodeStylesCached(workspaceId, {
          frame: frame.file,
          nodeId: details.oid,
          sourceVersion: frame.sourceVersion,
          styles: designOriginStyles(
            box,
            parseDesignTransform(details.styles.transform ?? "none"),
            { originX: 0.5, originY: 0.5 },
          ),
        });
      } catch (originError) {
        toast.error("Couldn’t center the rotation origin", {
          description: errorMessage(originError),
        });
      }
    },
    [active, workspaceId],
  );

  /** Direct canvas padding/gap editing. A press that moves under three screen
   * pixels is a click and opens numeric entry; past that it is a drag along
   * the owner's own (possibly turned) axis. Previews stay coalesced to one
   * in-flight request whose measurement repaints the tools island, and one
   * release is one source transaction — none at all when the drag ends where
   * it began. */
  const startInlineSpacingGesture = useCallback(
    (
      event: React.PointerEvent<HTMLButtonElement>,
      frame: DesignCanvasFrameWire,
      details: DesignRuntimeNodeDetails,
      control: DesignInlineSpacingControl,
    ) => {
      if (!workspaceId || !active || !event.isPrimary || event.button !== 0 || isDesignComponentPartNodeId(details.oid)) {
        return;
      }
      // Space-drag or the Hand tool pans the canvas, even over spacing chrome.
      if (spacePressedRef.current || handToolRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      const pointerOwner = event.currentTarget;
      const pointerId = event.pointerId;
      // Capture on the owner, which outlives any one tick: a gap whose space
      // reflow removes mid-drag unmounts its button, not the gesture.
      const captureOwner =
        pointerOwner.closest<HTMLElement>("[data-design-layout-owner]") ??
        pointerOwner;
      captureOwner.setPointerCapture?.(pointerId);
      const frameElement = pointerOwner.closest<HTMLElement>(
        "[data-design-frame]",
      );
      const ownerKey = designLayoutToolsKey(
        workspaceId,
        frame.file,
        details.oid,
      );
      const controlKey = control.regionKey ?? control.property;
      const padding = control.kind === "padding";
      const start = { x: event.clientX, y: event.clientY };
      const previewInput = {
        workspaceId,
        frame: frame.file,
        sourceVersion: frame.sourceVersion,
        nodeId: details.oid,
      };
      const paddingSides = [
        "padding-top",
        "padding-right",
        "padding-bottom",
        "padding-left",
      ] as const;
      const paddingOriginal: Record<string, number> = {
        "padding-top": designPixelValue(details.styles.paddingTop),
        "padding-right": designPixelValue(details.styles.paddingRight),
        "padding-bottom": designPixelValue(details.styles.paddingBottom),
        "padding-left": designPixelValue(details.styles.paddingLeft),
      };
      // What the drag builds on. Recomputed from the gesture's own baseline
      // read below, so a fast second drag cannot start from a stale render.
      let baseline = control.value;
      let originalGeometry: DesignPaintedNode & {
        box?: DesignRuntimeNodeDetails["box"];
      } = details;
      let dragging = false;
      /** Set once the gesture ends: a late reply must have no effect. */
      let ended = false;
      spacingGestureRef.current = true;
      let pointer = {
        x: event.clientX,
        y: event.clientY,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
      };
      let latest: {
        value: number;
        mirror: "none" | "opposite" | "all";
        commit: Record<string, string>;
      } = { value: baseline, mirror: "none", commit: {} };

      const currentOwner = () =>
        frameElement?.querySelector<HTMLElement>(
          `[data-design-layout-owner="${CSS.escape(details.oid)}"]`,
        ) ?? null;
      const paintOwnerGeometry = (
        geometry:
          | (DesignPaintedNode & { box?: DesignRuntimeNodeDetails["box"] })
          | null,
      ) => {
        const owner = currentOwner();
        if (!owner || !geometry) return;
        paintDesignNodeOverlayGeometry(
          owner,
          designSelectionOverlayFrame(designSelectionBox(geometry)),
        );
      };
      const mirroredSides = (mirror: "none" | "opposite" | "all") =>
        !padding
          ? []
          : mirror === "all"
            ? paddingSides.filter((side) => side !== control.property)
            : mirror === "opposite" && control.opposite
              ? [control.opposite]
              : [];
      // Sides a modifier borrowed so far: releasing it restores them. The
      // others are never previewed, because the save would not confirm them.
      const borrowed = new Set<string>();
      const stylesFor = (
        value: number,
        mirror: "none" | "opposite" | "all",
      ) => {
        const css = `${value}px`;
        const commit: Record<string, string> = { [control.property]: css };
        const preview: Record<string, string> = Object.fromEntries(
          [...borrowed].map((side) => [side, `${paddingOriginal[side]}px`]),
        );
        preview[control.property] = css;
        for (const side of mirroredSides(mirror)) {
          borrowed.add(side);
          commit[side] = css;
          preview[side] = css;
        }
        if (!padding && control.automatic && control.reset) {
          Object.assign(commit, control.reset);
          Object.assign(preview, control.reset);
        }
        return { commit, preview };
      };

      const loop = createDesignGestureLoop<DesignRuntimeNodeGeometry>({
        request: (styles) => {
          publishDesignGestureLivePreview(
            workspaceId,
            frame.file,
            details.oid,
            styles,
          );
          return previewDesignNodeGeometry({
            workspaceId,
            frame,
            nodeId: details.oid,
            styles,
            children: true,
          });
        },
        measured: (geometry) => {
          paintOwnerGeometry(geometry);
          // After a committed release only the release sample's answer
          // arrives; the tools hold it, unpinned, as the outline does, until
          // the owner's confirmed details replace it.
          publishDesignLayoutToolsLive(ownerKey, {
            geometry: {
              rect: geometry.rect,
              box: geometry.box,
              styles: geometry.styles,
              children: geometry.children,
            },
            pinned: !ended,
          });
        },
      });

      const update = () => {
        const dx = pointer.x - start.x;
        const dy = pointer.y - start.y;
        if (!dragging) {
          if (Math.hypot(dx, dy) < DESIGN_SPACING_DRAG_THRESHOLD) return;
          releaseDesignNodeStateOn(workspaceId, frame.file, details.oid);
          dragging = true;
          document.body.style.cursor = designLocalAxisCursor(
            control.axis,
            control.rotation,
          );
        }
        const { value, mirror } = designSpacingDragSample(control, pointer, dx, dy, baseline, liveDesignZoom());
        if (
          latest.commit[control.property] !== undefined &&
          value === latest.value &&
          mirror === latest.mirror
        ) {
          return;
        }
        const { commit, preview } = stylesFor(value, mirror);
        latest = { value, mirror, commit };
        const mirrored = mirroredSides(mirror);
        publishDesignLayoutToolsLive(ownerKey, {
          interaction: {
            active: controlKey,
            property: control.property,
            anchor: control.anchor,
            mirrored,
            values: Object.fromEntries([
              [controlKey, value],
              ...mirrored.map((side) => [side, value]),
            ]),
          },
          pinned: true,
        });
        loop.author(preview);
      };
      const move = (pointerEvent: PointerEvent) => {
        if (pointerEvent.pointerId !== pointerId) return;
        pointer = {
          x: pointerEvent.clientX,
          y: pointerEvent.clientY,
          altKey: pointerEvent.altKey,
          shiftKey: pointerEvent.shiftKey,
        };
        update();
      };
      // Modifiers change a drag's scope even while the pointer rests.
      const modifiers = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key !== "Alt" && keyEvent.key !== "Shift") return;
        pointer = {
          ...pointer,
          altKey: keyEvent.altKey,
          shiftKey: keyEvent.shiftKey,
        };
        if (dragging) update();
      };
      const cleanup = (committing = false) => {
        ended = true;
        spacingGestureRef.current = false;
        if (committing) loop.finish();
        else loop.stop();
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", cancel);
        window.removeEventListener("blur", cancel);
        window.removeEventListener("keydown", modifiers, true);
        window.removeEventListener("keyup", modifiers, true);
        if (captureOwner.hasPointerCapture?.(pointerId)) {
          captureOwner.releasePointerCapture(pointerId);
        }
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        gestureCancelRef.current = null;
      };
      const restore = () => {
        loop.stop();
        paintOwnerGeometry(originalGeometry);
        releaseDesignLayoutToolsLive(ownerKey);
        void clearDesignNodeStylePreviewTransient(previewInput).catch(() => {});
      };
      // A drag that ends where it began changes nothing: no write, no
      // history, and authored units and expressions stay untouched.
      const changedSinceStart = () => Object.entries(latest.commit).some(([property, css]) =>
        property.startsWith("padding-")
          ? designPixelValue(css) !== paddingOriginal[property]
          : property === control.property
            ? latest.value !== baseline
            : false,
      );
      const finish = (pointerEvent?: PointerEvent) => {
        if (pointerEvent && pointerEvent.pointerId !== pointerId) return;
        if (pointerEvent) {
          pointer = {
            ...pointer,
            altKey: pointerEvent.altKey,
            shiftKey: pointerEvent.shiftKey,
          };
          if (dragging) update();
        }
        const changed = dragging && changedSinceStart();
        cleanup(changed);
        if (!dragging) {
          releaseDesignLayoutToolsLive(ownerKey);
          // A modifier-click selects through spacing chrome.
          if (event.metaKey || event.ctrlKey) {
            if (!folder || !frameElement) return;
            const bounds = frameElement.getBoundingClientRect();
            if (bounds.width <= 0 || bounds.height <= 0) return;
            viewportRef.current?.focus({ preventScroll: true });
            void selectDesignFrameBodyAtLocation({
              workspaceId,
              folder,
              frame,
              x: ((event.clientX - bounds.left) * frame.width) / bounds.width,
              y: ((event.clientY - bounds.top) * frame.height) / bounds.height,
              intent: "deepest",
              additive: event.shiftKey,
            }).catch(() => {});
            return;
          }
          control.openEntry(
            padding && event.altKey
              ? event.shiftKey
                ? "all"
                : "opposite"
              : "none",
          );
          return;
        }
        if (!changed) {
          restore();
          return;
        }
        publishDesignGestureLivePreview(
          workspaceId,
          frame.file,
          details.oid,
          latest.commit,
          { settle: true },
        );
        releaseDesignLayoutToolsLive(ownerKey, { keepGeometry: true });
        void commitDesignLayoutOwnerStyles({
          workspaceId,
          frame,
          nodeId: details.oid,
          styles: latest.commit,
        }).then(async () => {
          if (gestureCancelRef.current === null && [...borrowed].some((side) => !(side in latest.commit)))
            await clearDesignNodeStylePreviewTransient(previewInput).catch(() => {});
        }).catch((spacingError: unknown) => {
          restore();
          toast.error("Couldn’t update canvas spacing", {
            description: errorMessage(spacingError),
          });
        });
      };
      const cancel = (pointerEvent?: Event) => {
        if (
          pointerEvent instanceof PointerEvent &&
          pointerEvent.pointerId !== pointerId
        ) {
          return;
        }
        cleanup();
        restore();
      };

      gestureCancelRef.current?.();
      // Inspector reads may have observed the preceding gesture's preview.
      // After canceling it, capture this gesture's baseline on the same runtime
      // port before any preview writes; its reply precedes their measurements.
      void previewDesignNodeGeometry({
        workspaceId,
        frame,
        nodeId: details.oid,
        children: true,
      })
        .then((geometry) => {
          if (ended) return;
          originalGeometry = geometry;
          for (const side of paddingSides) {
            paddingOriginal[side] = designPixelValue(
              geometry.styles[
                side === "padding-top"
                  ? "paddingTop"
                  : side === "padding-right"
                    ? "paddingRight"
                    : side === "padding-bottom"
                      ? "paddingBottom"
                      : "paddingLeft"
              ],
            );
          }
          if (padding) {
            baseline = paddingOriginal[control.property] ?? baseline;
          } else if (!control.automatic) {
            const authored = designGapValue(
              geometry.styles,
              control.property as DesignGapProperty,
            );
            if (authored !== null) baseline = authored;
          }
          if (dragging) update();
        })
        .catch(() => {});
      gestureCancelRef.current = cancel;
      document.body.style.userSelect = "none";
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", cancel);
      window.addEventListener("blur", cancel);
      window.addEventListener("keydown", modifiers, true);
      window.addEventListener("keyup", modifiers, true);
    },
    [active, folder, liveDesignZoom, workspaceId],
  );

  /** Figma's edge shortcut: double-click a vertical edge to Hug width, a
   * horizontal one to Hug height; Option asks for Fill where the inspector
   * would offer it. */
  const sizeEdgeToContent = useCallback(
    (
      frame: DesignCanvasFrameWire,
      details: DesignRuntimeNodeDetails,
      handle: DesignResizeHandle,
      fill: boolean,
    ) => {
      if (!workspaceId || !active) return;
      const axis = handle === "e" || handle === "w" ? "x" : "y";
      if (
        fill ? !canFillDesignContainer(details) : !canHugDesignContents(details)
      )
        return;
      const styles = designSizingStyles(details, axis, fill ? "fill" : "hug");
      void commitDesignLayoutOwnerStyles({
        workspaceId,
        frame,
        nodeId: details.oid,
        styles,
      }).catch((sizingError: unknown) => {
        toast.error("Couldn’t resize to content", {
          description: errorMessage(sizingError),
        });
      });
    },
    [active, workspaceId],
  );

  /** Typed values and key steps from the canvas tools: one write each. */
  const commitInlineSpacing = useCallback(
    (
      frame: DesignCanvasFrameWire,
      details: DesignRuntimeNodeDetails,
      styles: Record<string, string | null>,
    ) => {
      if (!workspaceId || !active || isDesignComponentPartNodeId(details.oid)) return Promise.resolve();
      // Paint the value in this frame before the save round trip; the saved
      // source replaces the preview.
      void previewDesignNodeStylesTransient({
        workspaceId,
        frame: frame.file,
        sourceVersion: frame.sourceVersion,
        nodeId: details.oid,
        styles,
      }).catch(() => {});
      publishDesignGestureLivePreview(
        workspaceId,
        frame.file,
        details.oid,
        styles,
        {
          settle: true,
        },
      );
      return commitDesignLayoutOwnerStyles({
        workspaceId,
        frame,
        nodeId: details.oid,
        styles,
      }).catch((spacingError: unknown) => {
        void clearDesignNodeStylePreviewTransient({
          workspaceId,
          frame: frame.file,
          sourceVersion: frame.sourceVersion,
          nodeId: details.oid,
        }).catch(() => {});
        toast.error("Couldn’t update canvas spacing", {
          description: errorMessage(spacingError),
        });
      });
    },
    [active, workspaceId],
  );

  const radiusControl = (frame: DesignCanvasFrameWire, details: DesignRuntimeNodeDetails, wholeFrame = false) => {
    const box = designSelectionBox(details);
    const overlay = designSelectionOverlayFrame(box);
    if (newDesignTab) {
      if (!workspaceId || activeTool !== "select" || designRuntimeLayerLabel(details) === "Text" && !designTextHasGround(details) || designCanvasStyleToolsBlocked(frame, [details.oid])) return null;
      return <DesignCornerPoints workspaceId={workspaceId} frame={frame.file} sourceVersion={frame.sourceVersion} nodeId={details.oid} wholeFrame={wholeFrame}
        box={box} overlay={overlay} styles={details.styles} zoom={view.zoom} active={active} liveZoom={liveDesignZoom} gestureCancelRef={gestureCancelRef}
        canPull={() => !spacePressedRef.current && !handToolRef.current} onCommit={styles => commitInlineSpacing(frame, details, styles)} />;
    }
    if (!workspaceId || activeTool !== "select" || !designRadiusHandleFits(overlay.width, overlay.height, view.zoom) ||
      designRuntimeLayerLabel(details) === "Text" || designCanvasStyleToolsBlocked(frame, [details.oid])) return null;
    const computed: Record<DesignRadiusCorner, string | undefined> = {
      "top-left": details.styles.borderTopLeftRadius, "top-right": details.styles.borderTopRightRadius,
      "bottom-right": details.styles.borderBottomRightRadius, "bottom-left": details.styles.borderBottomLeftRadius,
    };
    const bases = Object.fromEntries(DESIGN_RADIUS_CORNERS.map(corner =>
      [corner, designRadiusBase(computed[corner], box.width, box.height)])) as Record<DesignRadiusCorner, number>;
    const max = Math.floor(Math.min(box.width, box.height) / 2);
    // The dots sit in the overlay, which carries the layer's scale.
    const scale = Math.min(overlay.width / Math.max(box.width, 1), overlay.height / Math.max(box.height, 1));
    const inset = (radius: number, zoom: number) =>
      designRadiusHandleInset(radius * scale, overlay.width, overlay.height, zoom);
    // As in Figma: a corner's handle sets every corner, Option-drag only its own.
    return DESIGN_RADIUS_CORNERS.map(corner => {
      const base = bases[corner];
      const commit = (value: number, single: boolean) => commitInlineSpacing(frame, details, designRadiusDragStyles(corner, value, single));
      const cursor = corner === "top-left" || corner === "bottom-right" ? DESIGN_RADIUS_CURSOR : DESIGN_RADIUS_NESW_CURSOR;
      return <DesignRadiusDot key={corner} active={active} inset={inset(base, view.zoom)} role="slider" tabIndex={0} aria-label={`${corner === "top-left" ? "Top left" :
        corner === "top-right" ? "Top right" : corner === "bottom-right" ? "Bottom right" : "Bottom left"} corner radius`}
        aria-valuenow={base} aria-valuemin={0} aria-valuemax={Math.max(base, max)}
        data-design-controls="" data-design-radius-handle={corner} className="zd-design-radius-handle"
        onKeyDown={event => {
          if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
          event.preventDefault(); event.stopPropagation();
          const step = (event.shiftKey ? 10 : 1) * (["ArrowLeft", "ArrowDown"].includes(event.key) ? -1 : 1);
          void commit(designRadiusDragValue(base, { x: step, y: step }, box.width, box.height), event.altKey);
        }}
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0 || spacePressedRef.current || handToolRef.current) return;
          event.preventDefault(); event.stopPropagation();
          gestureCancelRef.current?.();
          const target = event.currentTarget, sx = event.clientX, sy = event.clientY;
          const args = { workspaceId, frame: frame.file, sourceVersion: frame.sourceVersion, nodeId: details.oid };
          const loop = createDesignGestureLoop({ request: styles => previewDesignNodeStylesTransient({ ...args, styles }) });
          // Option at press decides the drag, so its preview and save name the same corners.
          const single = event.altKey;
          let latest = base;
          const clean = () => { delete target.dataset.value; gestureCancelRef.current = null; };
          gestureCancelRef.current = beginDesignPointerGesture({ target, pointerId: event.pointerId, cursor,
            onMove: e => {
              const z = liveDesignZoom();
              const delta = designSelectionLocalDelta({ x: (e.clientX - sx) / z, y: (e.clientY - sy) / z }, box);
              const value = designRadiusDragValue(base, designRadiusCornerDelta(corner, delta), box.width, box.height);
              if (latest === value) return;
              releaseDesignNodeStateOn(workspaceId, frame.file, details.oid);
              latest = value;
              target.dataset.value = String(value);
              target.style.setProperty("--design-radius-inset", `${inset(value, z)}px`);
              const preview = designRadiusDragStyles(corner, value, single);
              publishDesignGestureLivePreview(workspaceId, frame.file, details.oid, preview);
              loop.author(preview);
            },
            onFinish: () => { loop.finish(); clean(); if (latest !== base) void commit(latest, single);
              else { clearDesignLivePreview(workspaceId, frame.file, details.oid); void clearDesignNodeStylePreviewTransient(args).catch(() => {}); } },
            onCancel: () => { loop.stop(); clean(); target.style.setProperty("--design-radius-inset", `${inset(base, liveDesignZoom())}px`);
              clearDesignLivePreview(workspaceId, frame.file, details.oid);
              void clearDesignNodeStylePreviewTransient(args).catch(() => {}); },
          });
        }} />;
    });
  };

  const snapPeersRef = useRef({ peers: peerGeometryDetails, parent: parentOutlineDetails });
  snapPeersRef.current = { peers: peerGeometryDetails, parent: parentOutlineDetails };

  /** An arrow key pressed right after a drag waits until its layers have
   * their place, and moves them on from there. */
  const holdNudgesFor = useCallback((work: Promise<unknown>) => {
    const placed: Promise<void> = work.then(() => {}, () => {}).finally(() => {
      if (nudgeCommitRef.current === placed) nudgeCommitRef.current = null;
      if (waitedMoveRef.current === placed) waitedMoveRef.current = null;
      setNudgeCommitVersion((version) => version + 1);
    });
    nudgeCommitRef.current = placed;
    waitedMoveRef.current = placed;
  }, []);

  const startNodeGroupMove = useCallback(
    (
      event: React.PointerEvent<HTMLElement>,
      frame: DesignCanvasFrameWire,
      nodes: readonly DesignRuntimeNodeDetails[],
      clickedNode: DesignRuntimeNodeDetails,
      clicked?: () => void,
    ) => {
      if (
        !workspaceId ||
        !active ||
        !event.isPrimary ||
        event.button !== 0 ||
        nodes.length < 1 ||
        nodes.some((node) => isDesignComponentPartNodeId(node.oid))
      ) {
        return false;
      }
      const article = event.currentTarget.closest<HTMLElement>(
        "[data-design-frame]",
      );
      if (!article) return false;
      const viewport = viewportRef.current;
      if (!viewport) return false;
      const viewportBounds = viewport.getBoundingClientRect();
      const pointInFrame = (pointer: { clientX: number; clientY: number }) => {
        const world = designCanvasPointFromClient({ x: pointer.clientX, y: pointer.clientY }, viewportBounds,
          wheelViewportRef.current ?? designWorkspaceView(workspaceId));
        return { x: world.x - frame.x, y: world.y - frame.y };
      };
      event.preventDefault();
      event.stopPropagation();
      const pressedRuntime = designFrameRuntime(workspaceId, frame.file);
      if (!pressedRuntime?.supports("previewLayout") || pressedRuntime.sourceVersion !== frame.sourceVersion) {
        toast.error("Wait for the selected scene to finish loading");
        return true;
      }
      let runtime = pressedRuntime;
      const duplicate = event.altKey;
      if (duplicate && (!runtime.previewStructure || !runtime.supports("commitStructure"))) {
        toast.error("Wait for this document to update before copying layers");
        return true;
      }
      const transactionId = `desktop:${crypto.randomUUID()}`;
      const copyIds = new Map(duplicate ? nodes.map(node => [node.oid, `copy-${crypto.randomUUID()}`]) : []);
      let copyPreview: Promise<unknown> | null = null;
      gestureCancelRef.current?.();
      const owner = captureDesignPageOwner(workspaceId);
      const selection = designWorkspaceView(workspaceId);
      const lifetime = ++nudgeLifetimeRef.current;
      const shownRevision = () => useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[frame.file]?.snapshot?.revision;
      let revision = shownRevision();
      let cancelled = false;
      // Let go while it waited: the move is decided, whatever is pressed next.
      let accepted = false;
      const isOwned = () => !cancelled && isCurrentDesignPageOwner(owner) && designWorkspaceView(workspaceId).activeTheme === selection.activeTheme &&
        (accepted || (nudgeLifetimeRef.current === lifetime && designWorkspaceView(workspaceId).selectionEvent === selection.selectionEvent));
      const isCurrent = () => isOwned() && designFrameRuntime(workspaceId, frame.file) === runtime &&
        runtime.sourceVersion === frame.sourceVersion && shownRevision() === revision;
      const overlays = new Map(
        Array.from(
          article.querySelectorAll<HTMLElement>(
            "[data-design-element-overlay]",
          ),
        ).flatMap((overlay) => {
          const nodeId = overlay.dataset.designElementOverlay;
          return nodeId ? [[nodeId, overlay] as const] : [];
        }),
      );
      const starts = nodes.map((details) => ({ details }));
      const painted = selectedNodeDetailsList.map((details) => ({
        nodeId: details.oid,
        overlay: overlays.get(details.oid) ?? null,
        // A rotated member's overlay is anchored on its pivot, so a group move
        // has to translate that placement rather than its bounding box.
        overlayFrame: designSelectionOverlayFrame(designSelectionBox(details)),
      }));
      const startBounds = () => {
        const x = Math.min(...starts.map(({ details }) => details.rect.x));
        const y = Math.min(...starts.map(({ details }) => details.rect.y));
        return {
          x,
          y,
          width: Math.max(...starts.map(({ details }) => details.rect.x + details.rect.width)) - x,
          height: Math.max(...starts.map(({ details }) => details.rect.y + details.rect.height)) - y,
        };
      };
      let groupBounds = startBounds();
      const selectedIds = new Set(starts.map(({ details }) => details.oid));
      const peerRects = () => [
        ...snapPeersRef.current.peers
          .filter((details) => !selectedIds.has(details.oid))
          .map((details) => details.rect),
        ...(snapPeersRef.current.parent ? [snapPeersRef.current.parent.rect] : []),
      ];
      const grab = pointInFrame(event);
      let delta = { x: 0, y: 0 };
      let latestRawBounds = groupBounds;
      let moved = false;
      let releasePointer = grab;
      const paintGuides = (guides: { x?: number; y?: number }) => {
        if (verticalGuideRef.current) {
          verticalGuideRef.current.style.display =
            guides.x === undefined ? "none" : "block";
          if (guides.x !== undefined) {
            verticalGuideRef.current.style.left = `${frame.x + guides.x}px`;
          }
        }
        if (horizontalGuideRef.current) {
          horizontalGuideRef.current.style.display =
            guides.y === undefined ? "none" : "block";
          if (guides.y !== undefined) {
            horizontalGuideRef.current.style.top = `${frame.y + guides.y}px`;
          }
        }
      };
      const updates = () =>
        starts.map((start) => ({
          nodeId: duplicate ? copyIds.get(start.details.oid)! : start.details.oid,
          styles: designNodeMovementStyles(start.details, delta),
        }));
      // The whole group is one flight: its members must never land a frame apart.
      const loop = createDesignGestureLoop<unknown>({
        request: async () => {
          if (!isCurrent()) throw new Error("The group changed during this move.");
          if (duplicate) await (copyPreview ??= runtime.previewStructure!({ previewId: transactionId,
            operations: starts.map(start => ({ type: "duplicate", nodeId: start.details.oid, duplicateNodeId: copyIds.get(start.details.oid)! })),
          }));
          if (!isCurrent()) return;
          const next = updates();
          for (const update of next) publishDesignGestureLivePreview(workspaceId, frame.file, update.nodeId, update.styles);
          return runtime.previewLayout({ updates: next, nodeIds: [], children: false });
        },
      });
      const paint = () => {
        for (const start of painted) {
          if (!start.overlay?.isConnected) {
            start.overlay = frameElementsRef.current.get(frame.file)?.querySelector<HTMLElement>(
              `[data-design-element-overlay="${CSS.escape(start.nodeId)}"]`,
            ) ?? null;
          }
          if (!start.overlay) continue;
          start.overlay.style.left = `${start.overlayFrame.left + delta.x}px`;
          start.overlay.style.top = `${start.overlayFrame.top + delta.y}px`;
        }
      };
      const restore = () => {
        loop.stop();
        if (duplicate) void copyPreview?.finally(() => runtime.clearPreviewStructure?.(transactionId)).catch(() => {});
        if (nudgeLifetimeRef.current !== lifetime || designFrameRuntime(workspaceId, frame.file) !== runtime) return;
        // Another edit was saved first. An outline drawn anew since then has
        // its place; one that still stands where the drag left it goes back.
        const overtaken = runtime.sourceVersion !== frame.sourceVersion;
        const dragged = (value: string, start: number, by: number) => Math.abs(parseFloat(value) - start - by) < 0.01;
        for (const { overlay, overlayFrame } of painted) {
          if (!overlay || (overtaken && !(dragged(overlay.style.left, overlayFrame.left, delta.x) && dragged(overlay.style.top, overlayFrame.top, delta.y)))) continue;
          overlay.style.left = `${overlayFrame.left}px`;
          overlay.style.top = `${overlayFrame.top}px`;
        }
        if (!moved) return;
        void Promise.all(
          starts.map((start) =>
            clearDesignNodeStylePreviewTransient({
              workspaceId,
              frame: frame.file,
              sourceVersion: frame.sourceVersion,
              nodeId: duplicate ? copyIds.get(start.details.oid)! : start.details.oid,
            }),
          ),
        ).catch(() => {});
      };
      // Set while the drag waits for a save that was still running.
      let waiting: { pointer: PointerEvent; released: boolean } | null = null;
      let endPointer = () => {};
      let measured: Promise<void> = Promise.resolve();
      const drop = () => { cancelled = true; };
      const waitForSave = (pointer: PointerEvent, sourceVersion = frame.sourceVersion) => {
        const held = (waiting = { pointer, released: false });
        const nodeIds = [...starts.map(({ details }) => details.oid), ...painted.map(({ nodeId }) => nodeId)];
        // A drag before this one may still wait as well: it goes first.
        measured = Promise.resolve(nudgeCommitRef.current)
          .then(() => measureDesignMoveAgain(workspaceId, { ...frame, sourceVersion }, nodeIds))
          .then((fresh) => {
            if (cancelled) return;
            if (!isOwned()) throw new Error("The selection changed before the move.");
            if (sourceVersion !== frame.sourceVersion) {
              for (const { details } of starts) {
                const next = fresh.details(details.oid);
                if (next.tag !== details.tag || next.layout?.parentId !== details.layout?.parentId ||
                  ["position", "left", "top", "right", "bottom", "transform", "translate"].some(name => next.styles[name] !== details.styles[name]))
                  throw new Error("A selected layer changed during the move. Try again.");
              }
              copyPreview = null;
            }
            ({ frame, runtime } = fresh);
            revision = shownRevision();
            for (const start of starts) start.details = fresh.details(start.details.oid);
            for (const outline of painted) outline.overlayFrame = designSelectionOverlayFrame(designSelectionBox(fresh.details(outline.nodeId)));
            groupBounds = latestRawBounds = startBounds();
            waiting = null;
            move(held.pointer);
            if (held.released) finish();
          })
          .catch((error) => {
            if (cancelled) return;
            if (held.released) cancel();
            else endPointer();
            toast.error("Couldn’t move the selected elements", { description: errorMessage(error) });
          })
          .finally(() => {
            if (dropWaitingMoveRef.current === drop) dropWaitingMoveRef.current = null;
          });
        savedEditingSession?.retain(measured);
      };
      let lastPointer: PointerEvent | null = null;
      const move = (pointerEvent: PointerEvent) => {
        lastPointer = pointerEvent;
        if (waiting) {
          waiting.pointer = pointerEvent;
          return;
        }
        // A trackpad pinch repaints the camera up to 80ms before the store
        // learns the new zoom, so travel divides by what is on screen now.
        const zoom = liveDesignZoom();
        // Pointer-up is also a sample. A replacement document needs all
        // members measured together, even if the hand has stopped moving.
        if (moved && isOwned() && (!isCurrent() || pointerEvent.type === "pointerup")) {
          const next = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames.find(item => item.file === frame.file);
          if (next && next.sourceVersion !== frame.sourceVersion) {
            waitForSave(pointerEvent, next.sourceVersion);
            return;
          }
        }
        if (moved && !isCurrent()) return;
        const point = pointInFrame(pointerEvent);
        const rawX = point.x - grab.x;
        const rawY = point.y - grab.y;
        if (!moved && Math.hypot(rawX, rawY) < 3 / zoom) return;
        if (!moved && selection.selectedTargets.length > 1 && selectedNodeDetailsList.some(designLayoutPlacedByParent)) {
          endPointer();
          toast.error("Move one layer at a time", {
            description: "Layers in a row or column can’t be moved together yet. Nothing was changed.",
          });
          return;
        }
        if (!moved && isOwned() && (hasPendingDesignEdits(workspaceId) || !isCurrent())) {
          waitForSave(pointerEvent);
          return;
        }
        if (!isCurrent()) return;
        if (!moved) for (const node of nodes) releaseDesignNodeStateOn(workspaceId, frame.file, node.oid);
        moved = true;
        releasePointer = { x: grab.x + rawX, y: grab.y + rawY };
        const moving = {
          ...groupBounds,
          x: groupBounds.x + rawX,
          y: groupBounds.y + rawY,
        };
        latestRawBounds = moving;
        const snapped =
          pointerEvent.metaKey || pointerEvent.ctrlKey
            ? { rect: moving, guides: {} }
            : snapDesignRect(moving, peerRects(), 6 / zoom);
        delta = designWholeMoveDelta(snapped.rect, groupBounds);
        const margin = DESIGN_REPARENT_HYSTERESIS_PIXELS / zoom;
        if (selection.selectedTargets.length > 1 && starts.some(({ details }) => {
          const x = details.rect.x + delta.x + details.rect.width / 2;
          const y = details.rect.y + delta.y + details.rect.height / 2;
          return x < -margin || y < -margin || x > frame.width + margin || y > frame.height + margin;
        })) {
          gestureCancelRef.current?.();
          toast.error("Move one layer at a time", {
            description: "Several layers can’t leave their frame together yet. Nothing was moved.",
          });
          return;
        }
        paintGuides(snapped.guides);
        paint();
        loop.author({});
      };
      // A replacement document has no preview. Replay the held position
      // through the same group measurement and conflict checks as a move.
      const stopFollowing = useDesignRuntimeStore.subscribe(({ byWorkspace }) => {
        if (!moved || waiting || !lastPointer || !isOwned()) return;
        const next = byWorkspace[workspaceId]?.frames[frame.file]?.snapshot;
        if (next && next.sourceVersion !== frame.sourceVersion &&
          next.sourceVersion === designFrameRuntime(workspaceId, frame.file)?.sourceVersion) move(lastPointer);
      });
      const cleanup = (committing = false) => {
        if (committing) loop.finish();
        else loop.stop();
        paintGuides({});
        if (gestureCancelRef.current === endPointer) gestureCancelRef.current = null;
      };
      const finish = () => {
        if (waiting) {
          accepted ||= isOwned();
          waiting.released = true;
          dropWaitingMoveRef.current = drop;
          gestureCancelRef.current = null;
          holdNudgesFor(measured);
          return;
        }
        cleanup(moved && isCurrent() && !designGestureRectUnchanged(groupBounds, latestRawBounds));
        // A click still picks its layer when a save ended while it was held.
        if (moved ? !isCurrent() : !isOwned()) {
          restore();
          if (moved && isOwned())
            toast.error("Couldn’t move the selected elements", { description: "The frame changed during the move. Try again." });
          return;
        }
        if (!moved) {
          if (clicked) { clicked(); return; }
          if (!folder) return;
          const intent = designSelectionClickIntent(event);
          if (intent === "toggle") {
            void toggleDesignNodeSelection({
              workspaceId,
              folder,
              frame,
              nodeId: clickedNode.oid,
              details: clickedNode,
            }).catch(() => {});
            return;
          }
          if (intent === "primary") {
            void selectDesignNode({
              workspaceId,
              folder,
              frame,
              nodeId: clickedNode.oid,
              details: clickedNode,
            }).catch(() => {});
            return;
          }
          const bounds = article.getBoundingClientRect();
          if (bounds.width <= 0 || bounds.height <= 0) return;
          void selectDesignNodeAtLocation({
            workspaceId,
            folder,
            frame,
            x: ((event.clientX - bounds.left) * frame.width) / bounds.width,
            y: ((event.clientY - bounds.top) * frame.height) / bounds.height,
            mode: intent,
            selectedNodeId: clickedNode.oid,
          })
            .then((selected) => {
              if (activeTool !== "text" || !selected || editMarkedText(frame, selected.oid, () => {}, true) ||
                !canEditDesignNodeText(selected)) {
                return;
              }
              finishInlineTextTool(frame, selected);
            })
            .catch(() => {});
          return;
        }
        if (designGestureRectUnchanged(groupBounds, latestRawBounds)) {
          restore();
          return;
        }
        // One layer released outside its frame leaves it, as in a design
        // tool: over another frame it joins that frame at the pointer, over
        // empty canvas it becomes a frame of its own.
        const single =
          starts.length === 1 && selection.selectedTargets.length === 1
            ? starts[0]!.details
            : null;
        const margin = DESIGN_REPARENT_HYSTERESIS_PIXELS / liveDesignZoom();
        const releasedCenter = single && {
          x: single.rect.x + delta.x + single.rect.width / 2,
          y: single.rect.y + delta.y + single.rect.height / 2,
        };
        if (
          single &&
          folder &&
          releasedCenter &&
          (releasedCenter.x < -margin ||
            releasedCenter.y < -margin ||
            releasedCenter.x > frame.width + margin ||
            releasedCenter.y > frame.height + margin)
        ) {
          const pointer = { x: frame.x + releasePointer.x, y: frame.y + releasePointer.y };
          void (async () => {
            const measured = await runtime.getNodeDetails(single.oid, undefined, { relocation: true });
            if (!isCurrent()) return false;
            return transferDesignLayerAtRelease({
              workspaceId,
              folder,
              frame,
              details: measured,
              ...(duplicate ? { duplicateNodeId: copyIds.get(single.oid)! } : {}),
              origin: { x: frame.x + measured.rect.x, y: frame.y + measured.rect.y },
              pointer,
              isCurrent,
              nest: showNestTarget,
            });
          })()
            .then((transferred) => {
              if (!transferred) restore();
              else if (duplicate) void runtime.clearPreviewStructure?.(transactionId).catch(() => {});
            })
            .catch((error) => {
              restore();
              toast.error("Couldn’t move the layer", { description: errorMessage(error) });
            });
          return;
        }
        const finalUpdates = updates();
        for (const update of finalUpdates) {
          publishDesignGestureLivePreview(
            workspaceId,
            frame.file,
            update.nodeId,
            update.styles,
            { settle: true },
          );
        }
        const save = (async () => {
          await copyPreview;
          const result = await applyDesignEditCached(workspaceId, frame, {
            schemaVersion: 1,
            transactionId,
            actor: { kind: "human", id: "desktop" },
            intent: `${duplicate ? "Copy and place" : "Move"} ${finalUpdates.length} selected layers`,
            createdAt: Date.now(),
            operations: [...(duplicate ? starts.map(start => ({ operationId: crypto.randomUUID(), type: "node.duplicate" as const,
              nodeId: start.details.oid, duplicateNodeId: copyIds.get(start.details.oid)! })) : []), ...finalUpdates.map((update) => ({
              operationId: `move:${crypto.randomUUID()}`,
              type: "node.set-styles" as const,
              nodeId: update.nodeId,
              styles: update.styles,
              scope: "auto" as const,
              responsiveContext: "base" as const,
              stateContext: "default" as const,
            }))],
          }, { isCurrent, movementGuard: { sourceVersion: frame.sourceVersion, geometry: frameGeometry(frame) } }, duplicate ? { structurePreviewId: transactionId } : undefined);
          if (duplicate) {
            await runtime.clearPreviewStructure?.(transactionId).catch(() => {});
            const confirmed = result.snapshot?.frames.find(candidate => candidate.file === frame.file);
            if (confirmed && folder && isCurrentDesignPageOwner(owner) && nudgeLifetimeRef.current === lifetime &&
              designWorkspaceView(workspaceId).selectionEvent === selection.selectionEvent)
              void selectDesignNodes({ workspaceId, folder, frame: confirmed, nodeIds: [...copyIds.values()], owner, ...designSelectsWhatItMade(workspaceId) }).catch(() => {});
          }
        })();
        savedEditingSession?.retain(save);
        holdNudgesFor(save);
        void save.catch((error) => {
          restore();
          toast.error("Couldn’t move the selected elements", {
            description: errorMessage(error),
          });
        });
      };
      const cancel = () => {
        cancelled = true;
        cleanup();
        restore();
      };

      gestureCancelRef.current?.();
      gestureCancelRef.current = endPointer = beginDesignPointerGesture({
        target: event.currentTarget,
        pointerId: event.pointerId,
        cursor: DESIGN_ARROW_CURSOR,
        onMove: move,
        onFinish: () => { stopFollowing(); finish(); },
        onCancel: () => { stopFollowing(); cancel(); },
      });
      return true;
    },
    [
      active,
      activeTool,
      editMarkedText,
      finishInlineTextTool,
      folder,
      holdNudgesFor,
      liveDesignZoom,
      selectedNodeDetailsList,
      savedEditingSession,
      showNestTarget,
      workspaceId,
    ],
  );

  /** Resize a multi-selection as one visual box while authoring one atomic
   * source transaction. Each top-level selected layer is projected through
   * the group box so nested descendants are never transformed twice. */
  const startNodeGroupResize = useCallback(
    (
      event: React.PointerEvent<HTMLButtonElement>,
      frame: DesignCanvasFrameWire,
      nodes: readonly DesignRuntimeNodeDetails[],
      handle: DesignResizeHandle,
    ) => {
      const foundationAtStart = canvasFoundation.data;
      if (
        !workspaceId ||
        !active ||
        activeTool !== "select" ||
        !event.isPrimary ||
        event.button !== 0 ||
        nodes.length === 0 ||
        nodes.some((node) => isDesignComponentPartNodeId(node.oid))
      ) {
        return;
      }
      const groupOverlay = event.currentTarget.closest<HTMLElement>(
        "[data-design-multi-selection]",
      );
      const article = event.currentTarget.closest<HTMLElement>(
        "[data-design-frame]",
      );
      if (!groupOverlay || !article) return;
      event.preventDefault();
      event.stopPropagation();
      groupOverlay.dataset.designGesture = "resize";
      const overlays = new Map(
        Array.from(
          article.querySelectorAll<HTMLElement>(
            "[data-design-element-overlay]",
          ),
        ).flatMap((overlay) => {
          const nodeId = overlay.dataset.designElementOverlay;
          return nodeId ? [[nodeId, overlay] as const] : [];
        }),
      );
      const starts = nodes.map((details) => ({
        details,
        overlay: overlays.get(details.oid) ?? null,
        position:
          details.styles.position === "static"
            ? "relative"
            : details.styles.position || "relative",
        left: designGesturePixelBase(
          { workspaceId, frame: frame.file, nodeId: details.oid },
          "left",
          details.styles.left,
        ),
        top: designGesturePixelBase(
          { workspaceId, frame: frame.file, nodeId: details.oid },
          "top",
          details.styles.top,
        ),
        width: `${designGesturePixelBase(
          { workspaceId, frame: frame.file, nodeId: details.oid },
          "width",
          details.styles.width,
          details.rect.width,
        )}px`,
        height: `${designGesturePixelBase(
          { workspaceId, frame: frame.file, nodeId: details.oid },
          "height",
          details.styles.height,
          details.rect.height,
        )}px`,
      }));
      const startBounds = {
        x: Math.min(...starts.map(({ details }) => details.rect.x)),
        y: Math.min(...starts.map(({ details }) => details.rect.y)),
        width: 0,
        height: 0,
      };
      startBounds.width =
        Math.max(
          ...starts.map(({ details }) => details.rect.x + details.rect.width),
        ) - startBounds.x;
      startBounds.height =
        Math.max(
          ...starts.map(({ details }) => details.rect.y + details.rect.height),
        ) - startBounds.y;
      const selectedIds = new Set(starts.map(({ details }) => details.oid));
      const peerRects = [
        ...peerGeometryDetails
          .filter((details) => !selectedIds.has(details.oid))
          .map((details) => details.rect),
        ...(parentOutlineDetails ? [parentOutlineDetails.rect] : []),
      ];
      const startX = event.clientX;
      const startY = event.clientY;
      let latestBounds = startBounds;
      let latestRawBounds = startBounds;
      let latestRects = new Map(
        starts.map(({ details }) => [details.oid, details.rect] as const),
      );
      let moved = false;
      const sizeFeedback = groupOverlay.querySelector<HTMLElement>(
        "[data-design-group-size]",
      );
      const paintGuides = (guides: { x?: number; y?: number }) => {
        if (verticalGuideRef.current) {
          verticalGuideRef.current.style.display =
            guides.x === undefined ? "none" : "block";
          if (guides.x !== undefined) {
            verticalGuideRef.current.style.left = `${frame.x + guides.x}px`;
          }
        }
        if (horizontalGuideRef.current) {
          horizontalGuideRef.current.style.display =
            guides.y === undefined ? "none" : "block";
          if (guides.y !== undefined) {
            horizontalGuideRef.current.style.top = `${frame.y + guides.y}px`;
          }
        }
      };
      // An instance's axis a control drives stays the control's; the rest of
      // the group, and its other axis, still resize.
      const updates = () =>
        starts.flatMap((start) => {
          const rect = latestRects.get(start.details.oid) ?? start.details.rect;
          const styles = designWithoutBoundStyles(workspaceId, frame, start.details.oid, preserveDesignLayoutPins(start.details, {
              position: start.position,
              left: `${Math.round(
                start.left + rect.x - start.details.rect.x,
              )}px`,
              top: `${Math.round(start.top + rect.y - start.details.rect.y)}px`,
              width: `${Math.round(
                designCssSizeAfterResize(
                  start.width,
                  start.details.rect.width,
                  rect.width,
                ),
              )}px`,
              height: `${Math.round(
                designCssSizeAfterResize(
                  start.height,
                  start.details.rect.height,
                  rect.height,
                ),
              )}px`,
            }));
          return styles ? [{ nodeId: start.details.oid, styles }] : [];
        });
      // The whole group is one flight: its members must never land a frame apart.
      const loop = createDesignGestureLoop<unknown>({
        request: () =>
          Promise.all(
            updates().map((update) => {
              publishDesignGestureLivePreview(
                workspaceId,
                frame.file,
                update.nodeId,
                update.styles,
              );
              return previewDesignNodeGeometry({
                workspaceId,
                frame,
                nodeId: update.nodeId,
                styles: update.styles,
              });
            }),
          ),
      });
      const paint = () => {
        groupOverlay.style.left = `${latestBounds.x}px`;
        groupOverlay.style.top = `${latestBounds.y}px`;
        groupOverlay.style.width = `${latestBounds.width}px`;
        groupOverlay.style.height = `${latestBounds.height}px`;
        if (sizeFeedback) {
          sizeFeedback.textContent = `${Math.round(latestBounds.width)} × ${Math.round(latestBounds.height)}`;
        }
        for (const start of starts) {
          const rect = latestRects.get(start.details.oid);
          if (!start.overlay || !rect) continue;
          // Group resize projects bounding boxes, which is approximate for a
          // rotated member; its overlay still keeps that member's own rotation
          // so the preview never contradicts what the canvas shows.
          const box = designSelectionBox(start.details);
          paintDesignNodeOverlayGeometry(
            start.overlay,
            designSelectionOverlayFrame({
              ...box,
              x: rect.x,
              y: rect.y,
              width: rect.width / box.scaleX,
              height: rect.height / box.scaleY,
            }),
          );
        }
      };
      const restore = () => {
        loop.stop();
        latestBounds = startBounds;
        latestRects = new Map(
          starts.map(({ details }) => [details.oid, details.rect] as const),
        );
        paint();
        void Promise.all(
          starts.map((start) =>
            clearDesignNodeStylePreviewTransient({
              workspaceId,
              frame: frame.file,
              sourceVersion: frame.sourceVersion,
              nodeId: start.details.oid,
            }),
          ),
        ).catch(() => {});
      };
      const move = (pointerEvent: PointerEvent) => {
        // A trackpad pinch repaints the camera up to 80ms before the store
        // learns the new zoom, so travel divides by what is on screen now.
        const zoom = liveDesignZoom();
        const dx = (pointerEvent.clientX - startX) / zoom;
        const dy = (pointerEvent.clientY - startY) / zoom;
        if (!moved && Math.hypot(dx, dy) < 3 / zoom) return;
        moved = true;
        const raw = resizeDesignRect(startBounds, dx, dy, handle, {
          minWidth: 1,
          minHeight: 1,
          keepAspect: pointerEvent.shiftKey,
          fromCenter: pointerEvent.altKey,
        });
        latestRawBounds = raw;
        const snappingDisabled =
          pointerEvent.metaKey ||
          pointerEvent.ctrlKey ||
          pointerEvent.shiftKey ||
          pointerEvent.altKey;
        const snapped = snappingDisabled
          ? { rect: raw, guides: {} }
          : snapDesignResizeRect(raw, handle, peerRects, 6 / zoom);
        latestBounds = snapped.rect;
        latestRects = new Map(
          starts.map(({ details }) => [
            details.oid,
            resizeDesignRectWithinBounds(
              details.rect,
              startBounds,
              latestBounds,
            ),
          ]),
        );
        paintGuides(snapped.guides);
        paint();
        loop.author({});
      };
      const cleanup = (committing = false) => {
        if (committing) loop.finish();
        else loop.stop();
        paintGuides({});
        delete groupOverlay.dataset.designGesture;
        gestureCancelRef.current = null;
      };
      const finish = () => {
        cleanup(moved && !designGestureRectUnchanged(startBounds, latestRawBounds));
        if (!moved) return;
        if (designGestureRectUnchanged(startBounds, latestRawBounds)) {
          restore();
          return;
        }
        const finalUpdates = updates();
        for (const update of finalUpdates) {
          publishDesignGestureLivePreview(
            workspaceId,
            frame.file,
            update.nodeId,
            update.styles,
            { settle: true },
          );
        }
        void (async () => {
          const foundation =
            foundationAtStart ??
            (await designFoundationCache.load(
              designFoundationKey(workspaceId, frame.file, frame.sourceVersion),
              () =>
                fetchDesignFoundation(
                  designFoundationKey(
                    workspaceId,
                    frame.file,
                    frame.sourceVersion,
                  ),
                ),
              { maxAgeMs: Number.POSITIVE_INFINITY },
            ));
          await applyDesignTransactionCached(workspaceId, frame.file, {
            schemaVersion: 1,
            transactionId: `desktop:${crypto.randomUUID()}`,
            documentId: foundation.summary.documentId,
            baseRevision: foundation.summary.revision,
            actor: { kind: "human", id: "desktop" },
            intent: `Resize ${finalUpdates.length} selected layers`,
            createdAt: Date.now(),
            operations: finalUpdates.map((update) => ({
              operationId: `resize:${crypto.randomUUID()}`,
              type: "node.set-styles",
              nodeId: update.nodeId,
              styles: update.styles,
              scope: "auto",
              responsiveContext: "base",
              stateContext: "default",
            })),
          });
        })().catch((error) => {
          restore();
          toast.error("Couldn’t resize the selected elements", {
            description: errorMessage(error),
          });
        });
      };
      const cancel = () => {
        cleanup();
        restore();
      };

      gestureCancelRef.current?.();
      gestureCancelRef.current = beginDesignPointerGesture({
        target: event.currentTarget,
        pointerId: event.pointerId,
        cursor:
          DESIGN_RESIZE_HANDLES.find((item) => item.handle === handle)?.cursor ??
          designResizeCursor(45),
        onMove: move,
        onFinish: finish,
        onCancel: cancel,
      });
    },
    [
      active,
      activeTool,
      canvasFoundation.data,
      liveDesignZoom,
      parentOutlineDetails,
      peerGeometryDetails,
      workspaceId,
    ],
  );

  const startNodeGesture = useCallback(
    (
      event: React.PointerEvent<HTMLElement>,
      frame: DesignCanvasFrameWire,
      details: DesignRuntimeNodeDetails,
      requestedMode: "move" | DesignResizeHandle,
    ) => {
      if (
        !workspaceId ||
        !active ||
        activeTool !== "select" ||
        !event.isPrimary ||
        event.button !== 0 ||
        isDesignComponentPartNodeId(details.oid)
      ) {
        return;
      }
      // An instance's axis a control drives is the control's: the handle
      // resizes only the other one, and nothing when both are bound.
      rememberDesignRuntimeBindings(workspaceId, frame, details);
      const gestureMode = requestedMode === "move" ? requestedMode : designUnboundResizeHandle(requestedMode, designBoundSizeAxes(workspaceId, frame, details.oid));
      if (!gestureMode) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const pressedOverlay = event.currentTarget.closest<HTMLElement>(
        "[data-design-element-overlay]",
      );
      const finishClickSelection = () => {
        if (gestureMode !== "move" || !folder) return;
        if (
          event.detail > 1 &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey
        )
          return;
        if (event.shiftKey) {
          void toggleDesignNodeSelection({
            workspaceId,
            folder,
            frame,
            nodeId: details.oid,
            details,
          }).catch(() => {});
          return;
        }
        const bounds = pressedOverlay
          ?.closest<HTMLElement>("[data-design-frame]")
          ?.getBoundingClientRect();
        if (!bounds) return;
        void selectDesignFrameBodyAtLocation({
          workspaceId,
          folder,
          frame,
          x: ((event.clientX - bounds.left) * frame.width) / bounds.width,
          y: ((event.clientY - bounds.top) * frame.height) / bounds.height,
          intent: event.metaKey || event.ctrlKey ? "deepest" : "plain",
        }).catch(() => {});
      };
      if (gestureMode === "move") {
        viewportRef.current?.focus({ preventScroll: true });
      }
      if (gestureMode === "move") {
        const targets = designWorkspaceView(workspaceId).selectedTargets;
        if (targets.some((target) => target.frame !== frame.file)) {
          event.preventDefault();
          event.stopPropagation();
          if (targets.every((target) => !target.nodeId)) {
            startFrameGroupMove(event, targets.map((target) => target.frame), frame);
            return;
          }
          refuseMixedMove(event, finishClickSelection);
          return;
        }
        const roots = designSelectionMutationTargets(targets, new Map([[frame.file, selectedRuntimeTree]]));
        if (roots.some((target) => !target.nodeId)) {
          startFrameGesture(event, frame, "move");
          return;
        }
        if (targets.length > 1) {
        const runtimeState = useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[frame.file];
        const topLevelIds = roots.flatMap((target) => target.nodeId ? [target.nodeId] : []);
        if (runtimeState?.sourceVersion !== frame.sourceVersion || targets.some((target) => target.nodeId && !designLayerPathIds(selectedRuntimeTree, target.nodeId).length)) {
          event.preventDefault();
          event.stopPropagation();
          toast.error("The selected ancestry is not ready", { description: "Nothing was moved; wait for this scene to refresh." });
          return;
        }
        const detailsById = new Map(
          selectedNodeDetailsList.map((candidate) => [
            candidate.oid,
            candidate,
          ]),
        );
        const group = topLevelIds.flatMap((nodeId) => {
          const candidate = detailsById.get(nodeId);
          return candidate ? [candidate] : [];
        });
        if (group.length !== topLevelIds.length || group.some((node) => node.sourceVersion !== frame.sourceVersion || node.parentCoordinateSpace === null)) {
          event.preventDefault();
          event.stopPropagation();
          toast.error("The selected geometry is not ready", { description: "Nothing was moved." });
          return;
        }
        if (startNodeGroupMove(event, frame, group, details)) return;
        }
      }
      if (!pressedOverlay) return;
      // Preparing an outside edit removes the outline, even when the same
      // layer stays selected and the window still owns the pointer.
      const currentOverlay = () => pressedOverlay.isConnected ? pressedOverlay :
        frameElementsRef.current.get(frame.file)?.querySelector<HTMLElement>(
          `[data-design-element-overlay="${CSS.escape(details.oid)}"]`,
        );
      const guidesFor = (element: HTMLElement) => element.parentElement?.querySelector<HTMLElement>(
        `[data-design-parent-guides="${CSS.escape(details.oid)}"]`,
      ) ?? null;
      if (
        gestureMode === "move" &&
        view.selectedNodeIds.length <= 1 &&
        (details.styles.position === "absolute" || !details.box?.rotation)
      ) {
        if (
          designLayoutMode(details.layout?.parentDisplay ?? "") !== "none" ||
          selectedFrameHasFlow || details.styles.position === "absolute"
        ) {
          gestureCancelRef.current?.();
          const lifetime = ++nudgeLifetimeRef.current;
          const gestureViewportBounds = viewportRef.current?.getBoundingClientRect();
          const cancel = startDesignLayoutDrag({
            held: designHeldStateHold(workspaceId)?.nodeId === details.oid,
            activated: () => releaseDesignNodeStateOn(workspaceId, frame.file, details.oid),
            previous: waitedMoveRef.current,
            saving: (save, settled) => {
              savedEditingSession?.retain(save);
              holdNudgesFor(settled);
            },
            copied: (copyFrame, nodeId) => {
              if (folder) void selectDesignNode({ workspaceId, folder, frame: copyFrame, nodeId, ...designSelectsWhatItMade(workspaceId) }).catch(() => {});
            },
            event,
            workspaceId,
            frame,
            details,
            zoom: liveDesignZoom,
            point: gestureViewportBounds ? pointer => {
              const world = designCanvasPointFromClient({ x: pointer.clientX, y: pointer.clientY }, gestureViewportBounds,
                wheelViewportRef.current ?? designWorkspaceView(workspaceId));
              return { x: world.x - frame.x, y: world.y - frame.y };
            } : undefined,
            isCurrent: () => nudgeLifetimeRef.current === lifetime,
            makeRoom: newDesignTab,
            paint: (geometry, parent) => {
              const overlay = currentOverlay();
              if (!overlay) return;
              const box = designSelectionBox(geometry);
              paintDesignNodeOverlayGeometry(
                overlay,
                designSelectionOverlayFrame(box),
              );
              paintDesignConstraintGuides(
                guidesFor(overlay),
                designSelectionBoxBounds(box),
                box,
                parent,
              );
            },
            detach: folder
              ? (origin, movedDetails, presented, canWrite, pointer, duplicateNodeId, measuredFrame) =>
                  transferDesignLayerAtRelease({
                    workspaceId,
                    folder,
                    frame: measuredFrame,
                    details: movedDetails,
                    duplicateNodeId,
                    origin: { x: frame.x + origin.x, y: frame.y + origin.y },
                    pointer: { x: frame.x + pointer.x, y: frame.y + pointer.y },
                    isCurrent: () => nudgeLifetimeRef.current === lifetime,
                    canWrite,
                    presented,
                    nest: showNestTarget,
                  })
              : undefined,
            finished: () => {
              gestureCancelRef.current = null;
            },
            clicked: finishClickSelection,
            failed: (error) =>
              toast.error("Couldn’t move the layer", {
                description: errorMessage(error),
              }),
          });
          if (cancel) {
            gestureCancelRef.current = cancel;
            return;
          }
        }
      }
      if (gestureMode === "move" && startNodeGroupMove(event, frame, [details], details, finishClickSelection)) return;
      event.preventDefault();
      event.stopPropagation();
      const startX = event.clientX;
      const startY = event.clientY;
      const box = designSelectionBox(details);
      const startOverlay = designSelectionOverlayFrame(box);
      const ownTransform = designLayoutTransform(details);
      // A rotated or scaled chain needs gesture math of its own: pointer travel
      // maps through the element's own axes, the held anchor has to be kept
      // still by hand, and peer snapping would align a bounding box the user
      // cannot see. Upright elements keep the exact path they always had.
      const turned =
        Math.abs(box.rotation) > 0.001 ||
        box.scaleX !== 1 ||
        box.scaleY !== 1 ||
        Math.abs(ownTransform.skewX) > 0.001 ||
        Math.abs(ownTransform.skewY) > 0.001;
      const ancestorRotation = box.rotation - ownTransform.rotate;
      const ancestorScaleX = box.scaleX / (Math.abs(ownTransform.scaleX) || 1);
      const ancestorScaleY = box.scaleY / (Math.abs(ownTransform.scaleY) || 1);
      const start = turned
        ? {
            x: box.x,
            y: box.y,
            width: Math.max(1, startOverlay.width),
            height: Math.max(1, startOverlay.height),
          }
        : {
            x: details.rect.x,
            y: details.rect.y,
            width: Math.max(1, details.rect.width),
            height: Math.max(1, details.rect.height),
          };
      /** Painted geometry for one gesture step, in frame coordinates. */
      const overlayFrameFor = (painted: typeof start) =>
        designSelectionOverlayFrame({
          ...box,
          x: painted.x,
          y: painted.y,
          width: painted.width / box.scaleX,
          height: painted.height / box.scaleY,
        });
      let latest = start;
      let latestRawRect = start;
      let latestStyles: Record<string, string> = {};
      let moved = false;
      const previewInput = {
        workspaceId,
        frame: frame.file,
        sourceVersion: frame.sourceVersion,
        nodeId: details.oid,
      };
      let overlay = pressedOverlay;
      let spacingRoot = overlay.querySelector<HTMLElement>("[data-design-inline-spacing-root]");
      let constraintGuides = guidesFor(overlay);
      const layoutContainer = [
        "flex",
        "inline-flex",
        "grid",
        "inline-grid",
      ].includes(details.styles.display ?? "");
      const computedPosition = details.styles.position || "static";
      const baseLeft = designGesturePixelBase(
        previewInput,
        "left",
        details.styles.left,
      );
      const baseTop = designGesturePixelBase(
        previewInput,
        "top",
        details.styles.top,
      );
      // The authored size this gesture edits. `designCssSizeAfterResize` bases
      // its result on the same computed value, so quantizing here and authoring
      // there cannot disagree.
      const baseWidth = designGesturePixelBase(
        previewInput,
        "width",
        details.styles.width,
        start.width / box.scaleX,
      );
      const baseHeight = designGesturePixelBase(
        previewInput,
        "height",
        details.styles.height,
        start.height / box.scaleY,
      );
      const peerRects = [
        ...peerGeometryDetails.map((peer) => peer.rect),
        ...(parentOutlineDetails ? [parentOutlineDetails.rect] : []),
      ];
      const paintGuides = (guides: { x?: number; y?: number }) => {
        if (verticalGuideRef.current) {
          verticalGuideRef.current.style.display =
            guides.x === undefined ? "none" : "block";
          if (guides.x !== undefined) {
            verticalGuideRef.current.style.left = `${frame.x + guides.x}px`;
          }
        }
        if (horizontalGuideRef.current) {
          horizontalGuideRef.current.style.display =
            guides.y === undefined ? "none" : "block";
          if (guides.y !== undefined) {
            horizontalGuideRef.current.style.top = `${frame.y + guides.y}px`;
          }
        }
      };
      /** Authored offset for one gesture step. A transformed element grows away
       * from its own top-left corner and turns about a pivot that scales with
       * its size, so its position has to absorb both effects; without any
       * transform this is the plain difference the rect already carries. */
      const offsetForRect = (rect: typeof start) => {
        if (!turned) return { x: rect.x - start.x, y: rect.y - start.y };
        if (gestureMode === "move") {
          const parent = designLocalDelta(
            { x: rect.x - start.x, y: rect.y - start.y },
            ancestorRotation,
          );
          return { x: parent.x / ancestorScaleX, y: parent.y / ancestorScaleY };
        }
        return designResizeLayoutOffset({
          anchor: designResizeAnchor(start, rect),
          originX: box.originX,
          originY: box.originY,
          deltaWidth: (rect.width - start.width) / box.scaleX,
          deltaHeight: (rect.height - start.height) / box.scaleY,
          transform: ownTransform,
        });
      };
      /** The styles this step authors, and the geometry those exact integers
       * produce. A gesture writes whole pixels; painting the pointer's own
       * fractional rectangle instead is what left the overlay half a pixel from
       * the element and made an anchored edge oscillate. */
      const authoredForRect = (rect: typeof start) => {
        const axes =
          gestureMode === "move"
            ? { width: false, height: false }
            : designResizeStyleAxes(gestureMode);
        const offset = offsetForRect(rect);
        const flowChild =
          ["flex", "inline-flex", "grid", "inline-grid"].includes(
            details.layout?.parentDisplay ?? "",
          ) && !["absolute", "fixed"].includes(computedPosition);
        const authorsLeft =
          !flowChild && (gestureMode === "move" || Math.abs(offset.x) > 0.01);
        const authorsTop =
          !flowChild && (gestureMode === "move" || Math.abs(offset.y) > 0.01);
        const horizontal = designAuthoredResizeAxis({
          offset: baseLeft,
          size: baseWidth,
          startTravel: offset.x,
          endTravel: offset.x + (rect.width - start.width) / box.scaleX,
          authorsOffset: authorsLeft,
          authorsSize: axes.width,
        });
        const vertical = designAuthoredResizeAxis({
          offset: baseTop,
          size: baseHeight,
          startTravel: offset.y,
          endTravel: offset.y + (rect.height - start.height) / box.scaleY,
          authorsOffset: authorsTop,
          authorsSize: axes.height,
        });
        const styles: Record<string, string> = {};
        if (axes.width)
          Object.assign(styles, designSizingStyles(details, "x", "fixed"), {
            width: `${horizontal.size}px`,
          });
        if (axes.height)
          Object.assign(styles, designSizingStyles(details, "y", "fixed"), {
            height: `${vertical.size}px`,
          });
        if (authorsLeft) {
          styles.position =
            computedPosition === "static" ? "relative" : computedPosition;
          styles.left = `${horizontal.offset}px`;
        }
        if (authorsTop) {
          styles.position =
            computedPosition === "static" ? "relative" : computedPosition;
          styles.top = `${vertical.offset}px`;
        }
        Object.assign(styles, preserveDesignLayoutPins(details, styles));
        const width = start.width + horizontal.sizeTravel * box.scaleX;
        const height = start.height + vertical.sizeTravel * box.scaleY;
        // A rotated element grows away from its own top-left and turns about a
        // size-relative pivot, so its painted corner is recovered from the box
        // rather than from the authored offset.
        if (turned && gestureMode !== "move") {
          return {
            styles,
            rect: {
              width,
              height,
              ...designRotatedResizeOrigin({
                box,
                anchor: designResizeAnchor(start, rect),
                width: width / box.scaleX,
                height: height / box.scaleY,
              }),
            },
          };
        }
        const painted = designLocalDelta(
          {
            x: horizontal.offsetTravel * ancestorScaleX,
            y: vertical.offsetTravel * ancestorScaleY,
          },
          -ancestorRotation,
        );
        return {
          styles,
          rect: {
            x: start.x + painted.x,
            y: start.y + painted.y,
            width,
            height,
          },
        };
      };

      const paintPredicted = (rect: typeof start) => {
        paintDesignNodeOverlayGeometry(overlay, overlayFrameFor(rect));
        paintDesignConstraintGuides(
          constraintGuides,
          designSelectionBoxBounds({
            ...box,
            x: rect.x,
            y: rect.y,
            width: rect.width / box.scaleX,
            height: rect.height / box.scaleY,
          }),
        );
      };
      /** Whether the runtime has answered yet. Until it has — and again if it
       * ever stops — the pointer's prediction paints, so a grab is never left
       * waiting on a round trip. Once measurements are arriving, the element is
       * the only thing the outline is allowed to describe. */
      let measuring = false;

      /** One in-flight measurement, newest styles always next. */
      const loop = createDesignGestureLoop<DesignRuntimeNodeGeometry>({
        request: (styles) => {
          publishDesignGestureLivePreview(
            workspaceId,
            frame.file,
            details.oid,
            styles,
          );
          return previewDesignNodeGeometry({
            workspaceId,
            frame,
            nodeId: details.oid,
            styles,
            children:
              gestureMode !== "move" && Boolean(spacingRoot) && layoutContainer,
          });
        },
        failed: () => {
          // No answer means no truth to settle onto; keep the pointer's.
          measuring = false;
          paintPredicted(latest);
        },
        measured: (geometry) => {
          // The outline describes the element, so it is painted from what the
          // element actually became — never from where the pointer has reached.
          // Single flight makes that safe: nothing has written to the element
          // since this request applied its styles. Leading it instead is what
          // made the box and the content look detached mid-drag.
          measuring = true;
          const measuredBox = designSelectionBox(geometry);
          paintDesignNodeOverlayGeometry(
            overlay,
            designSelectionOverlayFrame(measuredBox),
          );
          paintDesignConstraintGuides(
            constraintGuides,
            designSelectionBoxBounds(measuredBox),
            measuredBox,
          );
          if (!spacingRoot) return;
          paintDesignInlinePaddingGeometry(spacingRoot, geometry);
          if (geometry.children.length > 0) {
            paintDesignInlineGapHandles(
              spacingRoot,
              geometry,
              geometry.children,
              liveDesignZoom(),
            );
          }
        },
      });

      const move = (pointerEvent: PointerEvent) => {
        // The camera can move under a gesture (pinch, trackpad zoom), and the
        // store learns 80ms later; travel has to divide by what is painted.
        const zoom = liveDesignZoom();
        const screenX = (pointerEvent.clientX - startX) / zoom;
        const screenY = (pointerEvent.clientY - startY) / zoom;
        if (!moved && Math.hypot(screenX, screenY) < 3 / zoom) return;
        if (!moved) releaseDesignNodeStateOn(workspaceId, frame.file, details.oid);
        moved = true;
        // A resize runs along the element's own edges, so its pointer travel
        // rotates into the element's axes first. A move stays screen-aligned.
        const local =
          turned && gestureMode !== "move"
            ? designSelectionLocalDelta({ x: screenX, y: screenY }, box)
            : { x: screenX, y: screenY };
        const raw =
          gestureMode === "move"
            ? { ...start, x: start.x + local.x, y: start.y + local.y }
            : resizeDesignRect(start, local.x, local.y, gestureMode, {
                minWidth: 1,
                minHeight: 1,
                keepAspect: pointerEvent.shiftKey,
                fromCenter: pointerEvent.altKey,
              });
        latestRawRect = raw;
        const snappingDisabled =
          turned ||
          pointerEvent.metaKey ||
          pointerEvent.ctrlKey ||
          (gestureMode !== "move" &&
            (pointerEvent.shiftKey || pointerEvent.altKey));
        const snapped = snappingDisabled
          ? { rect: raw, guides: {} }
          : gestureMode === "move"
            ? snapDesignRect(raw, peerRects, 6 / zoom)
            : snapDesignResizeRect(raw, gestureMode, peerRects, 6 / zoom);
        const authored = authoredForRect(snapped.rect);
        latest = authored.rect;
        paintGuides(snapped.guides);
        if (!measuring) paintPredicted(latest);
        // At 8× a screen pixel is an eighth of a CSS one, so most samples author
        // the integers the element already carries. Those cost a round trip and
        // a layout flush to be told nothing moved.
        if (sameDesignGestureStyles(latestStyles, authored.styles)) return;
        latestStyles = authored.styles;
        loop.author(latestStyles);
      };

      // A source change can replace the document while the pointer is still.
      // Feed the held size through the same preview and measurement as a move
      // once the new document has measured this layer.
      const owner = captureDesignPageOwner(workspaceId);
      const selection = designWorkspaceView(workspaceId);
      const stopFollowing = gestureMode === "move" ? undefined : useDesignRuntimeStore.subscribe(({ byWorkspace }) => {
        if (!moved) return;
        const next = byWorkspace[workspaceId]?.frames[frame.file]?.detailsByNode[details.oid];
        if (!next || next.sourceVersion === previewInput.sourceVersion) return;
        const runtime = designFrameRuntime(workspaceId, frame.file);
        if (runtime?.sourceVersion !== next.sourceVersion || runtime.isActive?.() === false) return;
        const current = designWorkspaceView(workspaceId);
        if (!isCurrentDesignPageOwner(owner) || current.activeTheme !== selection.activeTheme ||
          current.selectionEvent !== selection.selectionEvent || next.tag !== details.tag ||
          next.layout?.parentId !== details.layout?.parentId) return;
        if (!overlay.isConnected) {
          const replacement = currentOverlay();
          if (!replacement) return;
          overlay = replacement;
          spacingRoot = overlay.querySelector<HTMLElement>("[data-design-inline-spacing-root]");
          constraintGuides = guidesFor(overlay);
        }
        previewInput.sourceVersion = next.sourceVersion;
        loop.author(latestStyles);
      });

      const cleanup = (committing = false) => {
        stopFollowing?.();
        if (committing) loop.finish();
        else loop.stop();
        paintGuides({});
        gestureCancelRef.current = null;
      };

      const restorePreview = () => {
        loop.stop();
        paintDesignNodeOverlayGeometry(overlay, startOverlay);
        paintDesignConstraintGuides(
          constraintGuides,
          designSelectionBoxBounds(box),
          box,
        );
        if (spacingRoot) {
          paintDesignInlinePaddingGeometry(spacingRoot, details);
          if (layoutContainer) {
            paintDesignInlineGapHandles(
              spacingRoot,
              details,
              childGeometryDetails,
              liveDesignZoom(),
            );
          }
        }
        void clearDesignNodeStylePreviewTransient(previewInput).catch(() => {});
      };

      const finish = () => {
        // Returning to the original authored geometry is a cancelled edit.
        // Restore source sizing intent (Hug/Fill, %, auto), not fixed pixels.
        const unchanged = !moved ||
          designGestureRectUnchanged(start, latestRawRect) ||
          sameDesignGestureStyles(latestStyles, authoredForRect(start).styles);
        cleanup(!unchanged);
        if (!moved) {
          finishClickSelection();
          return;
        }
        if (unchanged) {
          restorePreview();
          return;
        }
        publishDesignGestureLivePreview(
          workspaceId,
          frame.file,
          details.oid,
          latestStyles,
          { settle: true },
        );
        void updateDesignNodeStylesCached(workspaceId, {
          frame: frame.file,
          nodeId: details.oid,
          sourceVersion: frame.sourceVersion,
          styles: latestStyles,
        }).catch((gestureError) => {
          restorePreview();
          toast.error(
            `Couldn’t ${gestureMode === "move" ? "move" : "resize"} the design element`,
            {
              description: errorMessage(gestureError),
            },
          );
        });
      };

      const cancel = () => {
        cleanup();
        restorePreview();
      };

      gestureCancelRef.current?.();
      gestureCancelRef.current = beginDesignPointerGesture({
        target: event.currentTarget,
        pointerId: event.pointerId,
        cursor:
          gestureMode === "move"
            ? DESIGN_ARROW_CURSOR
            : (DESIGN_RESIZE_HANDLES.find((item) => item.handle === gestureMode)
                ?.cursor ?? designResizeCursor(45)),
        onMove: move,
        onFinish: finish,
        onCancel: cancel,
      });
    },
    [
      active,
      activeTool,
      childGeometryDetails,
      folder,
      holdNudgesFor,
      liveDesignZoom,
      newDesignTab,
      parentOutlineDetails,
      peerGeometryDetails,
      savedEditingSession,
      selectedNodeDetailsList,
      selectedFrameHasFlow,
      showNestTarget,
      selectedRuntimeTree,
      startFrameGesture,
      startFrameGroupMove,
      startNodeGroupMove,
      view.selectedNodeIds,
      workspaceId,
      refuseMixedMove,
    ],
  );

  /** Space-drag, or a drag with the Hand tool, pans by directly painting the
   * world, then persists on release. */
  const startPan = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (
        !workspaceId ||
        !active ||
        !event.isPrimary ||
        (event.button !== 1 && !(event.button === 0 && (spacePressedRef.current || handToolRef.current)))
      ) {
        return false;
      }
      event.preventDefault();
      gestureCancelRef.current?.();
      const startX = event.clientX;
      const startY = event.clientY;
      if (wheelPaintFrameRef.current !== null) paintPendingWheelGesture();
      // The wheel camera may be a paint ahead of persisted state. Transfer that
      // exact camera to the hand and retire its timer before starting the drag.
      const camera = wheelViewportRef.current ?? view;
      const start: DesignViewport = {
        zoom: camera.zoom,
        panX: camera.panX,
        panY: camera.panY,
      };
      const ownerIsCurrent = () =>
        canvasDocumentOwnerRef.current === canvasDocumentOwner &&
        designWorkspaceView(workspaceId).directoryId === canvasDirectoryId;
      cancelPendingWheelGesture();
      wheelViewportRef.current = start;
      gestureFrameClock.start();
      panGestureRef.current = true;
      let latest: DesignViewport = start;

      const move = (pointerEvent: PointerEvent) => {
        if (!ownerIsCurrent()) return;
        latest = panDesignViewport(start, pointerEvent.clientX - startX, pointerEvent.clientY - startY);
        wheelViewportRef.current = latest;
        paintDesignCanvasCamera(worldRef.current, latest, true);
        refreshFrameResidency("camera");
        cancelDesignFrameIntentDwell(workspaceId);
        designBackgroundWork.touch();
      };

      const settle = (viewport: DesignViewport) => {
        panGestureRef.current = false;
        gestureCancelRef.current = null;
        cancelPendingWheelGesture();
        // Directory replacement already published its own view. Releasing the
        // retired hand must not restore the old camera or selection into it.
        if (!ownerIsCurrent()) return;
        paintDesignCanvasCamera(worldRef.current, viewport, false);
        setViewport(workspaceId, viewport, canvasPageOwner);
      };
      gestureCancelRef.current = beginDesignPointerGesture({
        target: event.currentTarget,
        pointerId: event.pointerId,
        cursor: "grabbing",
        onMove: move,
        onFinish: () => settle(latest),
        onCancel: () => settle(start),
      });
      return true;
    },
    [
      active,
      cancelPendingWheelGesture,
      paintPendingWheelGesture,
      canvasDirectoryId,
      canvasDocumentOwner,
      canvasPageOwner,
      gestureFrameClock,
      setViewport,
      refreshFrameResidency,
      view,
      workspaceId,
    ],
  );

  const pendingGroupRef = useRef<PendingGroup | null>(null);
  /** The last paste, and the selection it leads to. */
  const pasteAheadRef = useRef<{ token: string; led: Promise<DesignWorkspaceViewState | null> } | null>(null);
  const clipboardRef = useRef<{
    group?: PendingGroup;
    token: string; frame: DesignCanvasFrameWire; nodeId: string | null;
    owner: ReturnType<typeof captureDesignPageOwner>;
    directoryRevision: number | undefined;
    appearance: Promise<DesignRuntimeNodeDetails | null>;
    component: ReturnType<typeof captureDesignFrameComponentCopy>;
    /** A cut's source as it was before the cut removed the selection. */
    cut?: { source: string; sourceVersion: string };
    /** What a paste needs once the copied frame has changed. */
    held: Promise<{ frame: DesignCanvasFrameWire; source: string; appearance: DesignRuntimeNodeDetails } | null> | null;
    /** The layers already pasted from it: the next one goes beside them. */
    pasted: Set<string>;
  } | null>(null);
  const keyboardCopyRef = useRef<() => boolean>(() => false);
  /** Resolves true once the cut is on the clipboard and its selection may go. */
  const keyboardCutRef = useRef<() => Promise<boolean>>(async () => false);
  /** Whether focus was last owned inside this visible surface, and whether a
   * panel control gained that focus by pointer rather than keyboard. */
  const designFocusOwnerRef = useRef(false);
  // ⌘L opens Ask agent from the canvas and, inside its composer, closes it.
  useEffect(() => {
    if (!active) return;
    const keyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      const focused = document.activeElement;
      const inAsk = focused instanceof Element && Boolean(focused.closest("[data-design-canvas-ask]"));
      // Escape turns the chat box back into the bar, once nothing in it needs the key.
      if (newDesignTab && inAsk && event.key === "Escape") {
        event.preventDefault();
        toggleAsk();
        return;
      }
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "l") return;
      const onCanvas =
        !isEditableHotkeyTarget(event.target) &&
        focused instanceof Element &&
        (Boolean(focused.closest(DESIGN_SURFACE_SELECTOR)) || (focused === document.body && designFocusOwnerRef.current));
      if (!inAsk && !onCanvas) return;
      if (!inAsk && (!activeChatId || !workspaceId)) return;
      event.preventDefault();
      if (bringDesignPanelsBack(workspaceId!) && askRequested) return;
      toggleAsk();
    };
    window.addEventListener("keydown", keyDown);
    return () => window.removeEventListener("keydown", keyDown);
  }, [active, activeChatId, askRequested, newDesignTab, toggleAsk, workspaceId]);
  useEffect(() => {
    if (!active) return;
    const pointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return;
      const inSurface = Boolean(event.target.closest(DESIGN_FOCUS_OWNER_SELECTOR));
      const control = event.target.closest<HTMLElement>(DESIGN_CLICKED_CONTROL);
      if (control) control.dataset.designPointerFocus = "";
      designFocusOwnerRef.current = inSurface;
    };
    const focusIn = (event: FocusEvent) => {
      if (!(event.target instanceof Element) || event.target === document.body) return;
      const inSurface = Boolean(event.target.closest(DESIGN_FOCUS_OWNER_SELECTOR));
      if (event.target instanceof HTMLElement && event.target.matches(DESIGN_CLICKED_CONTROL) && getLastInputModality() === "keyboard")
        delete event.target.dataset.designPointerFocus;
      designFocusOwnerRef.current = inSurface;
    };
    document.addEventListener("pointerdown", pointerDown, true);
    document.addEventListener("focusin", focusIn, true);
    return () => {
      document.removeEventListener("pointerdown", pointerDown, true);
      document.removeEventListener("focusin", focusIn, true);
      designFocusOwnerRef.current = false;
    };
  }, [active]);
  useEffect(() => {
    if (!active || !workspaceId || !folder) return;
    const owns = (event: ClipboardEvent) => {
      const activeElement = document.activeElement;
      const surfaceFocused =
        activeElement instanceof Element &&
        (activeElement.closest(DESIGN_SURFACE_SELECTOR) ||
          (activeElement === document.body && designFocusOwnerRef.current));
      return !gestureCancelRef.current && !event.defaultPrevented &&
        !isEditableHotkeyTarget(event.target) && surfaceFocused &&
        !window.getSelection()?.toString();
    };
    const readAppearance = async (frame: DesignCanvasFrameWire, nodeId: string | null) => {
      const runtime = await waitForDesignFrameRuntime(workspaceId, frame.file, 2_000, { sourceVersion: frame.sourceVersion });
      if (!runtime) return null;
      const rootId = useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[frame.file]?.snapshot?.frame.oid;
      return runtime.getNodeDetails(nodeId ?? rootId ?? DESIGN_RUNTIME_DOCUMENT_BODY_ID, undefined, { relocation: true });
    };
    const saving = () => !!nudgeCommitRef.current || !!queuedNudgeRef.current || !!waitedMoveRef.current || hasPendingDesignEdits(workspaceId);
    /** Until what was pressed before is saved, an arrow that waits for its turn included. */
    const saved = async () => {
      for (const until = performance.now() + 3_000; saving() && performance.now() < until;) {
        await Promise.all([nudgeCommitRef.current, waitedMoveRef.current]).catch(() => {});
        await waitForPendingDesignEdits(workspaceId);
        if (saving()) await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    };
    /** The copied source, kept for a paste after its frame has changed. A save
     * under way at the copy belongs to it. */
    const holdCopy = async (copied: DesignCanvasFrameWire, nodeId: string | null, appearance: ReturnType<typeof readAppearance>) => {
      const bridge = getActiveBridge();
      if (!bridge || !designCutPasteSupported(bridge, workspaceId)) return null;
      const waits = saving();
      if (waits) await saved();
      const frame = waits ? await settledDesignFrame(workspaceId, copied) : copied;
      if (!frame) return null;
      const [document, details] = await Promise.all([designFrame(workspaceId, frame.file, 0),
        frame.sourceVersion === copied.sourceVersion ? appearance : readAppearance(frame, nodeId)]);
      return details && document.sourceVersion === frame.sourceVersion ? { frame, source: document.source, appearance: details } : null;
    };
    const captureCopy = (includePendingGroup = true) => {
      const view = designWorkspaceView(workspaceId);
      const origin = { token: crypto.randomUUID(), pasted: new Set<string>(), owner: captureDesignPageOwner(workspaceId), directoryRevision: view.directoryRevision };
      const group = includePendingGroup ? pendingGroupRef.current : null;
      if (group?.ownsSelection()) {
        const appearance = group.ready.then(result => result && readAppearance(result.frame, group.nodeId)).catch(() => null);
        return { ...origin, group, frame: group.frame, nodeId: group.nodeId, component: null, appearance,
          held: group.ready.then(result => result && holdCopy(result.frame, group.nodeId, appearance)).catch(() => null) };
      }
      const frame = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames.find(item => item.file === view.selectedFrame);
      if (!frame || (!view.frameSelected && !view.selectedNodeId)) return null;
      if (view.selectedTargets.length > 1 || view.selectedNodeIds.length > 1) {
        toast.info("Copy one layer or frame at a time."); return null;
      }
      const nodeId = frame.kind === "text" ? null : view.selectedNodeId;
      if (nodeId && isDesignComponentPartNodeId(nodeId)) return null;
      const component = nodeId ? null : captureDesignFrameComponentCopy(workspaceId, frame);
      if (component?.identityUnknown) { toast.error("This frame's component identity is unavailable."); return null; }
      const appearance = readAppearance(frame, nodeId).catch(() => null);
      return { ...origin, frame, nodeId, component, appearance,
        held: includePendingGroup && !component?.componentCopy ? holdCopy(frame, nodeId, appearance).catch(() => null) : null };
    };
    const writeCopy = (event: ClipboardEvent, clip: NonNullable<ReturnType<typeof captureCopy>>) => {
      if (!event.clipboardData) return;
      clipboardRef.current = clip;
      writeDesignClipboardToken(event.clipboardData, clip.token);
      event.preventDefault();
    };
    const copy = (event: ClipboardEvent) => {
      if (!event.clipboardData || !owns(event)) return;
      const clip = captureCopy();
      if (clip) writeCopy(event, clip);
    };
    keyboardCopyRef.current = () => {
      const clip = captureCopy();
      if (!clip) return false;
      if ("group" in clip) {
        // Publish the pending group's token before an immediately following Paste.
        // Electron can dispatch Copy to a different target than the canvas key.
        const write = (event: ClipboardEvent) => writeCopy(event, clip);
        window.addEventListener("copy", write, true);
        try {
          document.execCommand?.("copy");
        } catch {
          // Some hosts reject the command even during a keyboard gesture.
        } finally {
          window.removeEventListener("copy", write, true);
        }
        if (clipboardRef.current === clip) return true;
      }
      clipboardRef.current = clip;
      void navigator.clipboard.writeText(`Zeros Design selection: ${clip.token}`).catch(() => {});
      return true;
    };
    keyboardCutRef.current = async () => {
      const view = designWorkspaceView(workspaceId), { signal } = nodeCommands.current;
      const clip = captureCopy(false);
      if (!clip) return false;
      const bridge = getActiveBridge();
      if (!bridge || !designCutPasteSupported(bridge, workspaceId)) {
        toast.error("Update the Local engine to cut and paste."); return false;
      }
      if (clip.component?.componentCopy) { toast.info("Copy a component instead of cutting it."); return false; }
      // Paste reads the layer from this source once the cut has removed it,
      // so nothing is deleted until the exact source shown is captured.
      const [document, appearance] = await Promise.all([
        designFrame(workspaceId, clip.frame.file, 0).catch(() => null), clip.appearance]);
      if (!document || document.sourceVersion !== clip.frame.sourceVersion || (clip.nodeId && !appearance)) {
        toast.error("Couldn’t cut the selection", { description: "It changed while it was being cut. Try again." });
        return false;
      }
      const currentCut = () => !signal.aborted && isCurrentDesignPageOwner(clip.owner) &&
        (!!clip.nodeId || designSelectionUnchangedSince(workspaceId, view));
      if (!currentCut()) return false;
      // Paste matches this token on the system clipboard: without it the cut
      // could not come back, so nothing is deleted.
      const written = await navigator.clipboard.writeText(`Zeros Design selection: ${clip.token}`).then(() => true, () => false);
      if (!written) { toast.error("Couldn’t cut the selection", { description: "The clipboard is unavailable." }); return false; }
      // The system clipboard now names this token: keep its payload even
      // when the cut stops here, so paste still has what was captured.
      clipboardRef.current = { ...clip, cut: { source: document.source, sourceVersion: document.sourceVersion } };
      // A save that landed meanwhile would be deleted without being captured.
      const current = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames.find(item => item.file === clip.frame.file);
      if (!currentCut()) return false;
      if (current?.sourceVersion !== document.sourceVersion) {
        toast.error("Couldn’t cut the selection", { description: "It changed while it was being cut. Try again." });
        return false;
      }
      return true;
    };
    const paste = (event: ClipboardEvent) => {
      const copied = clipboardRef.current;
      if (!copied || !owns(event)) return;
      const owner = captureDesignPageOwner(workspaceId);
      if (!designClipboardPasteAllowed({ workspaceId: copied.owner.workspaceId, directoryId: copied.owner.directoryId, directoryRevision: copied.directoryRevision },
        { workspaceId, directoryId: owner.directoryId, directoryRevision: designWorkspaceView(workspaceId).directoryRevision })) return;
      if (!matchesDesignClipboardToken(event.clipboardData, copied.token)) return;
      event.preventDefault();
      const atPaste = designWorkspaceView(workspaceId);
      const followGroup = copied.group?.ownsSelection();
      const lifetime = canvasLifetimeRef.current;
      const current = () => lifetime === canvasLifetimeRef.current && isCurrentDesignPageOwner(owner);
      const ahead = pasteAheadRef.current?.token === copied.token ? pasteAheadRef.current : null;
      const save = (async (): Promise<DesignWorkspaceViewState | null> => {
        // The copy becomes selected before its editor and clipboard are ready.
        // Follow the previous paste only if its selection still holds.
        const before = await ahead?.led;
        const latest = clipboardRef.current;
        if (latest?.token !== copied.token) return null;
        const group = latest.group ? await latest.group.ready : null;
        if (latest.group && !group) return null;
        const destinationView = before && designSelectionUnchangedSince(workspaceId, before)
          ? before : group && followGroup ? group.view : atPaste;
        const ownsPaste = () => current() && clipboardRef.current === latest && designSelectionUnchangedSince(workspaceId, destinationView);
        if (!ownsPaste()) return null;
        let clip = group ? { ...latest, group: undefined, frame: group.frame } : latest;
        const readFrames = () => designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data);
        let frames = readFrames();
        const ontoCanvas = !clip.nodeId && (!frames.some(item => item.file === destinationView.selectedFrame) || !destinationView.selectedNodeId &&
          (!destinationView.frameSelected || destinationView.selectedFrame === clip.frame.file));
        // A change still being saved would replace the destination under the paste.
        if (!ontoCanvas && saving()) {
          await saved();
          if (!ownsPaste()) return null;
          frames = readFrames();
        }
        let source = frames.find(item => item.file === clip.frame.file);
        const cut = clip.cut;
        // A scoped acknowledgement can briefly expose the exact copied source
        // only as a cover. Wait for authority before checking its generation.
        if (!cut && source && !isPreparedDesignFrame(source) && source.previous?.sourceVersion === clip.frame.sourceVersion) {
          await prepareDesignMovementFrame(workspaceId, clip.frame).catch(() => {});
          if (!ownsPaste()) return null;
          frames = readFrames();
          source = frames.find(item => item.file === clip.frame.file);
        }
        const destination = frames.find(item => item.file === destinationView.selectedFrame);
        let kept: string | undefined;
        // A copied main becomes an instance, which shows the main as it is now.
        if (!cut && !(ontoCanvas && source && clip.component?.componentCopy) && source?.sourceVersion !== clip.frame.sourceVersion) {
          // Its frame changed since: paste what was copied, as a cut does.
          const held = await clip.held;
          if (!ownsPaste()) return null;
          if (!held) { toast.error("The copied source changed. Copy it again."); return null; }
          clip = { ...clip, frame: held.frame, appearance: Promise.resolve(held.appearance) };
          if (source?.sourceVersion !== held.frame.sourceVersion) kept = held.source;
        }
        if (!clip.nodeId && cut) {
          // A cut frame comes back where it was, from the source the cut kept.
          const { x, y, width: w, height: h, z } = clip.frame;
          const result = await duplicateDesignFrameCached(workspaceId, clip.frame.file, owner.pageId,
            { sourceVersion: cut.sourceVersion, geometry: { x, y, w, h, z }, cutSource: cut.source, cutFrameId: clip.frame.frameId, cutTitle: clip.frame.title, cutKind: clip.frame.kind });
          const pasted = result.snapshot.frames.find(candidate => candidate.file === result.frame.file);
          if (pasted && ownsPaste()) void selectDesignFrame(workspaceId, pasted, { selected: true, reveal: true, owner }).catch(() => {});
          return null;
        }
        if (ontoCanvas && (source || kept !== undefined)) {
          void duplicateSelectedFrame("copy", { frame: kept === undefined ? source! : clip.frame, owner, anyPage: true, kept }); return null;
        }
        if (!destination || destination.kind === "text") throw new Error("Select a destination frame.");
        const appearance = await clip.appearance;
        if (!current() || !designSelectionUnchangedSince(workspaceId, destinationView)) return null;
        if (!appearance) throw new Error("The copied layer was not ready. Copy it again.");
        if (kept !== undefined && appearance.oid === DESIGN_RUNTIME_DOCUMENT_BODY_ID) throw new Error("The copied frame changed. Copy it again.");
        const duplicateNodeId = `copy-${crypto.randomUUID()}`;
        // A cut can leave only the picture. Keep the editor open until the
        // transfer finishes and its selection can keep it open on its own.
        const pasted = await readOpenedDesignFrame(workspaceId, destination.file, ownsPaste, async opened => {
          const runtime = designFrameRuntime(workspaceId, opened.file);
          if (!runtime) return null;
          const selected = destinationView.selectedNodeId;
          const target = selected ? await runtime.getNodeDetails(selected) : (await runtime.getSnapshot()).frame;
          if (!ownsPaste()) return null;
          const same = clip.frame.file === opened.file && selected === clip.nodeId || !!selected && clip.pasted.has(selected);
          const parentId = target && designPasteParent(target, same, canInsertDesignFrame(target) || target.tag === "body");
          if (!parentId) throw new Error("Select a container to paste into.");
          clip.pasted.add(duplicateNodeId);
          return transferDesignLayerOnCanvas({ workspaceId, folder, frame: clip.frame, frames: readFrames(), details: appearance,
            duplicateNodeId, componentCopy: clip.component?.componentCopy, cutSource: clip.cut?.source ?? kept,
            statePreview: clip.component?.statePreview, destination: opened, pasteParentId: parentId, origin: opened,
            detach: false, requireRelocation: true, isCurrent: current,
            presented: async next => { await waitForDesignFrameRuntime(workspaceId, next.file, 2_000, { sourceVersion: next.sourceVersion }); } });
        });
        if (pasted === null) {
          if (ownsPaste()) throw new Error("The destination frame is still loading.");
          return null;
        }
        if (!pasted && ownsPaste()) throw new Error("The paste destination changed.");
        const advanced = designClipboardFollowedFrame({ frame: clip.frame.file, nodeId: clip.nodeId, cut: !!clip.cut || kept !== undefined }, destination.file, pasted,
          designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data));
        if (advanced && isPreparedDesignFrame(advanced) && clipboardRef.current === latest) {
          const nodeId = clip.nodeId!;
          clipboardRef.current = { ...clip, frame: advanced,
            appearance: waitForDesignFrameRuntime(workspaceId, advanced.file, 2_000, { sourceVersion: advanced.sourceVersion })
              .then(runtime => runtime ? runtime.getNodeDetails(nodeId, undefined, { relocation: true }) : null)
              .catch(() => null) };
        }
        const led = designWorkspaceView(workspaceId);
        return led.selectedNodeId === duplicateNodeId ? led : null;
      })();
      pasteAheadRef.current = { token: copied.token, led: save.catch(() => null) };
      savedEditingSession?.retain(save);
      void save.catch(error => { if (current()) toast.error(copied.cut && !copied.nodeId ? "Couldn’t paste the frame" : "Couldn’t paste the selection", { description: errorMessage(error) }); });
    };
    window.addEventListener("copy", copy);
    window.addEventListener("paste", paste);
    return () => { keyboardCopyRef.current = () => false; keyboardCutRef.current = async () => false; window.removeEventListener("copy", copy); window.removeEventListener("paste", paste); };
  }, [active, workspaceId, folder, duplicateSelectedFrame, savedEditingSession]);

  useEffect(() => active && workspaceId ? guardDesignTyping({
    owns: ({ target }) => !gestureCancelRef.current && !isEditableHotkeyTarget(target) && (target === document.body ? designFocusOwnerRef.current
      : target instanceof Node && !!viewportRef.current?.contains(target) && !(target instanceof Element && target.closest("[data-design-canvas-ask]"))),
    command: (event) => {
      if (!/^\p{L}$/u.test(event.key)) return designCameraShortcut(event) || (newDesignTab && (designStackShortcut(event) || "+=-".includes(event.key))) ? "changes" : null;
      const one = (letters: string) => letters.split("").some((letter) => matchesShortcutLetter(event, letter));
      if (event.shiftKey) return one(newDesignTab ? "ahn" : "an") ? "saves" : newDesignTab && one("s") ? "changes" : null;
      return one("v") ? "back" : one(newDesignTab ? "htfarsl" : "htfar") ? "changes" : null;
    },
    remember: () => {
      const tool = activeToolRef.current, panels = rememberDesignPanels(workspaceId);
      return () => { panels(); if (activeToolRef.current !== tool) activateTool(tool); };
    },
  }) : undefined, [active, activateTool, newDesignTab, workspaceId]);

  // Canvas shortcuts are focus-scoped and attach only while the visible design
  // surface is active, protecting other inputs and retained Home shells.
  useEffect(() => {
    if (!active) return;
    const keyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancelWaitingCommands();
      // A held pointer gesture is modal and owns the keyboard while it runs, wherever
      // focus sits (a drag often starts from a Layers selection). Escape aborts it;
      // nothing else may retarget, delete, duplicate or resize the held element. An
      // Escape that reached the selection stack would unmount the overlay the gesture
      // paints and still commit on release.
      if (gestureCancelRef.current) {
        if (event.key === "Escape") {
          event.preventDefault();
          gestureCancelRef.current();
          // Aborting an insertion drag hands the tool back too, exactly as
          // Escape does when one is armed but not yet dragging.
          if (activeTool !== "select") activateTool("select");
        }
        return;
      }
      const viewport = viewportRef.current;
      if (!viewport) return;
      if (event.defaultPrevented || event.isComposing) return;
      // Ask agent's composer is the chat's: its buttons keep Space, Escape,
      // Delete and letters, as they do in the chat column.
      if (event.target instanceof Element && event.target.closest("[data-design-canvas-ask]")) return;
      if (event.key === "Escape" && currentPlaybackRef.current) {
        event.preventDefault();
        stopFramePlayback(currentPlaybackRef.current.id);
        return;
      }
      // The toggle owns native Space/Enter activation, even though it sits
      // inside the canvas that normally uses Space to pan.
      if (event.target instanceof Element && event.target.closest("[data-design-frame-play]")) return;
      if (designFocusedControlKeepsKey(event)) return;
      const editableTarget = isEditableHotkeyTarget(event.target);
      // Option measures; it never types, moves, or deletes anything. Reading it
      // outside the canvas's own focus scope is what makes the overlay appear
      // right after a Layers row click, where focus lives in the sidebar.
      if (!editableTarget) {
        syncMeasureModifier(event.altKey);
        syncStructureModifier(designStructureModifierPressed(event));
      }
      const activeElement = document.activeElement;
      // A committed field can blur all the way to BODY. With no other focus
      // owner, the visible design surface still owns its canvas shortcuts.
      // The directory and page menus hand focus back to their triggers; keys
      // pressed there must not delete, nudge or switch tools on the canvas.
      const designSurfaceFocused =
        activeElement instanceof Element &&
        !activeElement.closest("[data-design-directory-trigger], [data-design-page-trigger]") &&
        (Boolean(activeElement.closest(DESIGN_SURFACE_SELECTOR)) ||
          (activeElement === document.body && designFocusOwnerRef.current));
      const shortcutView = designWorkspaceView(workspaceId);
      const shortcutFrame = workspaceId ? designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames.find(frame => frame.file === shortcutView.selectedFrame) : undefined;
      const selectedNodeIsTarget = Boolean(shortcutFrame && shortcutView.selectedNodeId);
      const selectedFrameIsTarget = Boolean(shortcutFrame && shortcutView.frameSelected);
      const boldTarget = designSurfaceFocused && !editableTarget && shortcutFrame && shortcutView.selectedNodeIds.length === 1 &&
        (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && matchesShortcutLetter(event, "b") ? shortcutFrame : null;
      if (boldTarget && selectedNodeDetails?.oid !== shortcutView.selectedNodeId) {
        // The layer was just selected; whether it is a text isn't known yet.
        event.preventDefault();
        return;
      }
      if (boldTarget && selectedNodeDetails && canEditDesignNodeText(selectedNodeDetails) && !designCanvasStyleToolsBlocked(boldTarget, [selectedNodeDetails.oid])) {
        // This key comes here before the workspace could refuse it (`claimBold`).
        if (savedEditingSession && !savedEditingSession.enter()) return;
        event.preventDefault();
        if (!event.repeat) {
          const weight = selectedNodeDetails.styles.fontWeight;
          void commitInlineSpacing(boldTarget, selectedNodeDetails, { "font-weight": weight === "bold" || Number(weight) >= 600 ? "400" : "700" });
        }
        return;
      }
      const bringing = !editableTarget && designSurfaceFocused && shortcutFrame && workspaceId && !shortcutView.selectedTargets.length && designLayersShortcut(event)
        ? designHistoryRunning(workspaceId) : undefined;
      if (bringing && workspaceId) {
        // The undo that still runs brings back the layers this key is about.
        event.preventDefault();
        const again = new KeyboardEvent("keydown", event);
        holdDesignHistory(workspaceId, bringing.then(() => designHistorySelectionShown(workspaceId)).then(() => {
          if (designWorkspaceView(workspaceId).selectionEvent === shortcutView.selectionEvent) viewportRef.current?.dispatchEvent(again);
        }));
        return;
      }
      const selectionShortcut = resolveDesignSelectionShortcut(
        event,
        editableTarget,
        designSurfaceFocused && (selectedNodeIsTarget || selectedFrameIsTarget),
      );
      // An arrow owns its preview before it submits a save. Copy already
      // waits for that save while keeping the clipboard gesture synchronous.
      if (selectionShortcut && nudgeGestureRef.current) finishNodeNudge();
      const move = waitedMoveRef.current ?? (selectionShortcut ? nudgeCommitRef.current : null);
      const arrow = queuedNudgeRef.current?.selectionEvent === shortcutView.selectionEvent ? queuedNudgeRef.current : null;
      if ((arrow || keysAfterArrowRef.current.length || move) && !editableTarget && designSurfaceFocused &&
        (designLayersShortcut(event) || selectionShortcut === "cut") && !(arrow && !arrow.then?.length && designStackShortcut(event))) {
        event.preventDefault();
        const again = new KeyboardEvent("keydown", event);
        if (!arrow) {
          if (keysAfterArrowRef.current.length) keysAfterArrowRef.current.push(again);
          else pressWaitingKeys([again], move, waitedMoveRef.current ? undefined : shortcutView);
        } else {
          arrow.released = true;
          (arrow.then ??= []).push(again);
        }
        return;
      }
      if (!editableTarget && designSurfaceFocused && shortcutFrame && shortcutView.selectedNodeId && workspaceId && folder &&
        (event.metaKey || event.ctrlKey) && (event.altKey ? !event.shiftKey : matchesShortcutLetter(event, "g"))) {
        const kind = event.shiftKey ? "ungroup" : event.altKey ? "frame" : "group";
        const owner = captureDesignPageOwner(workspaceId);
        const lifetime = canvasLifetimeRef.current;
        const current = () => lifetime === canvasLifetimeRef.current && isCurrentDesignPageOwner(owner);
        const wrapperId = kind === "ungroup" ? null : `selection-${kind}-${crypto.randomUUID()}`;
        let grouped: GroupSelection | null = null;
        let command: ReturnType<typeof runDesignLayersCommand>;
        const measureAndSave = () => runDesignLayersCommand(workspaceId, current, async (measuredFrame, layers) => {
          if (layers.selectedTargets.some(t => t.frame !== measuredFrame.file)) throw new Error("Select layers in one frame.");
          const ids = layers.selectedNodeIds;
          if (designCanvasStyleToolsBlocked(measuredFrame, ids)) throw new Error("Group layers in their main component instead.");
          const runtime = await waitForDesignFrameRuntime(workspaceId, measuredFrame.file, 2_000, { sourceVersion: measuredFrame.sourceVersion });
          if (!current()) return;
          if (!runtime) throw new Error("The frame is still preparing.");
          const nodes = await Promise.all(ids.map(id => runtime.getNodeDetails(id)));
          if (nodes.some(node => !node)) throw new Error("Select layers inside a container.");
          let operations;
          let selectIds: string[];
          if (kind === "ungroup") {
            if (nodes.length !== 1) throw new Error("Select one group to ungroup.");
            const group = nodes[0]!;
            const parent = group.layout?.parentId ? await runtime.getNodeDetails(group.layout.parentId) : null;
            if (!parent) throw new Error("Select a group inside a container.");
            const runtimeSnapshot = await runtime.getSnapshot();
            const childIds = designTreeChildIds(runtimeSnapshot.tree, group.oid, runtimeSnapshot.frame.oid);
            if (childIds.length === 0) throw new Error("The group's layers are still preparing.");
            const children = await Promise.all(childIds.map(id => runtime.getNodeDetails(id)));
            if (children.some(node => !node)) throw new Error("The group's layers are still preparing.");
            if (children.some(node => node?.visible === false))
              throw new Error("Show the group's hidden layers before ungrouping it.");
            operations = designUngroupOperations(parent, group, children as DesignRuntimeNodeDetails[]);
            selectIds = childIds;
          } else {
            const parentId = nodes[0]?.layout?.parentId;
            const parent = parentId ? await runtime.getNodeDetails(parentId) : null;
            if (!parent) throw new Error("Select layers inside a container.");
            const runtimeSnapshot = await runtime.getSnapshot();
            const siblingOrder = new Map(
              designTreeChildIds(runtimeSnapshot.tree, parent.oid, runtimeSnapshot.frame.oid).map((nodeId, index) => [nodeId, index] as const),
            );
            const orderedNodes = [...(nodes as DesignRuntimeNodeDetails[])].sort(
              (first, second) => (siblingOrder.get(first.oid) ?? 0) - (siblingOrder.get(second.oid) ?? 0),
            );
            const siblings = await readDesignLayers(runtime, [...siblingOrder.keys()]);
            operations = designWrapSelectionOperations(parent, orderedNodes, wrapperId!, kind, siblings);
            operations.push(...await keptLookOf(operations, wrapperId!, siblings, { workspaceId, frame: measuredFrame, runtime }));
            selectIds = [wrapperId!];
          }
          if (!current()) return;
          const result = await applyDesignEditCached(workspaceId, measuredFrame, { schemaVersion: 1, transactionId: `desktop:${crypto.randomUUID()}`,
            actor: { kind: "human", id: "desktop" }, intent: kind === "ungroup" ? "Ungroup selection" : kind === "frame" ? "Frame selection" : "Group selection", createdAt: Date.now(), operations },
            { isCurrent: current, movementGuard: { sourceVersion: measuredFrame.sourceVersion, geometry: frameGeometry(measuredFrame) } });
          const frame = result.snapshot?.frames.find(f => f.file === measuredFrame.file);
          if (frame && command.follows()) {
            const selecting = { workspaceId, folder, frame, owner, ...designSelectsWhatItMade(workspaceId) };
            void (wrapperId ? selectDesignNode({ ...selecting, nodeId: wrapperId }) : selectDesignNodes({ ...selecting, nodeIds: selectIds })).catch(() => {});
            const view = designWorkspaceView(workspaceId);
            if (view.selectedNodeId === wrapperId && view.selectedFrame === frame.file) grouped = { frame, view };
          }
          return selectIds;
        });
        handleShortcutLetter(event, "g", () => {
          if (event.repeat || !current()) return;
          command = measureAndSave();
          followCopies(command.selects);
          const save = command.done;
          if (wrapperId) {
            // Clipboard events must publish their token synchronously. Bind Copy
            // to this command's result even while its old selection is on screen.
            const pending: PendingGroup = { frame: shortcutFrame, nodeId: wrapperId, ownsSelection: command.follows,
              ready: save.then(() => grouped, () => null) };
            pendingGroupRef.current = pending;
            void pending.ready.then(() => { if (pendingGroupRef.current === pending) pendingGroupRef.current = null; });
          }
          savedEditingSession?.retain(save);
          void save.catch(error => { if (current()) toast.error(kind === "ungroup" ? "Couldn’t ungroup selection" : "Couldn’t group selection", { description: errorMessage(error) }); });
        });
        if (event.defaultPrevented) return;
      }
      if (!editableTarget && designSurfaceFocused && shortcutFrame && shortcutView.selectedNodeId && workspaceId && folder &&
        event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && matchesShortcutLetter(event, "a")) {
        event.preventDefault();
        if (event.repeat) return;
        const owner = captureDesignPageOwner(workspaceId);
        const lifetime = canvasLifetimeRef.current;
        const current = () => lifetime === canvasLifetimeRef.current && isCurrentDesignPageOwner(owner);
        const wrapping = runDesignLayersCommand(workspaceId, current, async (measuredFrame, layers) => {
          if (layers.selectedTargets.some(t => t.frame !== measuredFrame.file)) throw new Error("Select layers in one frame.");
          const ids = layers.selectedNodeIds;
          if (designCanvasStyleToolsBlocked(measuredFrame, ids)) throw new Error("Wrap layers in their main component instead.");
          const runtime = designFrameRuntime(workspaceId, measuredFrame.file);
          if (!runtime || runtime.sourceVersion !== measuredFrame.sourceVersion) throw new Error("The frame is still preparing.");
          const nodes = await Promise.all(ids.map(id => runtime.getNodeDetails(id)));
          const parentId = nodes[0]?.layout?.parentId;
          const parent = parentId ? await runtime.getNodeDetails(parentId) : null;
          if (!parent || nodes.some(n => !n)) throw new Error("Select layers inside a container.");
          if (!current()) return;
          const id = `flow-${crypto.randomUUID()}`;
          const operations = designWrapInFlow(parent, nodes as DesignRuntimeNodeDetails[], id);
          const { tree, frame: root } = await runtime.getSnapshot();
          const siblings = await readDesignLayers(runtime, designTreeChildIds(tree, parent.oid, root.oid));
          operations.push(...await keptLookOf(operations, id, siblings, { workspaceId, frame: measuredFrame, runtime }));
          if (!current()) return;
          const result = await applyDesignEditCached(workspaceId, measuredFrame, { schemaVersion: 1, transactionId: `desktop:${crypto.randomUUID()}`,
            actor: { kind: "human", id: "desktop" }, intent: "Wrap selection in flow", createdAt: Date.now(), operations },
            { isCurrent: current, movementGuard: { sourceVersion: measuredFrame.sourceVersion, geometry: frameGeometry(measuredFrame) } });
          const frame = result.snapshot?.frames.find(f => f.file === measuredFrame.file);
          // The saved wrapper reaches the runtime with the next source; its
          // identity is selected now and its details follow.
          if (frame && wrapping.follows()) void selectDesignNode({ workspaceId, folder, frame, nodeId: id, owner, ...designSelectsWhatItMade(workspaceId) }).catch(() => {});
          return [id];
        });
        followCopies(wrapping.selects);
        savedEditingSession?.retain(wrapping.done);
        void wrapping.done.catch(error => { if (current()) toast.error("Couldn’t wrap selection in flow", { description: errorMessage(error) }); });
        return;
      }
      if (selectionShortcut) {
        if (selectionShortcut === "copy") {
          if (window.getSelection()?.toString()) return;
          // Claim the chord before the shell's copy-worktree-path fallback.
          event.preventDefault();
          keyboardCopyRef.current();
          return;
        }
        event.preventDefault();
        if (newDesignTab && workspaceId && selectionShortcut !== "cut" && shortcutView.selectedTargets.length > 1) {
          const across = designAcrossSelection(workspaceId);
          const checking = across && waitForDesignNodeFrames(workspaceId, across.partly.map(({ frame }) => frame), nodeCommands.current.signal);
          if (checking) {
            void checking.then(ready => {
              if (!ready || !designSelectionUnchangedSince(workspaceId, shortcutView)) return;
              if (selectionShortcut === "delete") deleteAcrossFrames();
              else duplicateAcrossFrames();
            }).catch(error => toast.error(selectionShortcut === "delete" ? "Couldn’t delete everything" : "Couldn’t duplicate everything", { description: errorMessage(error) }));
            return;
          }
        }
        if (selectionShortcut === "cut") {
          const { signal } = nodeCommands.current;
          void keyboardCutRef.current().then(cut => {
            if (!cut || signal.aborted) return;
            if (selectedNodeIsTarget) void deleteSelectedNode(undefined, shortcutView);
            else if (shortcutFrame) void onDeleteFrame(shortcutFrame);
          });
        } else if (selectionShortcut === "delete") {
          if (deleteAcrossFrames()) return;
          if (selectedNodeIsTarget) void deleteSelectedNode();
          else if (shortcutFrame) void deleteSelectedFrame(shortcutFrame);
        } else {
          if (duplicateAcrossFrames()) return;
          followCopies(shortcutFrame?.kind === "text" || !selectedNodeIsTarget
            ? duplicateSelectedFrame().then((copy) => !!copy && !!workspaceId && designWorkspaceView(workspaceId).selectedFrame === copy.file)
            : duplicateSelectedNode());
        }
        return;
      }
      if (editableTarget) return;
      const arrowKey = !event.altKey && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key);
      const arrowShortcut = arrowKey && !event.metaKey && !event.ctrlKey;
      const escapeShortcut = event.key === "Escape";
      const toolShortcut =
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        ["v", "h", "t", "f", "a", "r"].some((letter) => matchesShortcutLetter(event, letter));
      const panelControlKeepsArrows =
        event.target instanceof Element &&
        event.target.closest('[data-design-panel-resize], [role="separator"]');
      const keyboardTreeFocus =
        activeElement instanceof HTMLElement &&
        Boolean(activeElement.closest("[data-design-frame-row], [data-design-layer-id]")) &&
        activeElement.dataset.designPointerFocus === undefined;
      const keyboardSegmentFocus =
        activeElement instanceof HTMLElement &&
        activeElement.classList.contains("zd-segment") &&
        activeElement.dataset.designPointerFocus === undefined;
      // Panel controls keep focus for their rings and for Tab/Escape, while
      // canvas-owned tool and nudge keys still act without a click back.
      // Keyboard-focused Layers rows keep every tree arrow, including edges
      // the tree itself cannot move past.
      const selectionPanel = newDesignTab ? designSelectionPanelShortcut(event) : null;
      const stackKey = newDesignTab ? designStackShortcut(event) : null;
      // A row of Layers that has the keyboard hides its own layer.
      const hideKey = newDesignTab && event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && matchesShortcutLetter(event, "h");
      // A card opened by pointer has the keyboard itself, none of its controls.
      const panFromCard = event.code === "Space" && activeElement?.matches('[data-design-card="beside"]') === true;
      const panelShortcutFocus =
        designSurfaceFocused &&
        (arrowShortcut || toolShortcut || selectionPanel || stackKey || hideKey || escapeShortcut || panFromCard) &&
        !panelControlKeepsArrows &&
        !(arrowShortcut && (keyboardTreeFocus || (keyboardSegmentFocus && !event.shiftKey)));
      if (!viewport.contains(document.activeElement) && !panelShortcutFocus) return;
      // A second arrow may already be waiting before Duplicate. Keep any
      // following presses on the other side of the command.
      const waiting = arrow?.then ?? keysAfterArrowRef.current;
      if (arrowKey && waiting.length) {
        event.preventDefault();
        waiting.push(new KeyboardEvent("keydown", event));
        return;
      }
      if (event.key === "Escape" && (nudgeGestureRef.current || queuedNudgeRef.current)) {
        event.preventDefault();
        finishNodeNudge(true);
        return;
      }
      if (event.key === "Escape" && hitStackMenu) {
        event.preventDefault();
        setHitStackMenu(null);
        return;
      }
      if (event.key === "Escape" && activeTool !== "select") {
        event.preventDefault();
        activateTool("select");
        return;
      }
      if (newDesignTab && event.key === "Escape" && workspaceId && bringDesignPanelsBack(workspaceId)) {
        event.preventDefault();
        return;
      }
      if (newDesignTab && event.key === "Escape" && askRequested) {
        event.preventDefault();
        toggleAsk();
        return;
      }
      if (event.code === "Space" && !event.repeat) {
        event.preventDefault();
        spacePressedRef.current = true;
        setSpacePressed(true);
        return;
      }
      if (
        event.altKey &&
        !event.metaKey &&
        !event.ctrlKey
      ) {
        const lifetime = canvasLifetimeRef.current;
        handleShortcutLetter(event, "t", () => {
          if (lifetime === canvasLifetimeRef.current) setThemeEditorOpen((current) => !current);
        });
        if (event.defaultPrevented) return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "a"
      ) {
        event.preventDefault();
        window.getSelection()?.removeAllRanges();
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)
      ) {
        const step = event.shiftKey ? 10 : 1;
        const handled = nudgeSelectedNode(
          event.key === "ArrowLeft"
            ? -step
            : event.key === "ArrowRight"
              ? step
              : 0,
          event.key === "ArrowUp"
            ? -step
            : event.key === "ArrowDown"
              ? step
              : 0,
          "resize",
        );
        if (handled) event.preventDefault();
        return;
      }
      if (event.key === "Escape" && view.selectedNodeId && selectedFrame) {
        event.preventDefault();
        // Escape leaves an instance: a part's parent is its instance.
        const parentId = isDesignComponentPartNodeId(view.selectedNodeId)
          ? designComponentPartHost(view.selectedNodeId)
          : designLayerParentId(selectedNavigationTree, view.selectedNodeId);
        if (parentId) {
          navigateToNode(parentId);
          if (keyboardTreeFocus) {
            const focusParentRow = () => {
              const row = document.querySelector<HTMLElement>(`[data-design-panel-row="${CSS.escape(layerRowKey(selectedFrame.file, parentId))}"]`);
              row?.focus({ preventScroll: true });
              return row !== null;
            };
            window.requestAnimationFrame(() => {
              if (focusParentRow()) return;
              window.requestAnimationFrame(() => focusParentRow());
            });
          }
        } else {
          void selectDesignFrame(workspaceId!, selectedFrame, {
            selected: true,
            reveal: true,
          });
        }
        if (!viewport.contains(document.activeElement) && !keyboardTreeFocus)
          viewport.focus({ preventScroll: true });
        return;
      }
      if (event.key === "Escape" && view.frameSelected && selectedDescription) {
        event.preventDefault();
        void selectDesignFrame(workspaceId!, selectedDescription);
        return;
      }
      if (
        event.key === "Enter" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        (view.selectedNodeId || view.frameSelected)
      ) {
        event.preventDefault();
        if (!view.selectedNodeId) {
          if (!event.shiftKey) {
            const child = selectedNavigationTree.find((node) => node.visible);
            if (child) navigateToNode(child.oid);
          }
          return;
        }
        if (event.shiftKey) {
          const parentId = designLayerParentId(
            selectedNavigationTree,
            view.selectedNodeId,
          );
          if (parentId) navigateToNode(parentId);
          else if (selectedFrame) {
            void selectDesignFrame(workspaceId!, selectedFrame, {
              selected: true,
              reveal: true,
            });
          }
          return;
        }
        const childId = designLayerChildId(
          selectedNavigationTree,
          view.selectedNodeId,
        );
        if (childId && selectedFrame && editMarkedText(selectedFrame, view.selectedNodeId, () => navigateToNode(childId))) return;
        if (childId) navigateToNode(childId);
        else if (selectedFrame && canEditDesignNodeText(selectedNodeDetails)) {
          finishInlineTextTool(selectedFrame, selectedNodeDetails);
        } else if (selectedFrame && !selectedNodeDetails) editTextOnceRead(selectedFrame, view.selectedNodeId);
        return;
      }
      if (
        event.key === "Tab" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        view.selectedNodeId
      ) {
        const siblingId = designLayerSiblingId(
          selectedNavigationTree,
          view.selectedNodeId,
          event.shiftKey ? -1 : 1,
        );
        if (!siblingId) return;
        event.preventDefault();
        navigateToNode(siblingId);
        return;
      }
      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)
      ) {
        const step = designNudgeStep(event.shiftKey);
        const handled = nudgeSelectedNode(
          event.key === "ArrowLeft"
            ? -step
            : event.key === "ArrowRight"
              ? step
              : 0,
          event.key === "ArrowUp"
            ? -step
            : event.key === "ArrowDown"
              ? step
              : 0,
          [event.key as DesignOrderKey],
          event.repeat,
        );
        if (handled) event.preventDefault();
        return;
      }
      if (selectionPanel && workspaceId) {
        event.preventDefault();
        // A held value would lose the panel under it.
        if (event.repeat || viewport.hasAttribute(DESIGN_PRESSED)) return;
        toggleDesignSelectionPanel(workspaceId, selectionPanel, frameViews.map(({ file }) => file));
        // A closed panel cannot keep the focus its own row or field held.
        if (!viewport.contains(document.activeElement)) viewport.focus({ preventScroll: true });
        return;
      }
      const cameraShortcut = designCameraShortcut(event);
      if (cameraShortcut === "select" || cameraShortcut === "hand") {
        event.preventDefault();
        activateTool(cameraShortcut);
        return;
      }
      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey
      ) {
        if (matchesShortcutLetter(event, "t")) {
          event.preventDefault();
          activateTool("text");
          return;
        }
        if (matchesShortcutLetter(event, "r")) {
          event.preventDefault();
          activateTool("rectangle");
          return;
        }
        if (
          matchesShortcutLetter(event, "f") ||
          matchesShortcutLetter(event, "a")
        ) {
          event.preventDefault();
          activateTool("frame");
          return;
        }
      }
      if (
        event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        itemsWritable &&
        event.key.toLowerCase() === "n"
      ) {
        event.preventDefault();
        activateTool("note");
        return;
      }
      if (newDesignTab && !event.metaKey && !event.ctrlKey && !event.altKey && (event.key === "+" || event.key === "=" || event.key === "-")) {
        event.preventDefault();
        if (event.key === "-") zoomActionsRef.current?.zoomOut();
        else zoomActionsRef.current?.zoomIn();
        return;
      }
      if (hideKey) {
        const hiding = event.repeat || !workspaceId ? null : designSelectionHiding(workspaceId);
        if (!hiding) return;
        event.preventDefault();
        void hiding.toggle();
        return;
      }
      if (stackKey) {
        if (event.repeat || nudgeGestureRef.current || !nudgeSelectedNode(0, 0, [stackKey])) return;
        event.preventDefault();
        finishNodeNudge();
        return;
      }
      if (newDesignTab && event.key === "F2" && !event.repeat && view.frameSelected && view.selectedTargets.length === 1) {
        const frame = frameViews.find((candidate) => candidate.file === view.selectedFrame);
        if (!frame || !isPreparedDesignFrame(frame)) return;
        event.preventDefault();
        startFrameRenameRef.current(frame);
        return;
      }
      if (cameraShortcut === "fit") {
        event.preventDefault();
        fitFrames(frameViews);
      } else if (cameraShortcut === "selection" && selectedDescription) {
        event.preventDefault();
        fitSelection();
      } else if (cameraShortcut === "actual") {
        event.preventDefault();
        zoomAt(1);
      }
    };
    // Releases are not filtered by target: a key held on the canvas may be let
    // go inside Ask agent's composer.
    const keyUp = (event: KeyboardEvent) => {
      if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
        const waiting = queuedNudgeRef.current?.then ?? keysAfterArrowRef.current;
        const last = waiting.at(-1);
        if (last?.type === "keydown" && last.key === event.key) waiting.push(new KeyboardEvent("keyup", event));
        else if (nudgeGestureRef.current || queuedNudgeRef.current) finishNodeNudge();
      }
      if (event.code === "Space") {
        spacePressedRef.current = false;
        setSpacePressed(false);
      }
      syncMeasureModifier(
        event.altKey && !isEditableHotkeyTarget(event.target),
      );
      syncStructureModifier(
        designStructureModifierPressed(event) && !isEditableHotkeyTarget(event.target),
      );
    };
    const blur = () => {
      spacePressedRef.current = false;
      setSpacePressed(false);
      syncMeasureModifier(false);
      syncStructureModifier(false);
      if (nudgeGestureRef.current || queuedNudgeRef.current) finishNodeNudge(true);
    };
    // A hidden window cannot deliver the release, so leaving the app must not
    // strand the measurement overlay on the canvas.
    const visibility = () => {
      if (document.visibilityState !== "visible") blur();
    };
    // The window folds the sidebar with the key that makes a text bold, and hears it first.
    // While words are styled the key is theirs (`listenDesignWordsKeys`).
    const claimBold = (event: KeyboardEvent) => {
      if (useDesignWordsStore.getState().edit) return;
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && matchesShortcutLetter(event, "b")) keyDown(event);
    };
    window.addEventListener("keydown", claimBold, true);
    window.addEventListener("keydown", keyDown);
    window.addEventListener("keyup", keyUp);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("keydown", claimBold, true);
      window.removeEventListener("keydown", keyDown);
      window.removeEventListener("keyup", keyUp);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [
    active,
    activeTool,
    activateTool,
    askRequested,
    deleteSelectedFrame,
    deleteAcrossFrames,
    cancelWaitingCommands,
    deleteSelectedNode,
    duplicateAcrossFrames,
    duplicateSelectedFrame,
    duplicateSelectedNode,
    followCopies,
    commitInlineSpacing,
    folder,
    savedEditingSession,
    editMarkedText,
    editTextOnceRead,
    finishInlineTextTool,
    finishNodeNudge,
    fitFrames,
    fitSelection,
    hitStackMenu,
    itemsWritable,
    newDesignTab,
    stopFramePlayback,
    nudgeSelectedNode,
    navigateToNode,
    onDeleteFrame,
    selectedDescription,
    selectedFrame,
    selectedNodeDetails,
    selectedNavigationTree,
    selectedRuntimeTree,
    frameViews,
    syncMeasureModifier,
    syncStructureModifier,
    view.frameSelected,
    view.selectedFrame,
    view.selectedNodeId,
    view.selectedTargets.length,
    workspaceId,
    zoomActionsRef,
    zoomAt,
    toggleAsk,
    pressWaitingKeys,
  ]);

  // Navigation/collapse during a drag must release window listeners and restore
  // the pre-gesture DOM geometry before the retained surface becomes inert.
  useLayoutEffect(
    () => () => {
      gestureCancelRef.current?.();
      gestureCancelRef.current = null;
      if (canvasHoverFrameRef.current !== null) {
        window.cancelAnimationFrame(canvasHoverFrameRef.current);
        canvasHoverFrameRef.current = null;
      }
      canvasHoverSampleRef.current = null;
      canvasHoverLastRef.current = null;
      const hoverOwner = canvasHoverOwnerRef.current;
      canvasHoverOwnerRef.current = null;
      if (hoverOwner) {
        void hoverDesignNode({
          workspaceId: hoverOwner.workspaceId,
          folder: hoverOwner.folder,
          frame: hoverOwner.frame.file,
          sourceVersion: hoverOwner.frame.sourceVersion,
          nodeId: null,
        });
      }
      // A hidden return must restore the camera the user actually saw. Merely
      // dropping the debounce leaves the DOM at the gesture scale and the
      // saved view at its previous scale. A replaced page/checkout cannot
      // receive this outgoing gesture's last position.
      const settled = wheelViewportRef.current;
      cancelPendingWheelGesture();
      if (settled && workspaceId && canvasFolderRef.current === folder &&
          canvasDocumentOwnerRef.current === canvasDocumentOwner)
        setViewport(workspaceId, settled, canvasPageOwner);
      hitStackGenerationRef.current += 1;
      canvasLifetimeRef.current += 1;
      cancelWaitingCommands();
      for (const retire of provisionalCopiesRef.current) retire();
      provisionalCopiesRef.current.clear();
      nudgeLifetimeRef.current += 1;
      finishNodeNudge(true);
      setHitStackMenu(null);
      setSelectionOverlaySuppressed(false);
      activateTool("select");
    },
    [active, canvasDocumentOwner, canvasPageOwner, folder, view.directoryId, workspaceId, activateTool, finishNodeNudge, cancelWaitingCommands, cancelPendingWheelGesture, setViewport],
  );

  // Hiding keeps the host-owned draft (including IME) mounted. Only a real
  // source owner change/unmount cancels it; memory grace is never edit authority.
  useLayoutEffect(() => () => {
      const edit = inlineTextEditRef.current;
      if (edit) {
        if (edit.unsaved && edit.status === "editing") handOutText("Your words weren’t saved", edit, inlineTextDraftRef.current);
        cancelInlineTextCommit(textCommitGuardRef.current, edit);
        if (edit.kind === "existing" && edit.marked) showDesignMarkedText(edit);
        if (edit.kind === "existing" && !(edit.marked && !edit.marked.plain) && workspaceId) {
          void clearDesignNodeTextPreviewTransient({
            workspaceId, frame: edit.frame, sourceVersion: edit.sourceVersion, nodeId: edit.nodeId,
            runtime: edit.runtime,
          }).catch(() => {});
        }
      }
      inlineTextEditRef.current = null;
      inlineTextPreviewRef.current.pending = null;
      renameSettledRef.current = true;
      setInlineTextEdit(null);
      setRenamingFrame(null);
  }, [canvasDocumentOwner, folder, workspaceId]);

  // --- EVENT HANDLERS ---

  const descendAtCanvasPoint = useCallback(
    (
      frame: DesignCanvasFrameWire,
      frameElement: HTMLElement,
      clientX: number,
      clientY: number,
    ) => {
      if (
        !active ||
        !workspaceId ||
        !folder ||
        activeTool !== "select" ||
        spacePressedRef.current ||
        handToolRef.current
      )
        return;
      const bounds = frameElement.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;
      void selectDesignFrameBodyAtLocation({
        workspaceId,
        folder,
        frame,
        x: ((clientX - bounds.left) * frame.width) / bounds.width,
        y: ((clientY - bounds.top) * frame.height) / bounds.height,
        intent: "descend",
      }).catch((selectionError) => {
        toast.error("Couldn’t inspect that nested element", {
          description: errorMessage(selectionError),
        });
      });
    },
    [active, activeTool, folder, workspaceId],
  );

  const queueCanvasHover = useCallback(
    (next: DesignCanvasHoverSample) => {
      canvasHoverSampleRef.current = next;
      if (
        canvasHoverFrameRef.current !== null ||
        canvasHoverRequestRef.current
      ) {
        return;
      }
      canvasHoverFrameRef.current = window.requestAnimationFrame(() => {
        canvasHoverFrameRef.current = null;
        const initialSample = canvasHoverSampleRef.current;
        canvasHoverSampleRef.current = null;
        if (!initialSample) return;
        const drain = async () => {
          let sample: typeof initialSample | null = initialSample;
          while (sample) {
            canvasHoverOwnerRef.current = {
              workspaceId: sample.workspaceId,
              folder: sample.folder,
              frame: sample.frame,
            };
            await hoverDesignNodeAtLocation(sample);
            sample = canvasHoverSampleRef.current;
            canvasHoverSampleRef.current = null;
          }
        };
        const request = drain().finally(() => {
          if (canvasHoverRequestRef.current === request) {
            canvasHoverRequestRef.current = null;
          }
        });
        canvasHoverRequestRef.current = request;
      });
    },
    [],
  );

  /** Outlines the layer of a frame at a point of the window. */
  const hoverFrameAt = useCallback(
    (frame: DesignCanvasFrameWire, element: HTMLElement, { clientX, clientY }: { clientX: number; clientY: number }, deepest: boolean) => {
      if (!workspaceId || !folder) return;
      const bounds = element.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;
      canvasHoverLastRef.current = { workspaceId, folder, frame, element, clientX, clientY };
      queueCanvasHover({
        workspaceId,
        folder,
        frame,
        x: ((clientX - bounds.left) * frame.width) / bounds.width,
        y: ((clientY - bounds.top) * frame.height) / bounds.height,
        deepest,
      });
    },
    [folder, queueCanvasHover, workspaceId],
  );

  const scheduleCanvasHover = useCallback(
    (event: React.PointerEvent<HTMLElement>, frame: DesignCanvasFrameWire) => {
      if (
        !workspaceId ||
        !folder ||
        !active ||
        gestureCancelRef.current
      ) {
        return;
      }
      // Panning and typing outline nothing; a hover left from before goes.
      if (spacePressedRef.current || handToolRef.current || typing) {
        if (canvasHoverLastRef.current) {
          canvasHoverLastRef.current = null;
          canvasHoverSampleRef.current = null;
          if (canvasHoverFrameRef.current !== null) {
            window.cancelAnimationFrame(canvasHoverFrameRef.current);
            canvasHoverFrameRef.current = null;
          }
          canvasHoverOwnerRef.current = null;
          void hoverDesignNode({ workspaceId, folder, frame: frame.file, sourceVersion: frame.sourceVersion, nodeId: null });
        }
        return;
      }
      hoverFrameAt(frame, event.currentTarget, event, event.metaKey || event.ctrlKey);
    },
    [active, folder, hoverFrameAt, typing, workspaceId],
  );

  const clearCanvasHover = useCallback(
    (frame: DesignCanvasFrameWire) => {
      if (!workspaceId || !folder) return;
      canvasHoverSampleRef.current = null;
      canvasHoverLastRef.current = null;
      if (canvasHoverFrameRef.current !== null) {
        window.cancelAnimationFrame(canvasHoverFrameRef.current);
        canvasHoverFrameRef.current = null;
      }
      canvasHoverOwnerRef.current = null;
      void hoverDesignNode({
        workspaceId,
        folder,
        frame: frame.file,
        sourceVersion: frame.sourceVersion,
        nodeId: null,
      });
    },
    [folder, workspaceId],
  );

  // The hover target depends on the selection, on ⌘/Ctrl and on the camera,
  // so a pointer at rest resolves it again when one of them changes: after a
  // double-click enters a layer, the child under the pointer is outlined at
  // once, and after a scroll the layer that came under it. The point is
  // measured again because the camera may have moved the frame.
  const hoverSelectionKey = `${view.selectedFrame ?? ""}\u0000${view.frameSelected}\u0000${view.selectedNodeIds.join("\u0000")}`;
  const hoverAtRest = useLatestCallback(() => {
    const last = canvasHoverLastRef.current, at = wheelPointerRef.current ?? last;
    wheelPointerRef.current = null;
    if (!at || !active || typing || gestureCancelRef.current || spacePressedRef.current || handToolRef.current) return;
    // The camera may have brought another frame under the pointer. A handle or
    // outline over the frame counts as the frame itself, a card over it doesn't.
    const bounds = last?.element.getBoundingClientRect();
    const top = document.elementFromPoint(at.clientX, at.clientY);
    const element = top?.closest<HTMLElement>("article[data-design-frame]:not([data-design-frame-playing])") ??
      (last && bounds && viewportRef.current?.contains(top) && at.clientX >= bounds.left && at.clientX <= bounds.right && at.clientY >= bounds.top && at.clientY <= bounds.bottom ? last.element : null);
    if (last && element !== last.element) clearCanvasHover(last.frame);
    const frame = element && (element === last?.element ? last.frame : preparedFrames.find((item) => item.file === element.dataset.designFrame));
    if (frame) hoverFrameAt(frame, element, at, structurePressed);
  });
  useEffect(hoverAtRest, [hoverAtRest, hoverSelectionKey, structurePressed, typing, view.panX, view.panY, view.zoom]);
  // The pointer may move on before the scroll has ended, also to a panel,
  // into a frame's own document or out of the window.
  useEffect(() => {
    const follow = (event: PointerEvent) => {
      if (wheelPointerRef.current) wheelPointerRef.current = event.type === "pointerout" && !event.relatedTarget ? null : event;
    };
    window.addEventListener("pointermove", follow, true);
    window.addEventListener("pointerout", follow, true);
    return () => {
      window.removeEventListener("pointermove", follow, true);
      window.removeEventListener("pointerout", follow, true);
    };
  }, []);

  // A card can open under a still pointer. The frame hears no leave when its
  // document is replaced at the same moment, and Chromium may tell nobody that
  // something else is under the pointer. So what covers it ends the hover.
  const hoverCovered = useLatestCallback((event: Event) => {
    const last = canvasHoverLastRef.current;
    const over = last && event.type === DESIGN_CARD_SHOWN ? document.elementFromPoint(last.clientX, last.clientY) : event.target;
    if (last && over instanceof Node && !viewportRef.current?.contains(over)) clearCanvasHover(last.frame);
  });
  useEffect(() => {
    for (const type of ["pointerover", DESIGN_CARD_SHOWN]) window.addEventListener(type, hoverCovered, true);
    return () => { for (const type of ["pointerover", DESIGN_CARD_SHOWN]) window.removeEventListener(type, hoverCovered, true); };
  }, [hoverCovered]);
  // Chromium does not always tell a still pointer either, so a card that
  // comes in has what it covers looked up again.
  useEffect(() => {
    const surface = viewportRef.current?.closest(DESIGN_SURFACE_SELECTOR);
    if (!surface) return;
    const shown = new MutationObserver((changes) => {
      if (changes.some(({ target }) => target instanceof Element && target.matches("[data-design-card]:not([data-aside])"))) hoverAtRest();
    });
    shown.observe(surface, { attributeFilter: ["data-aside"], subtree: true });
    return () => shown.disconnect();
  }, [hoverAtRest]);

  // Hand and typing outline nothing: a hover from before goes at once, with
  // any sample still queued.
  useEffect(() => {
    if (activeTool !== "hand" && !typing) return;
    const last = canvasHoverLastRef.current;
    if (last) clearCanvasHover(last.frame);
  }, [activeTool, clearCanvasHover, typing]);

  const selectMenuLayer = useCallback(async (frame: DesignCanvasFrameWire, nodeId: string | null) => {
    if (!workspaceId || !folder) return;
    try {
      if (nodeId) await selectDesignNode({ workspaceId, folder, frame, nodeId });
      else await selectDesignFrame(workspaceId, frame, { selected: true, reveal: true });
    } catch (selectionError) {
      toast.error("Couldn’t select that design layer", { description: errorMessage(selectionError) });
    }
  }, [folder, workspaceId]);

  const openHitStack = useCallback(
    (event: React.MouseEvent<HTMLElement>, frame: DesignCanvasFrameWire) => {
      if (!workspaceId || !active) return;
      // On a Mac a click with Ctrl is a right-click, and says nothing more.
      const deepest = event.metaKey || (event.ctrlKey && !isMacPlatform());
      event.preventDefault();
      event.stopPropagation();
      const frameBounds = event.currentTarget.getBoundingClientRect();
      const viewportBounds = viewportRef.current?.getBoundingClientRect();
      if (
        !viewportBounds ||
        frameBounds.width <= 0 ||
        frameBounds.height <= 0
      ) {
        return;
      }
      const generation = ++hitStackGenerationRef.current;
      const clientX = event.clientX;
      const clientY = event.clientY;
      const anchor = createMenuAnchor(
        event.currentTarget,
        { x: clientX, y: clientY },
        { scaleWithElement: true },
      );
      const x =
        ((clientX - frameBounds.left) * frame.width) / frameBounds.width;
      const y =
        ((clientY - frameBounds.top) * frame.height) / frameBounds.height;
      void whileDesignFrameOpen(workspaceId, frame.file, () => hitStackGenerationRef.current === generation, () => inspectDesignNodeAtLocation({ workspaceId, frame, x, y })
        .then(async (details) => {
          if (hitStackGenerationRef.current !== generation) return;
          const pointedPart = newDesignTab && details ? await inspectDesignPartAtLocation({ workspaceId, frame, host: details.oid, x, y }).catch(() => null) : null;
          if (hitStackGenerationRef.current !== generation) return;
          const frameState = useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[frame.file];
          const runtimeSnapshot = frameState?.snapshot;
          const rawTree = runtimeSnapshot?.tree ?? EMPTY_DESIGN_TREE;
          const tree =
            frame.kind === "text"
              ? rawTree
              : designSelectableLayerTree(designFrameLayerChildren(rawTree, runtimeSnapshot?.frame.oid), frame);
          const path = details ? designLayerPathIds(tree, details.oid) : [];
          const byId = new Map(
            flattenDesignLayerTree(tree).map((layer) => [
              layer.node.oid,
              layer.node,
            ]),
          );
          const layers = [...path].reverse().flatMap((oid) => {
            const node = byId.get(oid);
            return node ? [{ oid, tag: node.tag, kind: designRuntimeLayerLabel(node), instance: Object.hasOwn(frame.instances?.hosts ?? {}, oid),
              name: newDesignTab ? designLayerDisplayName(frame, node, (file) => frameViews.find((view) => view.file === file)?.title) : node.name }] : [];
          });
          if (newDesignTab) {
            const selection = designWorkspaceView(workspaceId), inFrame = selection.selectedTargets.filter((target) => target.frame === frame.file);
            const selected = inFrame.flatMap(({ nodeId }) => nodeId ? [nodeId] : []);
            // The page's layers end at an instance; what a person selected
            // inside it, and the part pointed at, lie above it here.
            const inside = selected.flatMap((nodeId) => {
              const part = designComponentPartHost(nodeId) !== nodeId ? frameState?.detailsByNode[nodeId] : null;
              return part && x >= part.rect.x && x <= part.rect.x + part.rect.width && y >= part.rect.y && y <= part.rect.y + part.rect.height ? [part] : [];
            });
            for (const part of [...inside, ...(pointedPart && !inside.some(({ oid }) => oid === pointedPart.oid) ? [pointedPart] : [])]) {
              const host = layers.findIndex(({ oid }) => oid === designComponentPartHost(part.oid));
              if (host >= 0) layers.unshift({ oid: part.oid, tag: part.tag, kind: designRuntimeLayerLabel(part), instance: false,
                name: designLayerDisplayName({}, part) });
            }
            const target = designMenuTarget({ layers, deepest, hostOf: designComponentPartHost, selected, frameSelected: inFrame.some(({ nodeId }) => !nodeId) });
            if (!target.keep) void selectMenuLayer(frame, target.layer);
          }
          setHitStackMenu({
            frame,
            workspaceId,
            anchor,
            layers,
          });
        }))
        .catch(() => {
          // A source reload can invalidate a speculative context hit.
        });
    },
    [active, frameViews, newDesignTab, selectMenuLayer, workspaceId],
  );

  const paintCreationDraft = useCallback(
    (
      rect: { x: number; y: number; width: number; height: number },
      kind: "frame" | "text",
      zoom: number,
    ) => {
      const draft = creationDraftRef.current;
      if (!draft) return;
      // A new gesture owns the draft; a previous creation's hand-off ends.
      creationHandoffRef.current += 1;
      draft.dataset.designCreationDraft = kind;
      draft.style.display = "block";
      draft.style.left = `${rect.x}px`;
      draft.style.top = `${rect.y}px`;
      draft.style.width = `${Math.max(1, rect.width)}px`;
      draft.style.height = `${Math.max(1, rect.height)}px`;
      // The draft sits in the world, outside any frame's chrome scale.
      draft.style.setProperty("--design-canvas-inverse-zoom", String(1 / zoom));
      const label = draft.querySelector<HTMLElement>(
        "[data-design-creation-size]",
      );
      if (label) {
        label.textContent = `${Math.round(rect.width)} × ${Math.round(rect.height)}`;
        label.style.transform = `translateY(${-6 / zoom}px) scale(${1 / zoom})`;
      }
    },
    [],
  );

  const creationHandoffRef = useRef(0);
  const hideCreationDraft = useCallback(() => {
    creationHandoffRef.current += 1;
    if (creationDraftRef.current) {
      creationDraftRef.current.style.display = "none";
    }
  }, []);
  /** A created frame paints only once its document or pixels are ready. Keep
   * the drawn rectangle until then so the canvas never blinks empty; a new
   * gesture, retirement or a 2 s bound ends the hand-off. */
  const hideCreationDraftWhenPainted = useCallback((file: string) => {
    const token = ++creationHandoffRef.current;
    const started = performance.now();
    const tick = () => {
      if (creationHandoffRef.current !== token) return;
      const article = frameElementsRef.current.get(file);
      const painted = article?.querySelector(
        'iframe[data-design-document-buffer="displayed"][data-design-document-ready], [data-design-source-ready], [data-design-frame-pixels-ready]',
      );
      if (painted || !article?.isConnected && performance.now() - started > 250 || performance.now() - started > 2_000) {
        hideCreationDraft();
        return;
      }
      window.requestAnimationFrame(tick);
    };
    window.requestAnimationFrame(tick);
  }, [hideCreationDraft]);
  useLayoutEffect(() => {
    if (!active) hideCreationDraft();
  }, [active, hideCreationDraft]);

  /** A frame drawn inside a document belongs to its nearest frame container.
   * A capable runtime paints the child on release and adopts the saved
   * generation in place, so Layers and the inspector show the new layer at
   * once and its document never reloads. */
  const createChildFrame = useCallback(
    async (
      owner: DesignCanvasFrameWire,
      selection: DesignWorkspaceViewState,
      start: { x: number; y: number },
      end?: { x: number; y: number },
      prepared?: {
        runtime: DesignFrameRuntimeConnection;
        parent: DesignRuntimeNodeDetails;
        nodeId: string;
        place?: DesignDrawnPlace | null;
      },
      name?: "Rectangle",
    ) => {
      if (!workspaceId || !folder || creatingFrameRef.current) return;
      creatingFrameRef.current = true;
      setCreatingFrame(true);
      let selectionAtSave = selection;
      let preview: { runtime: DesignFrameRuntimeConnection; nodeId: string } | null = null;
      try {
        const runtime = prepared?.runtime ?? designFrameRuntime(workspaceId, owner.file);
        if (!runtime)
          throw new Error("The frame is still preparing its editable surface.");
        let parent = prepared?.parent ?? null;
        if (!parent) {
          parent = await designDrawParentAt(runtime, start);
          if (!parent) {
            const snapshot = await runtime.getSnapshot();
            parent = snapshot.frame.oid
              ? await runtime.getNodeDetails(snapshot.frame.oid)
              : null;
          }
        }
        if (!parent || !canInsertDesignFrame(parent))
          throw new Error("Select a drawable frame for the new child.");
        const nodeId = prepared?.nodeId ?? `${name ? "rectangle" : "frame"}-${crypto.randomUUID()}`;
        const place = prepared?.place !== undefined ? prepared.place : await designDrawnPlace(runtime, parent, start);
        const { operations: insertion, insert, parentStyles, bounds } = designFrameInsertion(
          parent,
          nodeId,
          start,
          end,
          { place, name },
        );
        // A drawn frame adopts the free layers it fully encloses, as in Figma.
        const runtimeSnapshot = useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[owner.file]?.snapshot;
        const childIds = end && runtimeSnapshot
          ? designTreeChildIds(runtimeSnapshot.tree, parent.oid, runtimeSnapshot.frame.oid)
          : [];
        const wrapped = childIds.length && childIds.length <= 64
          ? designDrawnFrameWrapOperations(parent, nodeId, bounds,
            await Promise.all(childIds.map(id => runtime.getNodeDetails(id).catch(() => null))))
          : [];
        const operations = [...insertion, ...wrapped];
        if (
          !wrapped.length &&
          runtime.supports("previewInsert") &&
          runtime.sourceVersion === owner.sourceVersion &&
          parent.sourceVersion === owner.sourceVersion
        ) {
          try {
            const painted = await runtime.previewInsert({
              inserts: [insert],
              ...(parentStyles ? { updates: [{ nodeId: parent.oid, styles: parentStyles }] } : {}),
            });
            preview = { runtime, nodeId };
            hideCreationDraft();
            const store = useDesignRuntimeStore.getState();
            store.publishSnapshot(workspaceId, folder, owner.file, painted.snapshot, owner.sourceVersion);
            if (designSelectionUnchangedSince(workspaceId, selection)) {
              void selectDesignNode({
                workspaceId,
                folder,
                frame: owner,
                nodeId,
                details: painted.details[0],
                owner: canvasPageOwner,
              }).catch(() => {});
              // Selecting the preview advances the event. A click away can
              // leave the same empty selection we had before drawing.
              selectionAtSave = designWorkspaceView(workspaceId);
            }
          } catch {
            // The saved document still gains the child; it simply reloads.
            preview = null;
          }
        }
        const key = designFoundationKey(
          workspaceId,
          owner.file,
          parent.sourceVersion,
        );
        const foundation = await designFoundationCache.load(
          key,
          () => fetchDesignFoundation(key),
          { maxAgeMs: Number.POSITIVE_INFINITY },
        );
        const result = await applyDesignTransactionCached(
          workspaceId,
          owner.file,
          {
            schemaVersion: 1,
            transactionId: `desktop:${crypto.randomUUID()}`,
            documentId: foundation.summary.documentId,
            baseRevision: foundation.summary.revision,
            actor: { kind: "human", id: "desktop" },
            intent: wrapped.length ? "Frame selection" : "Create child frame",
            createdAt: Date.now(),
            operations,
          },
          { runtimeInserts: [insert] },
        );
        const nextFrame = result.snapshot?.frames.find(
          (frame) => frame.file === owner.file,
        );
        if (
          nextFrame &&
          (!canvasPageOwner || isCurrentDesignPageOwner(canvasPageOwner)) &&
          designSelectionUnchangedSince(workspaceId, selectionAtSave)
        ) {
          // Publish identity immediately; the adopted (or incoming) runtime
          // supplies the new node's exact-generation details.
          void selectDesignNode({
            workspaceId,
            folder,
            frame: nextFrame,
            nodeId,
            owner: canvasPageOwner,
            reveal: !preview,
            ...designSelectsWhatItMade(workspaceId),
          }).catch(() => {});
        }
      } catch (error) {
        if (preview) {
          const { runtime, nodeId } = preview;
          void runtime.clearPreviewInserts([nodeId]).then(({ snapshot }) => {
            useDesignRuntimeStore.getState().publishSnapshot(workspaceId, folder, owner.file, snapshot, owner.sourceVersion);
          }).catch(() => {});
          const current = designWorkspaceView(workspaceId);
          if (current.selectedFrame === owner.file && current.selectedNodeId === nodeId) {
            const store = useDesignWorkspaceUiStore.getState();
            if (selection.selectedFrame === null) store.setSelectedFrame(workspaceId, null, canvasPageOwner);
            else store.setSelection(
              workspaceId,
              selection.selectedFrame,
              selection.selectedNodeId,
              selection.selectedNodeIds,
              { owner: canvasPageOwner, frameSelected: selection.frameSelected },
            );
          }
        }
        toast.error("Couldn’t create the child frame", {
          description: errorMessage(error),
        });
      } finally {
        creatingFrameRef.current = false;
        setCreatingFrame(false);
      }
    },
    [canvasPageOwner, folder, hideCreationDraft, workspaceId],
  );

  /** Pointer-down captures one canvas owner and inverse-zoom drag. */
  const startFrameCreation = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      if (
        !workspaceId ||
        !active ||
        (activeTool !== "frame" && activeTool !== "rectangle") ||
        creatingFrameRef.current ||
        !event.isPrimary ||
        event.button !== 0 ||
        spacePressedRef.current ||
        handToolRef.current
      ) {
        return false;
      }
      const viewport = viewportRef.current;
      if (!viewport) return false;
      const viewportBounds = viewport.getBoundingClientRect();
      const gestureViewport = wheelViewportRef.current ?? view;
      const start = designCanvasPointFromClient(
        { x: event.clientX, y: event.clientY },
        viewportBounds,
        gestureViewport,
      );
      const pointerOwner = event.currentTarget;
      const ownerFile = pointerOwner.closest<HTMLElement>("[data-design-frame]")
        ?.dataset.designFrame;
      const ownerDescription = frameViews.find((frame) => frame.file === ownerFile && frame.kind !== "text");
      // A still-preparing parent must never turn a child creation into a new
      // top-level frame. Selecting it schedules preparation first.
      if (ownerDescription && !isPreparedDesignFrame(ownerDescription)) {
        event.preventDefault(); event.stopPropagation();
        void selectDesignFrame(workspaceId, ownerDescription, { selected: true, owner: canvasPageOwner }).catch(() => {});
        return true;
      }
      const owner = ownerDescription;
      // A top-level frame stops at the storable size; a child frame is a
      // layer and has no such limit.
      const frameSizeLimit = owner ? undefined : DESIGN_FRAME_MAX_SIZE;
      const liveInsert = owner
        ? {
            runtime: designFrameRuntime(workspaceId, owner.file),
            nodeId: `${activeTool}-${crypto.randomUUID()}`,
            connecting: null as Promise<void> | null,
            parent: null as DesignRuntimeNodeDetails | null,
            place: undefined as DesignDrawnPlace | null | undefined,
            pending: null as { x: number; y: number } | null,
            task: null as Promise<void> | null,
            cancelled: false,
            disabled: false,
            painted: false,
          }
        : null;
      const localStart = owner ? { x: start.x - owner.x, y: start.y - owner.y } : start;
      const resolveLiveParent = async () => {
        if (!owner || !liveInsert?.runtime) throw new Error("The frame is still preparing its editable surface.");
        let parent = await designDrawParentAt(liveInsert.runtime, localStart);
        if (!parent) {
          const snapshot = await liveInsert.runtime.getSnapshot();
          parent = snapshot.frame.oid
            ? await liveInsert.runtime.getNodeDetails(snapshot.frame.oid)
            : null;
        }
        if (!parent || !canInsertDesignFrame(parent))
          throw new Error("Select a drawable frame for the new child.");
        return parent;
      };
      const queueLiveInsert = () => {
        if (!owner || !liveInsert || liveInsert.cancelled || liveInsert.disabled || !liveInsert.pending) return;
        if (liveInsert.task || liveInsert.connecting) return;
        const runtime = liveInsert.runtime;
        if (!runtime?.supports("previewInsert") || runtime.sourceVersion !== owner.sourceVersion) {
          liveInsert.disabled = true;
          return;
        }
        liveInsert.task = (async () => {
          while (liveInsert.pending && !liveInsert.cancelled) {
            const end = liveInsert.pending;
            liveInsert.pending = null;
            try {
              liveInsert.parent ??= await resolveLiveParent();
              if (liveInsert.parent.sourceVersion !== owner.sourceVersion) {
                liveInsert.disabled = true;
                return;
              }
              // Read once, before the new layer moves its neighbors.
              if (liveInsert.place === undefined) liveInsert.place = await designDrawnPlace(runtime, liveInsert.parent, localStart);
              const { insert, parentStyles } = designFrameInsertion(
                liveInsert.parent,
                liveInsert.nodeId,
                localStart,
                end,
                { place: liveInsert.place },
              );
              await runtime.previewInsert({
                inserts: [insert],
                ...(parentStyles ? { updates: [{ nodeId: liveInsert.parent.oid, styles: parentStyles }] } : {}),
              });
              if (liveInsert.cancelled) {
                void runtime.clearPreviewInserts([liveInsert.nodeId]).catch(() => {});
                return;
              }
              liveInsert.painted = true;
              hideCreationDraft();
            } catch {
              liveInsert.disabled = true;
              return;
            }
          }
        })().finally(() => {
          liveInsert.task = null;
          if (liveInsert.pending && !liveInsert.cancelled) queueLiveInsert();
        });
      };
      // A frame nobody selected shows its picture. Its page starts now, and
      // the layer drawn meanwhile waits for it.
      if (owner && liveInsert && !liveInsert.runtime) {
        setNestLiveFile(owner.file);
        liveInsert.connecting = waitForDesignFrameRuntime(workspaceId, owner.file, DRAWN_IN_FRAME_READY_MS).then((runtime) => {
          liveInsert.runtime = runtime;
          liveInsert.connecting = null;
          queueLiveInsert();
        });
      }
      const releaseLiveFrame = () => setNestLiveFile((file) => file === owner?.file ? null : file);
      const settleLiveInsert = async () => {
        await liveInsert?.connecting;
        while (liveInsert?.task) {
          await liveInsert.task.catch(() => {});
        }
      };
      const pointerId = event.pointerId;
      let latest = start;
      let moved = false;
      event.preventDefault();
      event.stopPropagation();
      pointerOwner.setPointerCapture?.(pointerId);

      const move = (pointerEvent: PointerEvent) => {
        latest = designCanvasPointFromClient(
          { x: pointerEvent.clientX, y: pointerEvent.clientY },
          viewportBounds,
          gestureViewport,
        );
        if (
          !moved &&
          Math.hypot(
            pointerEvent.clientX - event.clientX,
            pointerEvent.clientY - event.clientY,
          ) < 3
        ) {
          return;
        }
        moved = true;
        if (!liveInsert?.painted) {
          paintCreationDraft(
            designCanvasRectFromPoints(start, latest, frameSizeLimit),
            "frame",
            gestureViewport.zoom,
          );
        }
        if (owner && liveInsert) {
          liveInsert.pending = { x: latest.x - owner.x, y: latest.y - owner.y };
          queueLiveInsert();
        }
      };
      const cleanup = (hide = true) => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", cancel);
        window.removeEventListener("blur", cancel);
        if (pointerOwner.hasPointerCapture?.(pointerId)) {
          pointerOwner.releasePointerCapture(pointerId);
        }
        if (hide) hideCreationDraft();
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        gestureCancelRef.current = null;
      };
      const finish = () => {
        const rect = moved
          ? designWholeCanvasRect(designCanvasRectFromPoints(start, latest, frameSizeLimit))
          : { x: Math.round(start.x), y: Math.round(start.y), width: 100, height: 100 };
        const geometry = {
          x: rect.x,
          y: rect.y,
          w: Math.max(1, rect.width),
          h: Math.max(1, rect.height),
          z: Math.min(
            DESIGN_MAX_FRAMES_PER_PAGE,
            Math.max(
              0,
              ...frameViews.map((frame) => frame.z + 1),
            ),
          ),
        };
        if (!liveInsert?.painted) {
          paintCreationDraft(
            {
              x: geometry.x,
              y: geometry.y,
              width: geometry.w,
              height: geometry.h,
            },
            "frame",
            gestureViewport.zoom,
          );
        }
        cleanup(false);
        activateTool("select");
        if (owner) {
          const selection = designWorkspaceView(workspaceId);
          creatingFrameRef.current = true;
          void (async () => {
            await settleLiveInsert().finally(() => { creatingFrameRef.current = false; });
            const prepared = liveInsert?.parent && liveInsert.runtime
              ? { runtime: liveInsert.runtime, parent: liveInsert.parent, nodeId: liveInsert.nodeId, place: liveInsert.place }
              : undefined;
            await createChildFrame(
              owner,
              selection,
              localStart,
              moved
                ? { x: latest.x - owner.x, y: latest.y - owner.y }
                : undefined,
              prepared,
              activeTool === "rectangle" ? "Rectangle" : undefined,
            );
          })().finally(() => {
            hideCreationDraft();
            releaseLiveFrame();
          });
        } else {
          // The hand-off belongs to this canvas lifetime: a reply that lands
          // after the surface hid or changed owner only clears the draft.
          const canvasLifetime = canvasLifetimeRef.current;
          void createFrame(geometry, activeTool === "rectangle" ? "Rectangle" : undefined).then(
            (created) => created && canvasLifetimeRef.current === canvasLifetime
              ? hideCreationDraftWhenPainted(created.file) : hideCreationDraft(),
            hideCreationDraft,
          );
        }
      };
      const cancel = () => {
        if (liveInsert) {
          liveInsert.cancelled = true;
          if (liveInsert.painted) {
            void liveInsert.runtime?.clearPreviewInserts([liveInsert.nodeId]).catch(() => {});
          }
        }
        cleanup();
        releaseLiveFrame();
      };

      gestureCancelRef.current?.();
      gestureCancelRef.current = cancel;
      document.body.style.cursor = DESIGN_CROSSHAIR_CURSOR;
      document.body.style.userSelect = "none";
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", cancel);
      window.addEventListener("blur", cancel);
      return true;
    },
    [
      active,
      activeTool,
      activateTool,
      createFrame,
      createChildFrame,
      hideCreationDraft,
      hideCreationDraftWhenPainted,
      paintCreationDraft,
      frameViews,
      canvasPageOwner,
      view,
      workspaceId,
    ],
  );

  /** Loose text still needs durable source ownership. The host editor begins
   * immediately at the world point; on commit the engine atomically creates a
   * transparent text-backed frame, so no orphan overlay or placeholder frame
   * can flash between typing and persistence. */
  const startCanvasTextInsertion = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      if (
        !workspaceId ||
        !active ||
        activeTool !== "text" ||
        !event.isPrimary ||
        event.button !== 0 ||
        spacePressedRef.current ||
        handToolRef.current
      ) {
        return false;
      }
      const viewport = viewportRef.current;
      if (!viewport) return false;
      const viewportBounds = viewport.getBoundingClientRect();
      const gestureViewport = wheelViewportRef.current ?? view;
      const point = (clientX: number, clientY: number) =>
        designCanvasPointFromClient(
          { x: clientX, y: clientY },
          viewportBounds,
          gestureViewport,
        );
      const start = point(event.clientX, event.clientY);
      const pointerOwner = event.currentTarget;
      const pointerId = event.pointerId;
      let latest = start;
      let moved = false;
      event.preventDefault();
      event.stopPropagation();
      pointerOwner.setPointerCapture?.(pointerId);

      const move = (pointerEvent: PointerEvent) => {
        latest = point(pointerEvent.clientX, pointerEvent.clientY);
        if (
          !moved &&
          Math.hypot(
            pointerEvent.clientX - event.clientX,
            pointerEvent.clientY - event.clientY,
          ) < 3
        ) {
          return;
        }
        moved = true;
        paintCreationDraft(
          designCanvasRectFromPoints(start, latest),
          "text",
          gestureViewport.zoom,
        );
      };
      const cleanup = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", cancel);
        window.removeEventListener("blur", cancel);
        if (pointerOwner.hasPointerCapture?.(pointerId)) {
          pointerOwner.releasePointerCapture(pointerId);
        }
        hideCreationDraft();
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        gestureCancelRef.current = null;
      };
      const finish = () => {
        cleanup();
        const rect = moved
          ? designWholeCanvasRect(designCanvasRectFromPoints(start, latest))
          : { x: Math.round(start.x), y: Math.round(start.y), width: undefined, height: undefined };
        const previousSelection = designWorkspaceView(workspaceId);
        const nodeId = createDesignTextNodeId();
        // Loose text starts in the last typography styled here, as in a frame.
        const recent = recentType.current?.owner === canvasDocumentOwnerRef.current ? recentType.current.styles : undefined;
        const typography = recent && Object.keys(recent).length ? recent : undefined;
        startNewText({
          id: crypto.randomUUID(),
          kind: "new",
          owner: "canvas",
          frame: null,
          sourceVersion: null,
          parentNodeId: null,
          previousFrame: previousSelection.selectedFrame,
          previousNodeId: previousSelection.selectedNodeId,
          previousNodeIds: previousSelection.selectedNodeIds,
          nodeId,
          initialText: "",
          status: "editing",
          canvasX: rect.x,
          canvasY: rect.y,
          x: 0,
          y: 0,
          placement: "absolute",
          parentNeedsPosition: false,
          typography,
          inheritedStyles: {
            color: DESIGN_CANVAS_DEFAULT_TEXT_COLOR,
            fontFamily: "ui-sans-serif, system-ui, sans-serif",
            fontSize: "16px",
            fontWeight: "400",
            lineHeight: "24px",
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
            ...typography,
          },
          ...(rect.width === undefined
            ? {}
            : {
                width: Math.max(1, rect.width),
                height: Math.max(1, rect.height ?? 1),
              }),
        });
        activateTool("select");
      };
      const cancel = () => cleanup();

      gestureCancelRef.current?.();
      gestureCancelRef.current = cancel;
      document.body.style.cursor = DESIGN_TEXT_CURSOR;
      document.body.style.userSelect = "none";
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", cancel);
      window.addEventListener("blur", cancel);
      return true;
    },
    [
      active,
      activeTool,
      activateTool,
      hideCreationDraft,
      paintCreationDraft,
      view,
      workspaceId,
      startNewText,
    ],
  );

  /** Text click targets existing text; an empty hit creates auto-width text.
   * A drag always creates a fixed text box at the exact frame-local rect. */
  const startTextInsertion = useCallback(
    (event: React.PointerEvent<HTMLElement>, frame: DesignCanvasFrameWire) => {
      if (
        !workspaceId ||
        !folder ||
        !active ||
        activeTool !== "text" ||
        !event.isPrimary ||
        event.button !== 0 ||
        spacePressedRef.current ||
        handToolRef.current
      ) {
        return false;
      }
      const article = event.currentTarget;
      const bounds = article.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return false;
      const localPoint = (clientX: number, clientY: number) => ({
        x: Math.min(
          frame.width,
          Math.max(0, ((clientX - bounds.left) * frame.width) / bounds.width),
        ),
        y: Math.min(
          frame.height,
          Math.max(0, ((clientY - bounds.top) * frame.height) / bounds.height),
        ),
      });
      const start = localPoint(event.clientX, event.clientY);
      const pointerId = event.pointerId;
      let latest = start;
      let moved = false;
      event.preventDefault();
      event.stopPropagation();
      article.setPointerCapture?.(pointerId);

      const move = (pointerEvent: PointerEvent) => {
        latest = localPoint(pointerEvent.clientX, pointerEvent.clientY);
        if (
          !moved &&
          Math.hypot(
            pointerEvent.clientX - event.clientX,
            pointerEvent.clientY - event.clientY,
          ) < 3
        ) {
          return;
        }
        moved = true;
        const rect = designCanvasRectFromPoints(start, latest);
        paintCreationDraft(
          { ...rect, x: frame.x + rect.x, y: frame.y + rect.y },
          "text",
          view.zoom,
        );
      };
      const cleanup = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", cancel);
        window.removeEventListener("blur", cancel);
        if (article.hasPointerCapture?.(pointerId)) {
          article.releasePointerCapture(pointerId);
        }
        hideCreationDraft();
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        gestureCancelRef.current = null;
      };
      const openNewText = async (
        point: { x: number; y: number },
        size?: { width: number; height: number },
        hitDetails?: DesignRuntimeNodeDetails | null,
      ) => {
        const runtimeFrame =
          useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[
            frame.file
          ];
        const tree = runtimeFrame?.snapshot?.tree ?? EMPTY_DESIGN_TREE;
        const rootNodeId = runtimeFrame?.snapshot?.frame.oid || tree[0]?.oid;
        const containsPoint = (details: DesignRuntimeNodeDetails | null) =>
          Boolean(
            details &&
            point.x >= details.rect.x &&
            point.x <= details.rect.x + details.rect.width &&
            point.y >= details.rect.y &&
            point.y <= details.rect.y + details.rect.height,
          );
        const rootDetails = rootNodeId
          ? (runtimeFrame?.detailsByNode[rootNodeId] ??
            (runtimeFrame?.snapshot?.frame.oid === rootNodeId
              ? runtimeFrame.snapshot.frame
              : null))
          : null;
        // New text joins the nearest light drawable frame: a shadow root is
        // restyled and retexted, never rebuilt.
        const lightContainer = (details: DesignRuntimeNodeDetails | null) =>
          !!details && canInsertDesignFrame(details) && !details.shadow;
        const selectedContainer =
          selectedFrame?.file === frame.file &&
          lightContainer(selectedNodeDetails) &&
          containsPoint(selectedNodeDetails)
            ? selectedNodeDetails
            : null;
        const parentDetails =
          (lightContainer(hitDetails ?? null) ? hitDetails : null) ??
          selectedContainer ??
          rootDetails;
        const parentNodeId = parentDetails?.oid ?? rootNodeId;
        if (!parentNodeId) {
          toast.error("The frame is still preparing its editable root");
          return;
        }
        const nodeId = createDesignTextNodeId();
        const placement = designTextInsertionPlacement(parentDetails);
        const parentNeedsPosition = designTextParentNeedsPosition(parentDetails, placement);
        const previousSelection = designWorkspaceView(workspaceId);
        const newTypography = designNewTextTypography(
          parentDetails?.styles,
          recentType.current?.owner === canvasDocumentOwnerRef.current ? recentType.current.styles : undefined,
        );
        const insertionSize =
          size && parentDetails
            ? (() => {
                try {
                  const vector = designSizeInChildCoordinateSpace(parentDetails, {
                    x: size.width,
                    y: size.height,
                  });
                  return {
                    width: Math.max(1, Math.abs(vector.x)),
                    height: Math.max(1, Math.abs(vector.y)),
                  };
                } catch {
                  return null;
                }
              })()
            : null;
        if (size && parentDetails && !insertionSize && placement === "absolute") {
          toast.error("The frame's editable coordinates are unavailable");
          return;
        }
        const committedSize = insertionSize ?? (placement === "flow" ? size : null);
        let editorPoint = point;
        if (placement === "flow") {
          const runtime = designFrameRuntime(workspaceId, frame.file);
          if (
            runtime?.supports("previewInsert") &&
            runtime.sourceVersion === frame.sourceVersion
          ) {
            try {
              const style = createDesignTextStyle({
                nodeId,
                text: "",
                x: 0,
                y: 0,
                placement,
                typography: newTypography,
                ...(committedSize ? committedSize : {}),
              });
              const measured = await runtime.previewInsert({
                inserts: [{ nodeId, parentId: parentNodeId, beforeId: null, tag: "div", style }],
              });
              void runtime.clearPreviewInserts([nodeId]).catch(() => {});
              const measuredRect = measured.details[0]?.rect;
              if (measuredRect) editorPoint = { x: measuredRect.x, y: measuredRect.y };
            } catch {
              // The editor still opens at the pointer when speculative layout is unavailable.
            }
          }
        }
        // Authored data-oid roots are positioned containers. Store absolute
        // coordinates in the parent's border/scroll/transform child space.
        let parentPoint = {
          x: point.x - (parentDetails?.rect.x ?? 0),
          y: point.y - (parentDetails?.rect.y ?? 0),
        };
        if (placement === "absolute" && parentDetails) {
          try {
            parentPoint = designPointInChildCoordinateSpace(parentDetails, point);
          } catch {
            toast.error("The frame's editable coordinates are unavailable");
            return;
          }
        }
        useDesignWorkspaceUiStore
          .getState()
          .setSelection(workspaceId, frame.file, null, undefined, { owner: canvasPageOwner });
        startNewText({
          id: crypto.randomUUID(),
          kind: "new",
          owner: "frame",
          frame: frame.file,
          parentNodeId,
          previousFrame: previousSelection.selectedFrame ?? frame.file,
          previousNodeId: previousSelection.selectedNodeId,
          previousNodeIds: previousSelection.selectedNodeIds,
          nodeId,
          sourceVersion: frame.sourceVersion,
          initialText: "",
          status: "editing",
          canvasX: editorPoint.x,
          canvasY: editorPoint.y,
          x: parentPoint.x,
          y: parentPoint.y,
          ...(size ? size : {}),
          ...(committedSize
            ? {
                insertionWidth: committedSize.width,
                insertionHeight: committedSize.height,
              }
            : {}),
          placement,
          parentNeedsPosition,
          typography: newTypography,
          inheritedStyles: { ...(parentDetails?.styles ?? {
            color: DESIGN_CANVAS_DEFAULT_TEXT_COLOR,
            fontFamily: "ui-sans-serif, system-ui, sans-serif",
            fontSize: "16px",
            fontWeight: "400",
            lineHeight: "24px",
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }), ...newTypography },
        });
        activateTool("select");
      };
      const finish = () => {
        cleanup();
        if (moved) {
          const rect = designCanvasRectFromPoints(start, latest);
          void inspectDesignNodeAtLocation({
            workspaceId,
            frame,
            x: start.x,
            y: start.y,
            mode: "deepest",
          })
            .then((details) => {
              if (activeToolRef.current !== "text") return;
              return openNewText(
                { x: rect.x, y: rect.y },
                {
                  width: Math.max(1, rect.width),
                  height: Math.max(1, rect.height),
                },
                details,
              );
            })
            .catch((insertError) => {
              toast.error("Couldn’t start text editing", { description: errorMessage(insertError) });
            });
          return;
        }
        void inspectDesignNodeAtLocation({
          workspaceId,
          frame,
          x: start.x,
          y: start.y,
          mode: "deepest",
        })
          .then((details) => {
            if (activeToolRef.current !== "text") return;
            const newText = () => void openNewText(start, undefined, details).catch((insertError) => {
              toast.error("Couldn’t start text editing", { description: errorMessage(insertError) });
            });
            if (details && editMarkedText(frame, details.oid, newText, true)) return;
            if (canEditDesignNodeText(details) && details.text !== null) {
              void selectDesignNode({
                workspaceId,
                folder,
                frame,
                nodeId: details.oid,
                details,
              }).catch(() => {});
              finishInlineTextTool(frame, details);
              return;
            }
            newText();
          })
          .catch((selectionError) => {
            toast.error("Couldn’t start text editing", {
              description: errorMessage(selectionError),
            });
          });
      };
      const cancel = () => cleanup();

      gestureCancelRef.current?.();
      gestureCancelRef.current = cancel;
      document.body.style.cursor = DESIGN_TEXT_CURSOR;
      document.body.style.userSelect = "none";
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", cancel);
      window.addEventListener("blur", cancel);
      return true;
    },
    [
      active,
      activeTool,
      activateTool,
      editMarkedText,
      finishInlineTextTool,
      folder,
      hideCreationDraft,
      paintCreationDraft,
      selectedNodeDetails,
      selectedFrame?.file,
      canvasPageOwner,
      view.zoom,
      workspaceId,
      startNewText,
    ],
  );

  /** Empty-canvas drag selects rendered direct children in the current
   * nesting context. Geometry stays in a direct DOM overlay during movement;
   * the sandbox performs one authoritative bounded hit query on release. */
  const startMarquee = useCallback(
    (
      event: React.PointerEvent<HTMLElement>,
      options?: {
        frame?: DesignCanvasFrameWire;
        onClick?: () => void;
      },
    ) => {
      if (
        !workspaceId ||
        !folder ||
        !active ||
        activeTool !== "select" ||
        !event.isPrimary ||
        event.button !== 0
      ) {
        return false;
      }
      const viewport = viewportRef.current;
      if (!viewport) return false;
      const viewportBounds = viewport.getBoundingClientRect();
      const pointerOwner = event.currentTarget;
      const pointerId = event.pointerId;
      const start = {
        x: event.clientX - viewportBounds.left,
        y: event.clientY - viewportBounds.top,
      };
      const additive = event.shiftKey;
      const owner = captureDesignPageOwner(workspaceId);
      let latest = start;
      let moved = false;
      event.preventDefault();
      event.stopPropagation();
      pointerOwner.setPointerCapture?.(pointerId);

      const paint = () => {
        const marquee = marqueeRef.current;
        if (!marquee) return;
        const left = Math.min(start.x, latest.x);
        const top = Math.min(start.y, latest.y);
        marquee.style.display = moved ? "block" : "none";
        marquee.style.left = `${left}px`;
        marquee.style.top = `${top}px`;
        marquee.style.width = `${Math.abs(latest.x - start.x)}px`;
        marquee.style.height = `${Math.abs(latest.y - start.y)}px`;
      };
      const move = (pointerEvent: PointerEvent) => {
        latest = {
          x: pointerEvent.clientX - viewportBounds.left,
          y: pointerEvent.clientY - viewportBounds.top,
        };
        if (!moved && Math.hypot(latest.x - start.x, latest.y - start.y) < 3) {
          return;
        }
        moved = true;
        paint();
      };
      const cleanup = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", cancel);
        window.removeEventListener("blur", cancel);
        if (pointerOwner.hasPointerCapture?.(pointerId)) {
          pointerOwner.releasePointerCapture(pointerId);
        }
        if (marqueeRef.current) marqueeRef.current.style.display = "none";
        document.body.style.userSelect = "";
        gestureCancelRef.current = null;
      };
      const finish = () => {
        cleanup();
        if (!isCurrentDesignPageOwner(owner)) return;
        if (!moved) {
          if (options?.onClick) options.onClick();
          else if (!additive) publishSelection(selectedDescription ?? null);
          return;
        }
        const screenRect = {
          x: Math.min(start.x, latest.x),
          y: Math.min(start.y, latest.y),
          width: Math.abs(latest.x - start.x),
          height: Math.abs(latest.y - start.y),
        };
        const camera = wheelViewportRef.current ?? designWorkspaceView(workspaceId);
        const worldRect = {
          x: (screenRect.x - camera.panX) / camera.zoom,
          y: (screenRect.y - camera.panY) / camera.zoom,
          width: screenRect.width / camera.zoom,
          height: screenRect.height / camera.zoom,
        };
        const frameRootId = options?.frame
          ? useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[options.frame.file]?.snapshot?.frame.oid
          : undefined;
        const scopeNodeId = designMarqueeScope({
          selectedParentId:
            options?.frame?.file === selectedFrame?.file && view.selectedNodeId
              ? designLayerParentId(selectedRuntimeTree, view.selectedNodeId)
              : null,
          frameRootId: frameRootId === DESIGN_RUNTIME_DOCUMENT_BODY_ID ? undefined : frameRootId,
        });
        void selectDesignTargetsInRect({
          workspaceId,
          folder,
          frames: frameViews,
          startFrame: options?.frame,
          additive,
          owner,
          rect: worldRect,
          scopeNodeId,
        })
          .catch((selectionError) => {
            toast.error("Couldn’t select layers in that area", {
              description: errorMessage(selectionError),
            });
          });
      };
      const cancel = () => cleanup();

      gestureCancelRef.current?.();
      gestureCancelRef.current = cancel;
      document.body.style.userSelect = "none";
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", cancel);
      window.addEventListener("blur", cancel);
      return true;
    },
    [
      active,
      activeTool,
      folder,
      publishSelection,
      selectedDescription,
      selectedFrame,
      selectedRuntimeTree,
      frameViews,
      view.selectedNodeId,
      workspaceId,
    ],
  );

  /** Run `click` when this press is released where it started. */
  const onDesignPressClick = useCallback((event: React.PointerEvent<HTMLElement>, click: () => void) => {
    const { pointerId, clientX, clientY } = event;
    const stop = () => {
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
    };
    const up = (released: PointerEvent) => {
      if (released.pointerId !== pointerId) return;
      stop();
      if (Math.hypot(released.clientX - clientX, released.clientY - clientY) < 3) click();
    };
    const cancel = (cancelled: PointerEvent) => {
      if (cancelled.pointerId === pointerId) stop();
    };
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
  }, []);

  // A deferred press selects a layer before it hands off, so it reads the
  // gestures of the render that followed that selection.
  const pressGesturesRef = useRef({ startNodeGesture, startMarquee });
  useLayoutEffect(() => {
    pressGesturesRef.current = { startNodeGesture, startMarquee };
  });

  /** A plain press on a frame's body while one of its layers is selected. The
   * layer under it is selected at once and, when the press drags, moves in
   * that same gesture. Over empty frame it is the marquee it always was. */
  const startLayerPress = useCallback(
    (
      event: React.PointerEvent<HTMLElement>,
      frame: DesignCanvasFrameWire,
      onClick: () => void,
    ) => {
      if (!workspaceId || !folder || !active || !event.isPrimary || event.button !== 0) return false;
      const article = event.currentTarget;
      const bounds = article.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return false;
      const pointerId = event.pointerId;
      const start = { clientX: event.clientX, clientY: event.clientY, altKey: event.altKey };
      event.preventDefault();
      event.stopPropagation();
      article.setPointerCapture?.(pointerId);
      // The gestures read only these fields of the press that starts them.
      const press = (currentTarget: HTMLElement) =>
        ({
          ...start,
          currentTarget,
          target: currentTarget,
          pointerId,
          isPrimary: true,
          button: 0,
          detail: 1,
          shiftKey: false,
          metaKey: false,
          ctrlKey: false,
          preventDefault() {},
          stopPropagation() {},
        }) as unknown as React.PointerEvent<HTMLElement>;
      /** The layer under the press. Null over empty frame. */
      let hit: string | null | undefined;
      const selectedBefore = designWorkspaceView(workspaceId).selectionEvent;
      let latest = { clientX: start.clientX, clientY: start.clientY };
      let moved = false;
      let released = false;
      let ended = false;
      let waiting: number | null = null;
      // The gesture that takes over starts at the press; it hears where the
      // pointer has reached since without waiting for it to move again.
      const handOff = (begin: () => void) => {
        end();
        begin();
        window.dispatchEvent(new PointerEvent("pointermove", { ...latest, pointerId, isPrimary: true, buttons: 1 }));
        if (released) window.dispatchEvent(new PointerEvent("pointerup", { ...latest, pointerId, isPrimary: true }));
      };
      const end = () => {
        ended = true;
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", end);
        window.removeEventListener("blur", end);
        if (waiting !== null) window.cancelAnimationFrame(waiting);
        waiting = null;
        if (article.hasPointerCapture?.(pointerId)) article.releasePointerCapture(pointerId);
        if (gestureCancelRef.current === end) gestureCancelRef.current = null;
      };
      const settle = () => {
        if (ended || hit === undefined) return;
        // A layer let go of before the frame answered still goes where it was put.
        if (released && !(moved && hit)) {
          end();
          // A click on empty frame selects the frame, as it did.
          if (!moved && hit === null) onClick();
          return;
        }
        if (!moved || waiting !== null) return;
        if (hit === null) {
          handOff(() => pressGesturesRef.current.startMarquee(press(article), { frame, onClick }));
          return;
        }
        const nodeId = hit;
        let frames = 0;
        // The move starts from the selection's own overlay, once it is drawn.
        const begin = () => {
          waiting = null;
          const overlay = article.querySelector<HTMLElement>(`[data-design-element-overlay="${CSS.escape(nodeId)}"]`);
          const details = useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[frame.file]?.detailsByNode[nodeId];
          const selection = designWorkspaceView(workspaceId);
          if (overlay && details && selection.selectedFrame === frame.file && selection.selectedNodeId === nodeId) {
            handOff(() => pressGesturesRef.current.startNodeGesture(press(overlay), frame, details, "move"));
          } else if (++frames > 30) end();
          else waiting = window.requestAnimationFrame(begin);
        };
        begin();
      };
      const move = (pointerEvent: PointerEvent) => {
        if (pointerEvent.pointerId !== pointerId) return;
        latest = { clientX: pointerEvent.clientX, clientY: pointerEvent.clientY };
        if (moved || Math.hypot(latest.clientX - start.clientX, latest.clientY - start.clientY) < 3) return;
        moved = true;
        settle();
      };
      const up = (pointerEvent: PointerEvent) => {
        if (pointerEvent.pointerId !== pointerId) return;
        move(pointerEvent);
        released = true;
        settle();
      };
      gestureCancelRef.current?.();
      gestureCancelRef.current = end;
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", end);
      window.addEventListener("blur", end);
      void selectDesignFrameBodyAtLocation({
        workspaceId,
        folder,
        frame,
        x: ((start.clientX - bounds.left) * frame.width) / bounds.width,
        y: ((start.clientY - bounds.top) * frame.height) / bounds.height,
        intent: "plain",
        layersOnly: true,
        owner: captureDesignPageOwner(workspaceId),
        // Selected at once, stored later.
        onLocalSelection: (details) => {
          hit = details.oid;
          settle();
        },
      }).then(
        (details) => {
          if (hit) return;
          // A save or an undo that landed meanwhile only made the measures old.
          const selection = designWorkspaceView(workspaceId);
          hit = details?.oid ?? (selection.selectionEvent !== selectedBefore && selection.selectedFrame === frame.file ? selection.selectedNodeId : null);
          settle();
        },
        (selectionError) => {
          if (ended) return;
          end();
          toast.error("Couldn’t inspect that design element", { description: errorMessage(selectionError) });
        },
      );
      return true;
    },
    [active, folder, workspaceId],
  );

  const handleViewportPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      hitStackGenerationRef.current += 1;
      setHitStackMenu(null);
      viewportRef.current?.focus({ preventScroll: true });
      // Space or middle-button drag is the hand tool everywhere on the canvas,
      // including over selection chrome that would otherwise take the press.
      // A Hand tool press already panned in the capture phase, or belongs to
      // a control that keeps its click.
      const handPress = event.button === 0 && handToolRef.current && !spacePressedRef.current;
      if (!handPress && startPan(event)) return;
      if (
        event.target instanceof Element &&
        event.target.closest("[data-design-controls]")
      ) {
        return;
      }
      if (startFrameCreation(event)) return;
      if (startCanvasItemPlacement(event)) return;
      if (
        event.target === event.currentTarget &&
        startCanvasTextInsertion(event)
      ) {
        return;
      }
      if (event.target === event.currentTarget) setDesignCanvasItemSelection(canvasDocumentOwnerRef.current, null);
      if (event.target === event.currentTarget && startMarquee(event)) return;
      if (event.target === event.currentTarget) publishSelection(selectedDescription ?? null);
    },
    [
      publishSelection,
      selectedDescription,
      startCanvasItemPlacement,
      startFrameCreation,
      startCanvasTextInsertion,
      startMarquee,
      startPan,
    ],
  );

  /** The Hand tool pans from a press anywhere on the canvas, items and
   * handles included, before they take it. The toolbar, Ask agent, menus and
   * a live page's own buttons keep their clicks, so Hand can be left. */
  const handleViewportHandPress = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || !handToolRef.current || spacePressedRef.current) return;
      const target = event.target;
      if (!(target instanceof Element) || !event.currentTarget.contains(target)) return;
      if (target.closest(DESIGN_HAND_KEEPS_CLICK)) return;
      if (startPan(event)) event.stopPropagation();
    },
    [startPan],
  );

  const handleWheel = useCallback(
    (event: WheelEvent, passive: boolean) => {
      const viewport = viewportRef.current;
      if (!active || !workspaceId || !viewport) return;
      const bounds = wheelBoundsRef.current ??= viewport.getBoundingClientRect();
      const firstWheel = wheelViewportRef.current === null;
      wheelViewportRef.current = wheelDesignViewport(wheelViewportRef.current ?? view, event, bounds, bounds);
      wheelPointerRef.current = event;
      gestureFrameClock.start();
      // Paint the first native response immediately. Deferring its commit can
      // keep the main frame one refresh behind the compositor for the gesture.
      // Continued input shares a display paint. Zoom can arrive before the
      // browser's post-input hit testing and text selection update; publishing
      // its geometry there forces layout before the ordinary frame lifecycle.
      // The display callback commits density, camera and chrome together.
      // Integrate every delta before batching so clamps and anchors stay ordered.
      if (!passive || firstWheel) paintPendingWheelGesture();
      else wheelPaintFrameRef.current ??= window.requestAnimationFrame(paintPendingWheelGesture);
      // Optional captures and pictures wait until the camera rests.
      designBackgroundWork.touch();
      settleWheelSoon();
    },
    [active, view, workspaceId, paintPendingWheelGesture, settleWheelSoon, gestureFrameClock],
  );
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!active || !viewport) return;
    const wheel = bindDesignCanvasWheel(viewport,
      () => spacingGestureRef.current || panGestureRef.current, handleWheel);
    armWheelStartRef.current = wheel.arm;
    // A render during a gesture must not claim another first wheel.
    if (wheelViewportRef.current === null) wheel.arm();
    // Hit-test direct actions against the camera implied by preceding input,
    // including pan that has not reached its shared display callback yet.
    const flush = () => { if (wheelPaintFrameRef.current !== null) paintPendingWheelGesture(); };
    const directEvents = ["pointerdown", "keydown", "contextmenu", "dragover", "drop"] as const;
    for (const name of directEvents) viewport.addEventListener(name, flush, true);
    return () => {
      wheel.dispose();
      if (armWheelStartRef.current === wheel.arm) armWheelStartRef.current = null;
      for (const name of directEvents) viewport.removeEventListener(name, flush, true);
    };
  }, [active, handleWheel, paintPendingWheelGesture]);

  // Play reads this render's frames and playback when pressed, so every frame
  // shares one stable toggle and an unchanged frame's control never re-renders.
  framePlaybackToggleRef.current = (file: string) => {
    const description = mountedFrames.find((candidate) => candidate.file === file);
    const frame = description && (isPreparedDesignFrame(description) ? description : description.previous);
    if (!frame) return;
    if (currentPlayback?.file === frame.file) {
      stopFramePlayback(currentPlayback.id);
      // Stop in the panel header returns to the frame it played, so its
      // header, and Play, come back where the person pressed Stop.
      if (workspaceId && canvasPageOwner) {
        void selectDesignFrame(workspaceId, frame, { selected: true, owner: canvasPageOwner }).catch(() => {});
      }
      return;
    }
    if (!workspaceId || !canvasPageOwner) return;
    // Playback runs only while its frame is in view. The header's Play can be
    // pressed for a frame panned away; keep its selection and say why.
    if (!designViewportShowsAnyRect(view, viewportSize, [frame])) {
      toast.info(`Bring ${frame.title} into view to play it.`);
      return;
    }
    gestureCancelRef.current?.();
    activateTool("select");
    setHitStackMenu(null);
    clearCanvasHover(frame);
    // Selection is published synchronously before its
    // durable bridge write; Play never waits on that I/O.
    void selectDesignFrame(workspaceId, frame, { selected: false, owner: canvasPageOwner }).catch(() => {});
    const session = { id: crypto.randomUUID(), owner: playbackOwner,
      file: frame.file, sourceVersion: frame.sourceVersion,
      selectionEvent: designWorkspaceView(workspaceId).selectionEvent };
    currentPlaybackRef.current = session;
    setPlaybackSession(session);
  };

  const pressFrame = useLatestCallback((event: React.PointerEvent<HTMLElement>, frame: DesignCanvasFrameWire) => {
    if (
      !active ||
      !event.isPrimary ||
      event.button !== 0 ||
      spacePressedRef.current ||
      handToolRef.current
    ) {
      return;
    }
    if (
      event.target instanceof Element &&
      event.target.closest("[data-design-controls]")
    ) {
      return;
    }
    viewportRef.current?.focus({ preventScroll: true });
    if (startFrameCreation(event)) return;
    if (startCanvasItemPlacement(event)) return;
    if (startTextInsertion(event, frame)) return;
    if (!workspaceId || !folder) {
      publishSelection(frame);
      return;
    }
    event.preventDefault();
    const article = event.currentTarget;
    const pointer = {
      clientX: event.clientX,
      clientY: event.clientY,
      shiftKey: event.shiftKey,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      detail: event.detail,
    };
    const selectAtPoint = () => {
      const bounds = article.getBoundingClientRect();
      const scaleX =
        bounds.width > 0 ? frame.width / bounds.width : 1;
      const scaleY =
        bounds.height > 0 ? frame.height / bounds.height : 1;
      // The double-click handler owns descent exactly once. Its
      // second pointer-up must not start a competing hit request.
      if (
        pointer.detail > 1 &&
        !pointer.metaKey &&
        !pointer.ctrlKey &&
        !pointer.shiftKey
      )
        return;
      const selection = selectDesignFrameBodyAtLocation({
        workspaceId,
        folder,
        frame,
        x: (pointer.clientX - bounds.left) * scaleX,
        y: (pointer.clientY - bounds.top) * scaleY,
        intent:
          activeTool === "text" ||
          pointer.metaKey ||
          pointer.ctrlKey
            ? "deepest"
            : "plain",
        additive: pointer.shiftKey,
        open: (wanted, press) => readOpenedDesignFrame(workspaceId, frame.file, wanted, press),
        owner: canvasPageOwner,
      });
      void selection
        .then((details) => {
          if (
            pointer.shiftKey ||
            activeTool !== "text" ||
            (details && editMarkedText(frame, details.oid, () => {}, true)) ||
            !canEditDesignNodeText(details)
          ) {
            return;
          }
          finishInlineTextTool(frame, details);
        })
        .catch((selectionError) => {
          toast.error("Couldn’t inspect that design element", {
            description: errorMessage(selectionError),
          });
        });
    };
    const frameSelected = paintedSelectedTargets.some(target => target.frame === frame.file && !target.nodeId);
    const selection = designWorkspaceView(workspaceId);
    const press = designFrameBodyPress({
      frameSelected,
      layerSelected: selection.selectedFrame === frame.file && Boolean(selection.selectedNodeId),
      modifier: pointer.metaKey || pointer.ctrlKey || pointer.shiftKey,
      repeat: pointer.detail > 1,
    });
    if (
      activeTool === "select" &&
      frameSelected &&
      !pointer.metaKey &&
      !pointer.ctrlKey &&
      (press === "move-frame" ||
        Math.min(frame.width, frame.height) * liveDesignZoom() <
          DESIGN_TINY_FRAME_PIXELS)
    ) {
      startFrameGesture(event, frame, "move");
      // A press that never moves is still a click on the frame.
      if (press === "move-frame") onDesignPressClick(event, selectAtPoint);
      return;
    }
    if (
      activeTool === "select" &&
      press === "layer" &&
      startLayerPress(event, frame, selectAtPoint)
    ) {
      return;
    }
    if (
      activeTool === "select" &&
      startMarquee(event, { frame, onClick: selectAtPoint })
    ) {
      return;
    }
    selectAtPoint();
  });
  const selectUnpreparedFrame = useLatestCallback((event: React.PointerEvent<HTMLElement>, description: DesignFrameView) => {
    if (!active || !workspaceId || spacePressedRef.current || handToolRef.current) return;
    event.stopPropagation();
    const shown = designPresentedFrame(description);
    if (shown && folder && event.button === 0 && (event.metaKey || event.ctrlKey)) {
      const bounds = event.currentTarget.getBoundingClientRect();
      void selectDesignFrameBodyAtLocation({
        workspaceId,
        folder,
        frame: shown,
        reading: true,
        x: ((event.clientX - bounds.left) * shown.width) / bounds.width,
        y: ((event.clientY - bounds.top) * shown.height) / bounds.height,
        intent: "deepest",
        additive: event.shiftKey,
        open: (wanted, press) => readOpenedDesignFrame(workspaceId, shown.file, wanted, press),
        owner: canvasPageOwner,
      }).catch(() => {});
      return;
    }
    void selectDesignFrame(workspaceId, description, { selected: true, additive: event.shiftKey, owner: canvasPageOwner }).catch(() => {});
  });
  const enterFrame = useLatestCallback((event: React.MouseEvent<HTMLElement>, frame: DesignCanvasFrameWire) => {
    if (
      event.shiftKey ||
      event.metaKey ||
      event.ctrlKey ||
      blocksDesignCanvasDoubleClick(event.target)
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    descendAtCanvasPoint(
      frame,
      event.currentTarget,
      event.clientX,
      event.clientY,
    );
  });
  const dropOnFrame = useLatestCallback((event: React.DragEvent<HTMLElement>, frame: DesignCanvasFrameWire) => {
    const assetPath = readDesignAssetDrag(event.dataTransfer);
    if (!assetPath) return;
    event.preventDefault();
    event.stopPropagation();
    const bounds = event.currentTarget.getBoundingClientRect();
    const scaleX =
      bounds.width > 0 ? frame.width / bounds.width : 1;
    const scaleY =
      bounds.height > 0 ? frame.height / bounds.height : 1;
    void insertAsset(frame, assetPath, {
      x: (event.clientX - bounds.left) * scaleX,
      y: (event.clientY - bounds.top) * scaleY,
    });
  });
  const hoverFrame = useLatestCallback(scheduleCanvasHover);
  const leaveFrame = useLatestCallback(clearCanvasHover);
  const openFrameMenu = useLatestCallback(openHitStack);
  const moveFrame = useLatestCallback((event: React.PointerEvent<HTMLElement>, frame: DesignCanvasFrameWire) => startFrameGesture(event, frame, "move"));
  const commitFrameRename = useLatestCallback(commitRename);
  const reload = useLatestCallback(refresh);
  const startFrameRename = useLatestCallback((frame: DesignCanvasFrameWire) => {
    renameSettledRef.current = false;
    if (newDesignTab) {
      // The field stands where the name is, which may be out of view.
      const zoom = liveDesignZoom();
      zoomActionsRef.current?.revealFrames?.({ files: [], rects: [
        { x: frame.x, y: frame.y - 24 / zoom, width: Math.min(frame.width, 240 / zoom), height: 24 / zoom }] });
    }
    setRenameDraft(frame.title);
    setRenamingFrame(frame.file);
  });
  startFrameRenameRef.current = startFrameRename;
  // Enter and Escape take the name's field away, and the keys with it.
  const renamedRef = useRef(false);
  useEffect(() => {
    const ended = renamedRef.current && !renamingFrame;
    renamedRef.current = !!renamingFrame;
    if (ended && newDesignTab && document.activeElement === document.body) focusCanvas();
  }, [focusCanvas, newDesignTab, renamingFrame]);
  const frameActions = useMemo<DesignCanvasFrameActions>(() => ({
    press: pressFrame,
    selectUnprepared: selectUnpreparedFrame,
    enter: enterFrame,
    hover: hoverFrame,
    leave: leaveFrame,
    openMenu: openFrameMenu,
    drop: dropOnFrame,
    move: moveFrame,
    startRename: startFrameRename,
    changeRename: setRenameDraft,
    commitRename: (frame) => void commitFrameRename(frame),
    cancelRename: () => {
      renameSettledRef.current = true;
      setRenamingFrame(null);
    },
    reload,
    playbackStopped: stopFramePlayback,
  }), [pressFrame, selectUnpreparedFrame, enterFrame, hoverFrame, leaveFrame, openFrameMenu, dropOnFrame, moveFrame,
    commitFrameRename, reload, startFrameRename, stopFramePlayback]);
  // The structure overlay belongs to the hovered frame, so holding ⌘ draws
  // that one and not every frame on the page.
  const structureFrame = useDesignRuntimeStore((state) =>
    structurePressed && workspaceId ? state.byWorkspace[workspaceId]?.hoveredFrame ?? null : null);

  useOfferedDesignCommands(newDesignTab && active && !itemsUnavailable, () =>
    [{ id: "live-page", label: "Add a live page", keywords: ["tool", "browser", "website", "url", "new"], run: () => activateTool("live") }]);
  const menuCandidate = hitStackMenu && newDesignTab && workspaceId ? designComponentCandidate(workspaceId) : null;

  const framePresets = activeTool === "frame" ? (
    <DesignFramePresets disabled={creatingFrame} create={(name, w, h) => {
      activateTool("select");
      focusCanvas();
      void createFrame({ x: frameViews.length ? Math.max(...frameViews.map(f => f.x + f.width)) + 64 : 0,
        y: selectedDescription?.y ?? 0, w, h, z: Math.min(DESIGN_MAX_FRAMES_PER_PAGE, Math.max(0, ...frameViews.map(f => f.z + 1))) }, name, true);
    }} />
  ) : null;

  // --- RENDER ---

  return (
    // Full bleed under the floating directory pill and Layers + Inspector
    // panel. `isolate` keeps every canvas layer (overlays, guides)
    // beneath that chrome without a global z-index.
    <div className="relative isolate min-h-0 min-w-0 flex-1 overflow-hidden">
      <div
        ref={viewportRef}
        data-design-canvas-viewport=""
        data-design-new-tab={newDesignTab ? "" : undefined}
        data-design-active-tool={activeTool}
        tabIndex={0}
        className={cn(
          "bg-bg2 relative size-full overflow-clip outline-none",
          (spacePressed || activeTool === "hand") && "cursor-grab",
        )}
        style={{
          // Runtime user color is an intentional canvas boundary.
          backgroundColor: canvasBackground,
          cursor: spacePressed || activeTool === "hand" ? undefined : designToolCursor(activeTool),
          "--design-tool-cursor": spacePressed || activeTool === "hand" ? "grab" : designToolCursor(activeTool),
          "--design-radius-cursor": DESIGN_RADIUS_CURSOR,
          "--design-radius-nesw-cursor": DESIGN_RADIUS_NESW_CURSOR,
        } as React.CSSProperties}
        onPointerDownCapture={handleViewportHandPress}
        onPointerDown={handleViewportPointerDown}
        // Pointer movement carries the authoritative modifier state, so a
        // keydown lost to another focus owner (or pressed before the window was
        // focused) still resolves the moment the pointer enters the canvas.
        onPointerMove={(event) => {
          syncMeasureModifier(event.altKey);
          syncStructureModifier(designStructureModifierPressed(event));
          if (workspaceId) noteDesignPointerMoved(workspaceId, { x: event.clientX, y: event.clientY });
        }}
        // Entering a frame's title (or leaving it for anything else) is the
        // intent signal; movement within one element never reaches React state.
        onPointerOver={(event) => {
          if (!workspaceId || !active) return;
          const target = event.target instanceof Element ? event.target : null;
          // Only a frame's own chrome (its title) is selection intent. Passing
          // over a frame's pixels must not turn a passive frame into an editor,
          // unless the tool in hand draws a layer there.
          const draws = activeTool === "frame" || activeTool === "rectangle";
          const file = draws || target?.closest("[data-design-frame-chrome]")
            ? target?.closest<HTMLElement>("[data-design-frame]")?.dataset.designFrame ?? null
            : null;
          // A selected frame already has its editor.
          if (file && view.selectedTargets.some((selected) => selected.frame === file)) return;
          noteDesignFrameIntent(workspaceId, file, { x: event.clientX, y: event.clientY });
        }}
        onPointerLeave={() => {
          if (workspaceId) clearDesignFrameIntent(workspaceId);
        }}
        aria-label="Design canvas"
      >
        {pageEmpty && !creatingFrame ? (
          // One quiet line under every canvas layer, so a frame being drawn
          // paints over it; centred on the canvas the panel leaves visible.
          <EmptyState
            icon={Frame}
            title="This page is empty"
            data-design-canvas-empty=""
            className="pointer-events-none absolute inset-y-0 left-0 right-[var(--zd-design-panel-inset,0px)]"
          >
            {itemsUnavailable
              ? "Draw a frame (F) or ask the agent to start one."
              : "Draw a frame (F), add a live page, or ask the agent to start one."}
          </EmptyState>
        ) : null}
        <div className="pointer-events-none absolute inset-0 isolate">
        <div
          ref={worldRef}
          data-design-canvas-world=""
          className="pointer-events-none absolute inset-0 origin-top-left"
          style={designCanvasCameraStyle(view)}
        >
          {snapshot && mountedFrames.map((description) => {
            const { file } = description;
            const prepared = isPreparedDesignFrame(description);
            const frame = prepared ? description : description.previous ?? null;
            const framePlaying = currentPlayback?.file === file;
            const frameComponentPresentation = frame && designFrameComponentPresentation(frame, (source) =>
              snapshot.frames.find((candidate) => candidate.file === source)?.title);
            const storedVariant = componentVariants[file];
            const frameVariant = frame && frameComponentPresentation?.kind === "main" && storedVariant && designDeclaredVariants(frame.component).includes(storedVariant)
              ? storedVariant
              : null;
            const componentIdentity = frame && frameComponentPresentation?.kind === "main"
              ? designComponentIdentityLabel(frame.title, frameVariant)
              : frameComponentPresentation?.label ?? null;
            const paintedFrame = frame ? frameGeometryPreviewsRef.current.get(
              `${canvasDocumentOwner}\0${file}`,
            )?.geometry : undefined;
            const selected = frame !== null && selectedFrame?.file === file;
            // Keep the last confirmed semantic selection over the last painted
            // pixels while a structural generation revalidates. Exact new
            // details replace these nodes in place after the runtime is ready.
            const selectedElements = selected
              ? selectedNodeDetailsList.filter(designLayerIsDrawn)
              : EMPTY_NODE_DETAILS;
            const selectedElement =
              selectedElements.find(
                (details) => details.oid === view.selectedNodeId,
              ) ?? null;
            const parentElement =
              selected && selectedElement ? parentOutlineDetails : null;
            // Frame chrome follows the semantic selection shared by body,
            // label, Layers, and keyboard navigation.
            const frameSelectedOnly =
              paintedSelectedTargets.some(target => target.frame === file && !target.nodeId);
            // Padding, gap and corners belong to one frame, not to several.
            const frameToolsShown = frameSelectedOnly && (!newDesignTab || paintedSelectedTargets.length === 1);
            // The frame itself or a layer in it. `selected` also covers the
            // active frame an empty selection leaves for Layers and the inspector.
            const frameHasSelection = frameSelectedOnly ||
              view.selectedTargets.some(target => target.frame === file);
            const secondaryElements = (prepared && frameHasSelection ? view.selectedTargets : EMPTY_SELECTED_TARGETS).filter(target => target.frame === file && target.nodeId &&
              !selectedElements.some(details => details.oid === target.nodeId)).map(target => secondaryTargetDetails[`${file}\u0000${target.nodeId}`])
              .filter((details): details is DesignRuntimeNodeDetails => Boolean(details && details.sourceVersion === description.sourceVersion && designLayerIsDrawn(details)));
            const editingText = inlineTextEdit?.frame === file;
            const renaming = renamingFrame === file;
            const drawFrame = (chromeBelowHover: React.ReactNode, chromeAboveHover: React.ReactNode) => (
              <DesignCanvasFrame
                key={`${workspaceId ?? "pending"}:${file}`}
                workspaceId={workspaceId}
                folder={folder}
                description={description}
                elements={frameElementsRef}
                actions={frameActions}
                problem={designFramePreparationProblem(snapshot, description)}
                active={active}
                directory={snapshot.directory}
                protocolCapability={snapshot.protocolCapability}
                previewOwner={previewOwner}
                gpuCanvas={gpuCanvas}
                theme={frameTheme}
                baseTheme={baseThemeId}
                x={paintedFrame?.x ?? description.x}
                y={paintedFrame?.y ?? description.y}
                width={paintedFrame?.w ?? description.width}
                height={paintedFrame?.h ?? description.height}
                z={paintedFrame?.z ?? description.z}
                component={frameVariant ? "variant" : frameComponentPresentation?.kind ?? null}
                identity={componentIdentity}
                live={liveFrameFiles.has(file)}
                sourceSurface={sourceFrameFiles.has(file)}
                onSourceReady={sourceSurfaceReady}
                onSourceUnavailable={sourceSurfaceUnavailable}
                onSourceRetired={sourceSurfaceRetired}
                tile={highResolutionTiles.get(file) ?? null}
                tileDisabled={sourceFrameFiles.has(file) || framePlaying || editingText || savedEditingState > 0 && nativePixels}
                coverLevel={coverLevels.get(file) ?? "thumbnail"}
                previewLevel={previewLevels.get(file) ?? "overview"}
                playbackSessionId={framePlaying ? currentPlayback.id : null}
                selected={selected}
                frameSelected={frameSelectedOnly}
                hasSelection={frameHasSelection}
                selectedNodeIds={selected ? view.selectedNodeIds : EMPTY_NODE_IDS}
                chromeProtected={selected || frameSelectedOnly || framePlaying || renaming || secondaryElements.length > 0}
                stackProtected={framePlaying || renaming || editingText || frameHasSelection}
                rootSelected={frameSelectedOnly && frameComponentPresentation !== null && paintedSelectedTargets.length === 1}
                renameDraft={renaming ? renameDraft : null}
                agentMarks={newDesignTab}
                chromeBelowHover={chromeBelowHover}
                chromeAboveHover={chromeAboveHover}
              />
            );
            if (!frame || !(selected || frameHasSelection || editingText || structureFrame === file)) return drawFrame(null, null);
            // Guides and Option/Alt measurements anchor on the primary
            // selection's parent; a root-level selection measures against the
            // frame itself. Null while a nested parent's rect is still loading.
            const parentGuideRect =
              selected && selectedElement
                ? selectedParentId
                  ? (parentElement?.rect ?? null)
                  : { x: 0, y: 0, width: frame.width, height: frame.height }
                : null;
            const constraintGuidesShown = Boolean(
              parentGuideRect &&
                selectedElement &&
                selectedElements.length === 1 &&
                designConstraintGuidesApply({
                  hasParent: true,
                  position: selectedElement.styles.position,
                  // A fixed box is positioned against the viewport unless an
                  // ancestor creates its containing block (transform, filter…).
                  parentIsContainingBlock:
                    selectedElement.styles.position === "fixed"
                      ? selectedElement.layout?.fixedContainingBlock !== "ancestor"
                      : selectedElement.layout?.isContainingBlock,
                }) &&
                (!measurePressed || gestureCancelRef.current !== null) &&
                inlineTextEdit?.frame !== frame.file,
            );
            const constraintParentOutlined = Boolean(
              constraintGuidesShown &&
                parentElement &&
                (selectedElement?.styles.position !== "fixed" ||
                  selectedElement.layout?.fixedContainingBlock === "parent"),
            );
            // The selection's parent, dotted, unless the constraint guides
            // already outline it, Option/Alt is measuring against it, or it is
            // the frame's own edge.
            const selectionParentOutline =
              selected &&
              selectedElement &&
              parentElement &&
              selectionParentId === parentElement.oid &&
              !framePlaying &&
              !measurePressed &&
              !constraintParentOutlined &&
              inlineTextEdit?.frame !== frame.file &&
              designStructureOutlineShown(parentElement.rect, frame)
                ? parentElement
                : null;
            const dottedSelectionParentId =
              selectionParentOutline?.oid ?? (constraintParentOutlined ? parentElement?.oid : undefined);
            const transformElementIds = new Set(
              designLayerTopLevelSelectionIds(
                selectedRuntimeTree,
                selectedElements.map((details) => details.oid),
              ),
            );
            const transformElements = selectedElements.filter((details) =>
              transformElementIds.has(details.oid),
            );
            const multiSelectionBounds =
              selectedElements.length > 1
                ? {
                    x: Math.min(
                      ...transformElements.map((details) => details.rect.x),
                    ),
                    y: Math.min(
                      ...transformElements.map((details) => details.rect.y),
                    ),
                    right: Math.max(
                      ...transformElements.map(
                        (details) => details.rect.x + details.rect.width,
                      ),
                    ),
                    bottom: Math.max(
                      ...transformElements.map(
                        (details) => details.rect.y + details.rect.height,
                      ),
                    ),
                  }
                : null;
            const overlayElements = selectedElements;
            // The frame a drag will nest into is outlined like a selection by
            // data-design-nest-target, painted outside React (paintNestTarget).
            return drawFrame(
              <>
                {selectionParentOutline && selectedElement ? (
                  <DesignStructureOutline
                    data-design-structure-parent={selectedElement.oid}
                    data-design-structure-parent-id={selectionParentOutline.oid}
                    rect={selectionParentOutline.rect}
                    geometry={selectionParentOutline}
                  />
                ) : null}

                {secondaryElements.map(details => (
                  <div key={details.oid} data-design-secondary-selection={details.oid}
                    className="zd-design-selection-outline zd-design-stroke pointer-events-none absolute z-1"
                    style={{ ...designSelectionOverlayStyle(designSelectionOverlayFrame(designSelectionBox(details))), ...designStrokeWidth(2) }} />
                ))}

                {multiSelectionBounds ? (
                  <div
                    data-design-multi-selection=""
                    data-design-resize-roots={transformElements.length}
                    className="zd-design-selection-outline zd-design-stroke pointer-events-none absolute z-[2]"
                    style={{
                      left: multiSelectionBounds.x,
                      top: multiSelectionBounds.y,
                      width:
                        multiSelectionBounds.right - multiSelectionBounds.x,
                      height:
                        multiSelectionBounds.bottom - multiSelectionBounds.y,
                      ...designStrokeWidth(2),
                    }}
                  >
                    <span
                      data-design-group-size=""
                      className={cn("zd-design-selection-label absolute top-full left-1/2", DESIGN_CANVAS_CHIP_CLS)}
                      style={{
                        marginTop: designCanvasScreenPixels(4),
                        transform: `translateX(-50%) scale(${DESIGN_CANVAS_INVERSE_ZOOM})`,
                        transformOrigin: "top center",
                      }}
                    >
                      {Math.round(
                        multiSelectionBounds.right - multiSelectionBounds.x,
                      )}{" "}
                      ×{" "}
                      {Math.round(
                        multiSelectionBounds.bottom - multiSelectionBounds.y,
                      )}
                    </span>
                    <DesignResizeHandles
                      label={`${selectedElements.length} selected layers`}
                      screenSize={{
                        width: (multiSelectionBounds.right - multiSelectionBounds.x) * view.zoom,
                        height: (multiSelectionBounds.bottom - multiSelectionBounds.y) * view.zoom,
                      }}
                      onPointerDown={(event, handle) =>
                        startNodeGroupResize(
                          event,
                          frame,
                          transformElements,
                          handle,
                        )
                      }
                    />
                  </div>
                ) : null}
              </>,
              <>
                {workspaceId &&
                active &&
                structureFrame === frame.file &&
                prepared &&
                !framePlaying &&
                !spacePressed &&
                activeTool === "select" &&
                gestureCancelRef.current === null &&
                inlineTextEdit?.frame !== frame.file ? (
                  <DesignLayerStructureOverlay
                    workspaceId={workspaceId}
                    frame={frame}
                    excludedNodeIds={
                      selected
                        ? dottedSelectionParentId
                          ? [...view.selectedNodeIds, dottedSelectionParentId]
                          : view.selectedNodeIds
                        : EMPTY_NODE_IDS
                    }
                  />
                ) : null}

                {workspaceId &&
                measurePressed &&
                gestureCancelRef.current === null &&
                selectedElement &&
                inlineTextEdit?.frame !== frame.file ? (
                  <DesignMeasureOverlay
                    workspaceId={workspaceId}
                    frameFile={frame.file}
                    sourceVersion={frame.sourceVersion}
                    selected={selectedElement}
                    parentRect={parentGuideRect}
                  />
                ) : null}

                {newDesignTab && workspaceId && active && selectedElement && selectedParentId ? (
                  <DesignPointedSpaces workspaceId={workspaceId} frame={frame} nodeId={selectedParentId} zoom={view.zoom} />
                ) : null}

                {constraintGuidesShown && parentGuideRect && selectedElement ? (
                  <DesignConstraintGuides
                    nodeId={selectedElement.oid}
                    box={designSelectionBox(selectedElement)}
                    reference={parentElement && selectedElement.styles.position !== "fixed" ? designConstraintReferenceGeometry(parentElement) : undefined}
                    outlineBox={parentElement && selectedElement.styles.position !== "fixed" ? designSelectionBox(parentElement) : undefined}
                    bounds={designSelectionBoxBounds(
                      designSelectionBox(selectedElement),
                    )}
                    parentRect={
                      selectedElement.styles.position === "fixed" &&
                      selectedElement.layout?.fixedContainingBlock !== "parent"
                        ? {
                            x: 0,
                            y: 0,
                            width: frame.width,
                            height: frame.height,
                          }
                        : designConstraintReferenceRect(
                            parentGuideRect,
                            parentElement?.styles,
                          )
                    }
                    outlineRect={
                      parentElement &&
                      (selectedElement.styles.position !== "fixed" ||
                        selectedElement.layout?.fixedContainingBlock ===
                          "parent")
                        ? parentGuideRect
                        : undefined
                    }
                    sides={designConstraintSides({
                      position: selectedElement.styles.position,
                      authored: selectedElement.authoredStyleProperties,
                      styles: selectedElement.styles,
                    })}
                  />
                ) : null}

                {overlayElements.map((details) => {
                  const primarySelection = details.oid === selectedElement?.oid;
                  const additiveSelection = selectedElements.some(
                    (candidate) => candidate.oid === details.oid,
                  );
                  const editingThisElement =
                    inlineTextEdit?.kind === "existing" &&
                    inlineTextEdit.frame === frame.file &&
                    inlineTextEdit.nodeId === details.oid;
                  // An instance's part is outlined only: no handle, and a
                  // click goes through to the frame to pick another part.
                  const partOutline = isDesignComponentPartNodeId(details.oid);
                  // An instance's padding and gaps are its main's, not the canvas's to edit.
                  const spacingToolsAllowed = !designCanvasStyleToolsBlocked(frame, [details.oid]);
                  const componentOwnerId = partOutline ? designComponentPartHost(details.oid) : details.oid;
                  const mainComponentRoot = frameComponentPresentation?.kind === "main" && componentOwnerId === selectedFrameRootId;
                  const instanceComponentIdentity = mainComponentRoot ? null : designComponentInstanceIdentity(frame, componentOwnerId, (file) =>
                    snapshot.frames.find((candidate) => candidate.file === file)?.title);
                  const selectedComponentIdentity = designComponentSelectionIdentity(
                    selectedElements.length === 1 && paintedSelectedTargets.length === 1,
                    mainComponentRoot,
                    componentIdentity,
                    instanceComponentIdentity,
                  );
                  // The outline traces the element's own rotated box, not the
                  // upright bounding box a rotation grows around it.
                  const overlayFrame = designSelectionOverlayFrame(
                    designSelectionBox(details),
                  );
                  // Rotation and its pivot belong to the Select tool. Frame and
                  // Text are crosshair modes that must keep drawing through a
                  // live selection's corners.
                  const rotationToolsActive = activeTool === "select";
                  return (
                    <div
                      key={details.oid}
                      data-design-element-overlay={details.oid}
                      data-design-layout-owner={details.oid}
                      data-design-overlay-source-version={details.sourceVersion}
                      data-design-selected-element={
                        primarySelection ? "" : undefined
                      }
                      data-design-component-selection={selectedComponentIdentity ? "" : undefined}
                      className={cn(
                        "absolute touch-none",
                        editingThisElement
                          ? "pointer-events-none"
                          : partOutline
                            ? additiveSelection
                              ? "zd-design-selection-outline zd-design-stroke pointer-events-none"
                              : "zd-design-hover-outline zd-design-stroke pointer-events-none"
                          : primarySelection
                            ? "zd-design-selection-outline zd-design-stroke pointer-events-auto"
                            : additiveSelection
                              ? "zd-design-selection-outline zd-design-stroke pointer-events-auto"
                              : "zd-design-hover-outline zd-design-stroke pointer-events-none",
                        additiveSelection &&
                          selectionOverlaySuppressed &&
                          "opacity-0",
                      )}
                      style={{
                        ...designSelectionOverlayStyle(overlayFrame),
                        zIndex: 1,
                        ...designStrokeWidth(editingThisElement ? 0 : primarySelection ? 2 : 1),
                      }}
                      onPointerDown={(event) => {
                        if (
                          !additiveSelection ||
                          (event.target as HTMLElement).closest(
                            "[data-design-controls]",
                          )
                        ) {
                          return;
                        }
                        startNodeGesture(event, frame, details, "move");
                      }}
                      onPointerLeave={(event) => {
                        // Leaving the selection disarms its rotation pivot, so
                        // the center goes back to moving and editing.
                        if (
                          !event.currentTarget.hasAttribute(
                            "data-design-origin-dragging",
                          )
                        ) {
                          event.currentTarget.removeAttribute(
                            "data-design-origin-armed",
                          );
                        }
                      }}
                      onDoubleClick={(event) => {
                        if (
                          !primarySelection ||
                          selectedElements.length !== 1 ||
                          event.shiftKey ||
                          event.metaKey ||
                          event.ctrlKey ||
                          blocksDesignCanvasDoubleClick(event.target)
                        ) {
                          return;
                        }
                        const frameElement =
                          event.currentTarget.closest<HTMLElement>(
                            "[data-design-frame]",
                          );
                        if (!frameElement) return;
                        event.preventDefault();
                        event.stopPropagation();
                        if (canEditDesignNodeText(details)) {
                          finishInlineTextTool(frame, details);
                          return;
                        }
                        const { clientX, clientY } = event;
                        const descend = () => descendAtCanvasPoint(frame, frameElement, clientX, clientY);
                        if (!editMarkedText(frame, details.oid, descend)) descend();
                      }}
                    >
                      <DesignOverlayGeometrySync overlay={overlayFrame} />
                      {primarySelection && !editingThisElement && !partOutline ? (
                        <>
                          {selectedElements.length === 1 ? radiusControl(frame, details) : null}
                          {spacingToolsAllowed ? (
                            <span
                              data-design-spacing-hover-zone=""
                              className="absolute inset-0"
                              aria-hidden="true"
                            />
                          ) : null}
                          <DesignSelectionMeasurements
                            ownerKey={designLayoutToolsKey(
                              workspaceId ?? "",
                              frame.file,
                              details.oid,
                            )}
                            details={details}
                            children={childGeometryDetails}
                            zoom={view.zoom}
                            showSize={selectedElements.length === 1}
                            sizeModes={designSizeBadgeModes(details)}
                            sizeWidth={overlayFrame.width}
                            sizeHeight={overlayFrame.height}
                            // In the new tab the tools carry the sign of an instance.
                            component={newDesignTab ? null : selectedComponentIdentity}
                            componentKind={mainComponentRoot ? "main" : "instance"}
                            onSpacingPointerDown={
                              selectedElements.length === 1 &&
                              activeTool === "select" &&
                              spacingToolsAllowed
                                ? (event, control) =>
                                    startInlineSpacingGesture(
                                      event,
                                      frame,
                                      details,
                                      control,
                                    )
                                : undefined
                            }
                            onSpacingCommit={(_control, styles) =>
                              commitInlineSpacing(frame, details, styles)
                            }
                          />
                          {selectedElements.length === 1 ? (
                            <>
                              <span
                                data-design-rotation-feedback=""
                                // `hidden` must follow the chip's own display
                                // class: merged the other way round, the empty
                                // readout showed at a corner of every selection.
                                className={cn(DESIGN_CANVAS_CHIP_CLS, "bg-inverted-bg text-inverted-fg pointer-events-none absolute hidden")}
                                style={designRotationReadoutStyle(overlayFrame)}
                              />
                              <DesignResizeHandles
                                label={details.name}
                                box={designSelectionBox(details)}
                                screenSize={{
                                  width: overlayFrame.width * view.zoom,
                                  height: overlayFrame.height * view.zoom,
                                }}
                                onPointerDown={(event, handle) =>
                                  startNodeGesture(
                                    event,
                                    frame,
                                    details,
                                    handle,
                                  )
                                }
                                onEdgeDoubleClick={(handle, fill) =>
                                  sizeEdgeToContent(
                                    frame,
                                    details,
                                    handle,
                                    fill,
                                  )
                                }
                              />
                              {rotationToolsActive ? (
                                <>
                                  <DesignRotationHandles
                                    label={details.name}
                                    rotation={overlayFrame.rotation}
                                    box={overlayFrame}
                                    inset={designResizeHandleLayout({
                                      width: overlayFrame.width * view.zoom,
                                      height: overlayFrame.height * view.zoom,
                                    }).rotationInset}
                                    onPointerDown={(event, corner) =>
                                      startNodeRotation(event, frame, details, corner)
                                    }
                                  />
                                  <DesignOriginAnchors />
                                  {overlayFrame.width >=
                                    DESIGN_ORIGIN_HANDLE_MINIMUM / view.zoom &&
                                  overlayFrame.height >=
                                    DESIGN_ORIGIN_HANDLE_MINIMUM / view.zoom ? (
                                    <DesignOriginHandle
                                      label={details.name}
                                      overlay={overlayFrame}
                                      origin={designSelectionBox(details)}
                                      onPointerDown={(event) =>
                                        startNodeOriginGesture(
                                          event,
                                          frame,
                                          details,
                                        )
                                      }
                                      onReset={() =>
                                        void centerNodeOrigin(frame, details)
                                      }
                                    />
                                  ) : null}
                                </>
                              ) : null}
                            </>
                          ) : null}
                        </>
                      ) : null}
                    </div>
                  );
                })}

                {inlineTextEdit?.frame === frame.file ? (
                  <DesignInlineTextEditor
                    edit={inlineTextEdit}
                    details={
                      inlineTextEdit.kind === "existing" &&
                      selectedElements.length === 1 &&
                      selectedElement?.oid === inlineTextEdit.nodeId &&
                      !inlineTextEdit.marked &&
                      canEditDesignNodeText(selectedElement)
                        ? selectedElement
                        : null
                    }
                    workspaceId={workspaceId}
                    onMounted={suppressInlineTextGlyphs}
                    onDraft={previewInlineTextDraft}
                    onCommit={commitInlineText}
                    onEscape={finishInlineTextEditing}
                  />
                ) : null}

                {frameToolsShown &&
                frameLayoutOwnerDetails &&
                !designCanvasStyleToolsBlocked(frame, [frameLayoutOwnerDetails.oid]) &&
                workspaceId &&
                activeTool === "select" &&
                inlineTextEdit?.frame !== frame.file &&
                ["flex", "inline-flex", "grid", "inline-grid"].includes(
                  frameLayoutOwnerDetails.styles.display ?? "",
                ) ? (
                  <div
                    data-design-layout-owner={frameLayoutOwnerDetails.oid}
                    data-design-frame-layout-owner=""
                    className="pointer-events-none absolute"
                    style={{
                      ...designSelectionOverlayStyle(
                        designSelectionOverlayFrame(
                          designSelectionBox(frameLayoutOwnerDetails),
                        ),
                      ),
                      zIndex: 2,
                    }}
                  >
                    <DesignOverlayGeometrySync
                      overlay={designSelectionOverlayFrame(
                        designSelectionBox(frameLayoutOwnerDetails),
                      )}
                    />
                    <span
                      data-design-spacing-hover-zone=""
                      className="pointer-events-auto absolute inset-0"
                      aria-hidden="true"
                    />
                    <DesignSelectionMeasurements
                      ownerKey={designLayoutToolsKey(
                        workspaceId,
                        frame.file,
                        frameLayoutOwnerDetails.oid,
                      )}
                      details={frameLayoutOwnerDetails}
                      children={childGeometryDetails}
                      zoom={view.zoom}
                      showSize={false}
                      sizeWidth={frameLayoutOwnerDetails.rect.width}
                      sizeHeight={frameLayoutOwnerDetails.rect.height}
                      onSpacingPointerDown={(event, control) =>
                        startInlineSpacingGesture(
                          event,
                          frame,
                          frameLayoutOwnerDetails,
                          control,
                        )
                      }
                      onSpacingCommit={(_control, styles) =>
                        commitInlineSpacing(
                          frame,
                          frameLayoutOwnerDetails,
                          styles,
                        )
                      }
                    />
                  </div>
                ) : null}

                {frameSelectedOnly ? (
                  <span
                    data-design-frame-size-badge=""
                    data-design-size-modes={
                      designFrameSizeModes(frameLayoutOwnerDetails) ?? undefined
                    }
                    className={cn("zd-design-selection-label pointer-events-none absolute top-full left-1/2 z-[3]", DESIGN_CANVAS_CHIP_CLS)}
                    style={{
                      marginTop: designCanvasScreenPixels(4),
                      transform: `translateX(-50%) scale(${DESIGN_CANVAS_INVERSE_ZOOM})`,
                      transformOrigin: "top center",
                    }}
                  >
                    {designSizeBadgeText(
                      paintedFrame?.w ?? frame.width,
                      paintedFrame?.h ?? frame.height,
                      designFrameSizeModeValues(frameLayoutOwnerDetails),
                    )}
                  </span>
                ) : null}

                {frameToolsShown && frameLayoutOwnerDetails ? radiusControl(frame, frameLayoutOwnerDetails, true) : null}
                {frameSelectedOnly ? (
                  <DesignResizeHandles
                    label={frame.title}
                    screenSize={{
                      width: (paintedFrame?.w ?? frame.width) * view.zoom,
                      height: (paintedFrame?.h ?? frame.height) * view.zoom,
                    }}
                    onPointerDown={(event, handle) =>
                      startFrameGesture(event, frame, handle)
                    }
                    onEdgeDoubleClick={(handle) => {
                      // A canvas frame hugs its root; it has no parent to fill.
                      if (frameLayoutOwnerDetails)
                        sizeEdgeToContent(
                          frame,
                          frameLayoutOwnerDetails,
                          handle,
                          false,
                        );
                    }}
                  />
                ) : null}
              </>,
            );
          })}
          {workspaceId && itemsPageId && (pageItems.length > 0 || itemsWritable) ? (
            <DesignEditorLivePages workspaceId={workspaceId} directoryId={canvasDirectoryId} pageId={itemsPageId} select={selectCanvasItem}>
              <DesignCanvasItemsLayer
                ref={itemsLayerRef}
                workspaceId={workspaceId}
                pageId={itemsPageId}
                folder={folder}
                items={pageItems}
                world={worldRef}
                view={itemsView}
                viewport={viewportSize}
                active={active}
                editable={itemsWritable && active && !itemsHistoryPreview}
                selectedId={selectedItemId}
                onSelect={selectCanvasItem}
                zoom={paintedZoom}
                panning={spacePanning}
                panGesture={panGestureActive}
                focusCanvas={focusCanvas}
                onOpenFile={onOpenFile}
                onMakeFrame={makeLiveFrame}
                liveAskAgent={liveAskAgent}
              />
            </DesignEditorLivePages>
          ) : null}
          {workspaceId && snapshot ? (
            <DesignAgentDraftGhosts
              workspaceId={workspaceId}
              directory={snapshot.directory}
              pages={snapshot.pages}
              activePageId={view.activePageId}
              frames={frameViews}
              active={active}
              theme={frameTheme}
              mark={newDesignTab ? agentGhostMark : undefined}
            />
          ) : null}
          {inlineTextEdit?.kind === "new" &&
          inlineTextEdit.owner === "canvas" &&
          !inlineTextEdit.frame ? (
            <DesignInlineTextEditor
              edit={inlineTextEdit}
              details={null}
              onMounted={suppressInlineTextGlyphs}
              onDraft={previewInlineTextDraft}
              onCommit={commitInlineText}
              onEscape={finishInlineTextEditing}
            />
          ) : null}
          <div
            ref={creationDraftRef}
            data-design-creation-draft="frame"
            className="zd-design-creation-draft zd-design-stroke pointer-events-none absolute z-[100001] hidden"
            aria-hidden="true"
          >
            <span
              data-design-creation-size=""
              className={cn("zd-design-selection-label absolute bottom-full left-0 origin-bottom-left", DESIGN_CANVAS_CHIP_CLS)}
            />
          </div>
          <div
            ref={verticalGuideRef}
            data-design-guide="vertical"
            className="pointer-events-none absolute z-[100000] hidden bg-[var(--design-selection-stroke)]"
            style={{
              top: -100_000,
              width: designCanvasScreenPixels(1),
              height: 200_000,
            }}
            aria-hidden="true"
          />
          <div
            ref={horizontalGuideRef}
            data-design-guide="horizontal"
            className="pointer-events-none absolute z-[100000] hidden bg-[var(--design-selection-stroke)]"
            style={{
              left: -100_000,
              height: designCanvasScreenPixels(1),
              width: 200_000,
            }}
            aria-hidden="true"
          />
        </div>
        </div>

        {workspaceId && itemsPage ? <DesignCanvasItemsLimitNotice count={itemsPage.itemsNotShown} /> : null}

        <div
          ref={marqueeRef}
          data-design-marquee=""
          className="zd-design-selection-border zd-design-selection-fill pointer-events-none absolute z-40 hidden border"
          aria-hidden="true"
        />

        {active && workspaceId && !snapshot && loading && !error ? <LocalDesignOpening /> : null}

        {!workspaceId && !snapshot ? (
          <div className="text-fg3 pointer-events-none absolute inset-0 flex items-center justify-center text-sm">
            Setting up Design…
          </div>
        ) : null}

        {hitStackMenu && newDesignTab ? (
          <DesignCanvasMenu open={active && hitStackMenu.workspaceId === workspaceId} anchor={hitStackMenu.anchor}
            frame={hitStackMenu.frame} layers={hitStackMenu.layers} canvas={viewportRef}
            selected={view.selectedTargets.flatMap(({ frame, nodeId }) => nodeId && frame === hitStackMenu.frame.file ? [nodeId] : [])}
            stands={designSelectionStands(hitStackMenu.workspaceId)} hiding={designSelectionHiding(hitStackMenu.workspaceId)}
            main={mainAction ? { label: mainAction, open: openSelectedMain } : null}
            onClose={() => setHitStackMenu(null)}
            onSelectLayer={(nodeId) => void selectMenuLayer(hitStackMenu.frame, nodeId)}
            onSelectFrame={() => void selectMenuLayer(hitStackMenu.frame, null)}
            onMakeComponent={menuCandidate && onAskAgent ? () => onAskAgent(designCreateComponentBrief(menuCandidate)) : null}
            onShowCode={showCode && view.selectedTargets.length === 1 ? () => showCode({ frame: hitStackMenu.frame.file, nodeId: view.selectedNodeId }) : null}
            onDuplicateIndependent={view.selectedTargets.length === 1 && !view.selectedNodeId ? () => {
              void duplicateSelectedFrame("independent", { frame: hitStackMenu.frame, owner: captureDesignPageOwner(workspaceId!) }).catch((error) => {
                toast.error("Couldn’t duplicate the frame independently", { description: errorMessage(error) });
              });
            } : null} />
        ) : hitStackMenu ? (
          <ContextMenu
            open={active && hitStackMenu.workspaceId === workspaceId}
            anchor={hitStackMenu.anchor}
            modal={false}
            onOpenChange={(open) => {
              if (!open) setHitStackMenu(null);
            }}
          >
            <ContextMenuContent
              data-design-controls
              aria-label="Layers under pointer"
              className="w-60"
              onPointerDown={(event) => event.stopPropagation()}
              onEntryFocus={(event) => {
                // This pointer-driven picker has always focused its deepest
                // layer first. Keep that origin for subsequent arrow keys.
                event.preventDefault();
                if (event.target instanceof HTMLElement) {
                  event.target
                    .querySelector<HTMLElement>('[role="menuitem"]')
                    ?.focus({ preventScroll: true });
                }
              }}
              loop
            >
              <ContextMenuLabel className="text-fg3 text-3xxs">
                Select layer
              </ContextMenuLabel>
              {hitStackMenu.layers.map((layer, index) => {
                const kind = designRuntimeLayerLabel({ tag: layer.tag });
                const Glyph =
                  kind === "Text" ? Type : kind === "Image" ? ImageIcon : Frame;
                return (
                  <ContextMenuItem
                    key={layer.oid}
                    className={cn(
                      "min-w-0",
                      view.selectedNodeId === layer.oid && "text-fg1",
                    )}
                    onSelect={() => {
                      setHitStackMenu(null);
                      if (!workspaceId || !folder) return;
                      void selectDesignNode({
                        workspaceId,
                        folder,
                        frame: hitStackMenu.frame,
                        nodeId: layer.oid,
                      }).catch((selectionError) => {
                        toast.error("Couldn’t select that design layer", {
                          description: errorMessage(selectionError),
                        });
                      });
                    }}
                  >
                    <Glyph />
                    <span className="min-w-0 flex-1 truncate">
                      {layer.name}
                    </span>
                    {index > 0 ? (
                      <span className="text-fg3 text-3xxs tabular-nums">
                        ↑{index}
                      </span>
                    ) : null}
                  </ContextMenuItem>
                );
              })}
              <ContextMenuSeparator />
              <ContextMenuItem
                onSelect={() => {
                  setHitStackMenu(null);
                  void selectDesignFrame(workspaceId!, hitStackMenu.frame, {
                    selected: true,
                    reveal: true,
                  });
                }}
              >
                <Frame />
                <span className="min-w-0 flex-1 truncate">
                  {hitStackMenu.frame.title}
                </span>
              </ContextMenuItem>
              <ContextMenuItem
                onSelect={() => {
                  const owner = captureDesignPageOwner(workspaceId!);
                  const frame = hitStackMenu.frame;
                  setHitStackMenu(null);
                  void duplicateSelectedFrame("independent", { frame, owner }).catch((error) => {
                    toast.error("Couldn’t duplicate the frame independently", { description: errorMessage(error) });
                  });
                }}
              >
                <Frame />
                <span className="min-w-0 flex-1 truncate">Duplicate as independent frame</span>
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        ) : null}

        {newDesignTab && active && workspaceId ? (
          <DesignSelectionTools workspaceId={workspaceId} world={worldRef} frames={frameViews}
            frameElement={frameElementOf}
            targets={selectionToolsQuiet ? NO_SELECTED_TARGETS : paintedSelectedTargets} quiet={selectionToolsQuiet}
            panning={spacePanning} moving={selectionOverlaySuppressed || changingOrder} measuring={measurePressed} agentWorking={Object.keys(workspaceDrafts).length > 0}
            askUnavailable={askRequested ? undefined : liveAskAgent.disabledReason ?? undefined} askOpen={askRequested} onAsk={toggleAsk}
            mainAction={mainAction} mainName={selectedMainName} onOpenMain={openSelectedMain} />
        ) : null}
        {newDesignTab ? (
          <DesignCanvasBar activeTool={activeTool} activateTool={activateTool} disabled={!workspaceId} creatingFrame={creatingFrame}
            itemsUnavailable={itemsUnavailable} presets={framePresets} focusCanvas={focusCanvas}
            asking={askRequested} askUnavailable={askRequested ? undefined : liveAskAgent.disabledReason ?? undefined} onAsk={toggleAsk} setAskSlot={setAskSlot} />
        ) : (
          <>
            {askRequested ? (
              // The chat's composer renders in here; the canvas treats it as chrome.
              <div ref={setAskSlot} data-design-controls="" data-design-canvas-ask="" className="zd-design-ask-slot pointer-events-auto absolute" />
            ) : null}
            <DesignCanvasTools activeTool={activeTool} activateTool={activateTool} disabled={!workspaceId} presets={framePresets}>
              <DesignDrawingTools activeTool={activeTool} activateTool={activateTool}
                disabled={!workspaceId} creatingFrame={creatingFrame} />
              <DesignPageTools activeTool={activeTool} activateTool={activateTool} itemsUnavailable={itemsUnavailable}
                workspaceId={workspaceId} activeChatId={activeChatId} askHostAvailable={askHostAvailable}
                askRequested={askRequested} toggleAsk={toggleAsk} />
            </DesignCanvasTools>
          </>
        )}
        {headerActions ? createPortal(
          <Tooltip label={`Themes · ${themeView.label(view.activeTheme)}`} shortcut="⌥T" side="bottom" disabled={themeEditorOpen}>
            <IconButton
              ref={themeEditorTriggerRef}
              data-design-theme-trigger=""
              label="Open theme editor"
              size="standard"
              className="hover:bg-bg1-hover"
              disabled={!active || !workspaceId || !selectedFrame}
              aria-haspopup="dialog"
              aria-expanded={themeEditorOpen}
              aria-keyshortcuts="Alt+T"
              onClick={() => setThemeEditorOpen((current) => !current)}
            >
              <SwatchBook />
            </IconButton>
          </Tooltip>,
          headerActions,
        ) : null}

        {workspaceId && snapshot && !newDesignTab ? (
          <DesignAgentActivityChip
            workspaceId={workspaceId}
            directory={snapshot.directory}
            pages={snapshot.pages}
            activePageId={view.activePageId}
            frames={frameViews}
            active={active}
            onReveal={revealAgentTarget}
          />
        ) : null}

        <DesignThemeEditor
          workspaceId={workspaceId}
          workspaceFolder={folder}
          directory={snapshot?.directory ?? null}
          frame={selectedFrame}
          tokens={snapshot?.tokens ?? []}
          tokenSourceVersion={snapshot?.tokenSourceVersion ?? null}
          styleSources={snapshot?.styleSources}
          styleSourceErrors={snapshot?.styleSourceErrors}
          themeNames={snapshot?.themes}
          activeTheme={view.activeTheme === baseThemeId ? null : view.activeTheme}
          active={active}
          open={themeEditorOpen}
          onOpenChange={setThemeEditorOpenWithFocus}
          onActiveThemeChange={changeActiveTheme}
        />
        <DesignBoundDeleteDialog
          controls={boundDelete.controls}
          onCancel={boundDelete.cancel}
          onDelete={() => boundDelete.confirm((pending) => { if (!deleteAcrossFrames(pending)) void deleteSelectedNode(pending); })}
        />
      </div>
    </div>
  );
});
