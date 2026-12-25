// ============================================
// COMPONENT: DesignWorkspaceColumn
// PURPOSE: Live HTML/CSS canvas and structured design inspector
// USED IN: MainShellBody in place of the code workspace's Workbench
// ============================================

// --- IMPORTS ---

import React from "react";

import type { DesignRuntimeNodeDetails, DesignRuntimeTreeNode } from "@zeros/protocol/design-runtime";
import type { DesignPageSummary } from "@zeros/protocol/design-pages";

import {
  type DesignCanvasFrameWire,
  type DesignLintReportWire,
  type DesignWorkspaceSnapshotWire,
  type Workspace,
} from "../../platform/git";
import type { DesignAgentBrief } from "./design-agent-brief";
import type { DesignCanvasRect } from "./design-canvas-math";
import type { DesignOpenFile } from "./design-show-code";
import type { DesignRoomKind } from "./state/design-cards";


// --- TYPES ---

export interface DesignWorkspaceColumnProps {
  /** Confirmed design workspace; null while an optimistic create is landing. */
  workspace: Workspace | null;
  /** Exact destination path used for the snapshot refresh key. */
  folder: string | null;
  /** Hidden retained shells must not read, poll, focus, or attach shortcuts. */
  surfaceActive: boolean;
  /** Open a Design-directory file in Files, at a line when one is known. */
  onOpenFile?: DesignOpenFile;
}

export interface DesignCanvasProps {
  /** Exact workspace owner for selection and mutations. */
  workspaceId: string | null;
  /** Exact folder owner for runtime selection context and screenshots. */
  folder: string | null;
  /** Confirmed aggregate snapshot retained during refreshes. */
  snapshot: DesignWorkspaceSnapshotWire | undefined;
  /** Cold-load state only; refreshes leave the existing canvas visible. */
  loading: boolean;
  /** Latest bridge failure while the last confirmed snapshot remains usable. */
  error: unknown;
  /** Re-run the aggregate read without clearing confirmed data. */
  refresh: () => void;
  /** Whether keyboard, wheel, and pointer interactions are currently allowed. */
  active: boolean;
  /** Passive canvas publication is allowed only for the current authoritative render. */
  allowPassiveSelection: boolean;
  /** Concrete workspace-owned color, or the resolved --design-canvas-bg default. */
  canvasBackground: string;
  onDeleteFrame: (...frames: Pick<DesignCanvasFrameWire, "file">[]) => Promise<void>;
  zoomActionsRef: React.MutableRefObject<DesignCanvasZoomActions | null>;
  /** The Design toolbar slot for tools whose state the canvas owns. */
  headerActions?: HTMLElement | null;
  /** Open a workspace file in Files; a link card's only destination. */
  onOpenFile?: DesignOpenFile;
  onAskAgent?: (brief: DesignAgentBrief) => void;
  onOpenDesignSystem?: () => void;
}

export interface DesignInspectorProps {
  workspaceId: string | null;
  pages?: DesignPageSummary[];
  activePageId?: string;
  folder: string | null;
  /** Selected frame document, or null for an empty canvas selection. */
  frame: DesignCanvasFrameWire | null;
  /** True when the frame itself is the selection target (not just active). */
  frameSelected: boolean;
  /** Browser-computed values for the exact selected frame/element key. */
  details: DesignRuntimeNodeDetails | null;
  /** The selected layer's tree node, which names it before its details arrive. */
  selectedNode?: DesignRuntimeTreeNode | null;
  /** Stable element identity; null means the frame itself is selected. */
  selectedNodeId: string | null;
  /** Primary-first additive selection for group styling feedback. */
  selectedNodeIds: readonly string[];
  /** Deterministic document lint result from the aggregate snapshot. */
  lint: DesignLintReportWire | null;
  active: boolean;
  canvasBackground: string;
  onCanvasBackgroundChange: (value: string) => void;
  zoomActionsRef: React.MutableRefObject<DesignCanvasZoomActions | null>;
  /** Sends a brief to a new agent chat ("Ask agent to change"); absent
   * where no agent chat is available. */
  onAskAgent?: (brief: DesignAgentBrief) => void;
  /** The side panel is shown; a hidden one mounts no Options rows. */
  panelVisible?: boolean;
  /** Shown as the small card beside the selected frame, with only what the
   * selection uses. */
  card?: boolean;
  /** The panel shows its Layers tab in place of the inspector's own. */
  layersShown?: boolean;
  onLayersShownChange?: (shown: boolean) => void;
  /** True while the selection changed and the panel still shows the previous
   * one; its edits must not write to a layer the user has left. A ref, read
   * at edit time, so the hold costs the panel no render. */
  selectionSettlingRef?: { readonly current: boolean };
}

export interface DesignCanvasZoomActions {
  zoomIn(): void;
  zoomOut(): void;
  zoomTo(zoom: number): void;
  /** Fit every frame on the page (Shift+1). */
  zoomToFit(): void;
  /** Fit the selection, or the selected frame (Shift+2). */
  zoomToSelection(): void;
  /** Bring frames, or places on the canvas, into view, switching to their page
   * first. */
  revealFrames?(target: { files: readonly string[]; rects?: readonly DesignCanvasRect[]; pageId?: string }): void;
  /** Moves the canvas sideways for a card that opens beside a frame, and back
   * when it closes. */
  makeRoom?(card: DesignRoomKind, distance: number, instant: boolean): void;
  giveRoomBack?(card: DesignRoomKind, instant: boolean): void;
}
