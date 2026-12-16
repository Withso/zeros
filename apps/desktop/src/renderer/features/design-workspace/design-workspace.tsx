// ============================================
// COMPONENT: DesignWorkspaceColumn
// PURPOSE: Live HTML/CSS canvas with a secondary directory toolbar, a
//          bottom tool bar, and a floating properties panel (closed by default)
// USED IN: DesignWorkbenchSurface (the workbench's Design tab)
// ============================================

// --- IMPORTS ---

import { presentDesignCanvas, visibleCanvasFrames } from "./state/visible-design-canvas";
import { takeDesignSyncAgentRequest } from "../../state/design-sync-intent";
import { useChats } from "../../state/workspace-store";
import { useAnyChatAgentActivity } from "../agent/sessions-store";
import { normalizeDesignPagesSnapshot } from "@zeros/protocol/design-pages";
import { designSyncBrief } from "./design-agent-brief";
import { useAskDesignAgent } from "./design-agent-sync";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import "./design-workspace-ui.css";

import { designSelectPage, type DesignCanvasFrameWire } from "../../platform/git";
import { useAppThemeRevision } from "../../shared/theme/use-theme-variant";
import { toast } from "../../shared/ui/primitives";
import { clearWorkspaceSettling } from "../../state/pending-workspaces";
import { useDocumentActive } from "../../state/use-document-active";
import { resolveDesignCanvasDefaultBackground } from "./design-canvas-background";
import { useDesignRuntimeStore } from "./state/design-runtime-store";
import { markDesignHistoryPortal } from "./state/design-history-commands";
import { clearDesignHistoryPresentation, useDesignHistoryPresentation, useDesignHistorySelection } from "./state/design-history-presentation";
import { selectDesignFrame, selectDesignTargets } from "./state/design-selection";
import { deleteDesignFrameCached, waitForPendingDesignEdits } from "./state/design-workspace-cache";
import {
  bindDesignWorkspacePages,
  captureDesignPageOwner,
  designWorkspaceView,
  isCurrentDesignPageOwner,
  useDesignWorkspaceUiStore,
} from "./state/design-workspace-ui";
import { useDesignPageSnapshot } from "./state/design-page-projection";
import { isDesignWorkspaceBootPreview } from "./state/design-workspace-boot-cache";
import { useDesignStyleBuildPresence } from "./state/use-design-style-build-presence";
import { startDesignAgentDraftEvents } from "./state/design-agent-drafts";
import { useDesignWorkspaceSnapshot } from "./state/use-design-workspace";
import { DesignSystemView } from "./design-system-view";
import { designDirectoryTargetKeyForWorkspace, useDesignDirectoryTarget } from "../../state/design-directory-target";
import { useDesignLifecycleFeedback } from "./state/use-design-lifecycle-feedback";
import { updateDesignAgentPageFollow, type DesignAgentPageFollowMemory } from "./state/design-agent-page-follow";

import { DesignCanvas, EMPTY_NODE_IDS } from "./design-canvas";
import { DesignSavedEditingContext, DesignSavedEditingSession } from "./design-saved-editing";
import { DesignDirectoryPill } from "./design-directory-pill";
import { DesignPagePicker } from "./design-page-picker";
import { designLintFindingsByFrame } from "./design-lint-summary";
import { DesignFloatingPanel } from "./design-floating-panel";
import { DesignFrameChangesPanel } from "./design-frame-changes-panel";
import { DesignFrameDeleteDialog, type DesignFrameComponentUsage } from "./design-frame-delete-dialog";
import { DesignInspector } from "./design-inspector";
import type { DesignRuntimeTreeNode } from "@zeros/protocol/design-runtime";
import { errorMessage } from "./design-workspace-error";
import { DesignWorkspaceSidebarPanels } from "./design-workspace-sidebar-panels";
import { loadDesignComponentOptions } from "./design-component-options-loader";
import { pruneDesignComponentVariantsFor } from "./state/design-component-variants";
import {
  type DesignCanvasZoomActions,
  type DesignWorkspaceColumnProps,
} from "./design-workspace-types";


// --- CONSTANTS ---

const DESIGN_COLUMN_CLS =
  "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-bg1";

function isDesignTreeSelection(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest("[data-design-frame-row], [data-design-layer-id]");
}

/** ⌘\ / Ctrl+\ puts the properties panel away and brings it back. */
function isDesignPanelToggleShortcut(event: KeyboardEvent): boolean {
  return (
    event.key === "\\" &&
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    !event.isComposing &&
    !event.repeat
  );
}

// ============================================
// COMPONENT: DesignWorkspaceColumn
// PURPOSE: Canvas and inspector inside the shared workbench's Design tab
// USED IN: DesignWorkbenchSurface and the standalone interaction harness
// ============================================

// --- STATE ---

/** Surfaces that edit no frame: the agent's activity and the Design system
 * view never start, or wait on, saved-source editing. */
const SAVED_EDITING_EXEMPT = "[data-design-agent-activity], [data-design-system-view]";

export function DesignWorkspaceColumn({
  workspace,
  folder,
  surfaceActive: tabActive,
  onOpenFile,
}: DesignWorkspaceColumnProps) {
  // A selected tab can outlive its visible native window. Suspend optional
  // work at the shared boundary while caches and protected edits retain their
  // existing ownership; showing the app must not activate a hidden tab.
  const surfaceActive = useDocumentActive(tabActive);
  const deletingFrameFilesRef = useRef(new Set<string>());
  const [frameDeleteConfirmation, setFrameDeleteConfirmation] = useState<{
    frame: DesignCanvasFrameWire;
    usage: DesignFrameComponentUsage;
    owner: ReturnType<typeof captureDesignPageOwner>;
  } | null>(null);
  const zoomActionsRef = useRef<DesignCanvasZoomActions | null>(null);
  const [headerActions, setHeaderActions] = useState<HTMLElement | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const workspaceId = workspace?.id ?? null;
  const agentPageFollowRef = useRef<DesignAgentPageFollowMemory | null>(null);
  const panelVisible = useDesignWorkspaceUiStore((state) =>
    workspaceId
      ? (state.byWorkspace[workspaceId]?.propertiesOpen ?? false)
      : false,
  );
  // The Design system view covers the canvas for the workspace that opened it.
  const [designSystemFor, setDesignSystemFor] = useState<string | null>(null);
  const designSystemOpen = !!workspaceId && designSystemFor === workspaceId;
  const panelShown = panelVisible && !designSystemOpen;
  // The snapshot names its directory once it loads; the shared target read
  // (the header's) names it before that.
  const directoryTarget = useDesignDirectoryTarget(
    workspaceId ? designDirectoryTargetKeyForWorkspace(workspaceId) : null,
    { enabled: surfaceActive && designSystemOpen },
  );
  const layersExpanded = useDesignWorkspaceUiStore((state) =>
    workspaceId
      ? (state.byWorkspace[workspaceId]?.layersDrawerOpen ?? false)
      : false,
  );
  const snapshot = useDesignWorkspaceSnapshot(
    workspaceId,
    folder,
    surfaceActive,
  );
  // Keeps the person's style builds live while this Design tab is showing.
  useDesignStyleBuildPresence(workspaceId, surfaceActive);
  // Local agents' in-flight Design edits stream onto the canvas as drafts.
  useEffect(() => startDesignAgentDraftEvents(), []);
  // "Create and ask agent to sync styles": once the new directory has loaded,
  // a new chat with the person's default agent sets up syncing.
  const askAgent = useAskDesignAgent(folder);
  const loadedDirectory = snapshot.data?.directory ?? null;
  // A component frame here: warm the Options section so selecting it waits on nothing.
  const snapshotFrames = snapshot.data?.frames;
  const hasComponentFrame = snapshotFrames?.some((frame) => frame.component || frame.instances) === true;
  useEffect(() => {
    if (hasComponentFrame) void loadDesignComponentOptions().catch(() => {});
  }, [hasComponentFrame]);
  // A variant a main frame shows is forgotten with its frame or variant.
  const snapshotData = snapshot.data;
  useEffect(() => {
    if (workspaceId && snapshotData) pruneDesignComponentVariantsFor(workspaceId, snapshotData);
  }, [snapshotData, workspaceId]);
  const loadedSources = snapshot.data?.styleSources;
  useEffect(() => {
    if (!workspaceId || !surfaceActive || !loadedDirectory) return;
    if (!takeDesignSyncAgentRequest(workspaceId)) return;
    askAgent(designSyncBrief(loadedDirectory, loadedSources ?? []));
  }, [askAgent, loadedDirectory, loadedSources, surfaceActive, workspaceId]);
  useDesignLifecycleFeedback(
    workspaceId,
    surfaceActive,
    snapshot.error,
    !!snapshot.data,
    snapshot.loading || snapshot.refreshing,
  );
  const confirmedActivePageId = useDesignWorkspaceUiStore(state =>
    workspaceId ? state.byWorkspace[workspaceId]?.activePageId : undefined,
  );
  const pageNavigationEvent = useDesignWorkspaceUiStore(state =>
    workspaceId ? state.byWorkspace[workspaceId]?.pageNavigationEvent ?? 0 : 0,
  );
  const confirmedDirectoryId = useDesignWorkspaceUiStore(state =>
    workspaceId ? state.byWorkspace[workspaceId]?.directoryId : undefined,
  );
  const historyPresentation = useDesignHistoryPresentation(workspaceId);
  const historySelection = useDesignHistorySelection(workspaceId);
  const presentedHistory = surfaceActive ? historyPresentation : null;
  const presentedSelection = surfaceActive ? historySelection : null;
  const activePageId = presentedSelection?.activePageId ?? confirmedActivePageId;
  const bootPreview = snapshot.data ? isDesignWorkspaceBootPreview(snapshot.data) : false;
  const confirmedCatalog = bootPreview && confirmedActivePageId &&
    !snapshot.data?.pages?.some(page => page.id === confirmedActivePageId) ? undefined : snapshot.data;
  const presentedCatalog = presentedHistory?.catalog?.deref() ?? snapshot.data;
  const pageCatalog = !presentedHistory && bootPreview && activePageId &&
    !snapshot.data?.pages?.some(page => page.id === activePageId) ? undefined : presentedCatalog;
  const confirmedPageSnapshot = useDesignPageSnapshot(confirmedCatalog, confirmedActivePageId);
  const pageSnapshot = useDesignPageSnapshot(pageCatalog, activePageId);
  // Frames no longer carry lint badges: the Properties button says when the
  // page has findings, so a closed panel never hides them.
  const pageFindings = useMemo(() => {
    const byFrame = designLintFindingsByFrame(pageSnapshot?.lint?.violations ?? []);
    let total = 0;
    let errors = 0;
    for (const frame of pageSnapshot?.frames ?? [])
      for (const finding of byFrame.get(frame.file) ?? []) {
        total += 1;
        if (finding.severity === "error") errors += 1;
      }
    return { total, errors };
  }, [pageSnapshot]);
  useLayoutEffect(() => {
    if (!surfaceActive || !workspace || workspace.placement === "cloud" || presentedHistory ||
        bootPreview || !pageSnapshot?.directoryId) return;
    return presentDesignCanvas({ workspace, directoryId: pageSnapshot.directoryId, pageId: activePageId,
      pageTitle: pageSnapshot.pages?.find(page => page.id === activePageId)?.title, frames: visibleCanvasFrames(pageSnapshot) });
  }, [surfaceActive, workspace, presentedHistory, bootPreview, pageSnapshot, activePageId]);
  const authoritativePages = useMemo(() => {
    const data = snapshot.data;
    if (!data) return undefined;
    if (data.pages) return data.pages;
    if (data.pageCatalog || data.mutationCatalog || data.preparation) return undefined;
    return normalizeDesignPagesSnapshot(data).pages;
  }, [snapshot.data]);
  const chats = useChats();
  const workspaceChatIds = useMemo(() => folder
    ? chats.filter(chat => chat.folder === folder && chat.kind !== "terminal").map(chat => chat.id)
    : [], [chats, folder]);
  const agentTurnActivity = useAnyChatAgentActivity(workspaceChatIds);
  const allowPassiveSelection = Boolean(
    !presentedHistory && snapshot.data && !bootPreview &&
    snapshot.data.directoryId === confirmedDirectoryId &&
    confirmedActivePageId && authoritativePages?.some(page => page.id === confirmedActivePageId),
  );
  useEffect(() => {
    if (!surfaceActive && workspaceId) clearDesignHistoryPresentation(workspaceId);
    return () => { if (workspaceId) clearDesignHistoryPresentation(workspaceId); };
  }, [surfaceActive, workspaceId]);
  const ownerRevision = useDesignWorkspaceUiStore(state => workspaceId ? state.byWorkspace[workspaceId]?.ownerRevision ?? 0 : 0);
  const pageOwner = useMemo(() => workspaceId ? { workspaceId, directoryId: confirmedPageSnapshot?.directoryId, pageId: confirmedActivePageId, revision: ownerRevision } : undefined,
    [workspaceId, confirmedActivePageId, confirmedPageSnapshot?.directoryId, ownerRevision]);
  const savedEditingFolderRef = useRef(folder);
  savedEditingFolderRef.current = folder;
  const savedEditing = useMemo(() => {
    return new DesignSavedEditingSession(() => surfaceActive && savedEditingFolderRef.current === folder && !!pageOwner && isCurrentDesignPageOwner(pageOwner));
  }, [surfaceActive, folder, pageOwner]);
  const pointerInsideRef = useRef(false);
  const savedEditingState = useSyncExternalStore(savedEditing.subscribe, savedEditing.snapshot, savedEditing.snapshot);
  useLayoutEffect(() => {
    savedEditing.activate();
    return () => savedEditing.retire();
  }, [savedEditing]);
  useLayoutEffect(() => workspaceId
    ? savedEditing.registerDrain(() => waitForPendingDesignEdits(workspaceId))
    : undefined, [savedEditing, workspaceId]);
  useLayoutEffect(() => {
    if (!surfaceActive || !workspaceId || bootPreview || !confirmedPageSnapshot || snapshot.loading || snapshot.refreshing || snapshot.error) return;
    bindDesignWorkspacePages(workspaceId, confirmedPageSnapshot.directoryId, confirmedPageSnapshot.pages!);
  }, [surfaceActive, workspaceId, bootPreview, confirmedPageSnapshot, snapshot.loading, snapshot.refreshing, snapshot.error]);
  useEffect(() => {
    if (!workspaceId || bootPreview || !confirmedPageSnapshot?.pages?.length) return;
    const follow = updateDesignAgentPageFollow(agentPageFollowRef.current, {
      active: surfaceActive,
      turnActive: agentTurnActivity !== null,
      directoryId: confirmedPageSnapshot.directoryId,
      activePageId: confirmedActivePageId,
      pages: confirmedPageSnapshot.pages,
      navigationEvent: pageNavigationEvent,
    });
    agentPageFollowRef.current = follow.memory;
    if (follow.switchToPageId) {
      useDesignWorkspaceUiStore.getState().setActivePage(workspaceId, follow.switchToPageId, confirmedPageSnapshot.directoryId);
    }
  }, [surfaceActive, workspaceId, bootPreview, confirmedPageSnapshot, confirmedActivePageId, agentTurnActivity, pageNavigationEvent]);
  useEffect(() => {
    if (!surfaceActive || !workspaceId || bootPreview || !confirmedActivePageId || !confirmedPageSnapshot?.directoryId ||
      !confirmedPageSnapshot.pages?.some(page => page.id === confirmedActivePageId)) return;
    void designSelectPage(workspaceId, confirmedPageSnapshot.directoryId, confirmedActivePageId).catch(() => {});
  }, [surfaceActive, workspaceId, bootPreview, confirmedPageSnapshot?.directoryId, confirmedPageSnapshot?.pages, confirmedActivePageId]);
  const confirmedSelectedFrameFile = useDesignWorkspaceUiStore((state) =>
    workspaceId
      ? (state.byWorkspace[workspaceId]?.selectedFrame ?? null)
      : null,
  );
  const confirmedSelectedNodeId = useDesignWorkspaceUiStore((state) =>
    workspaceId
      ? (state.byWorkspace[workspaceId]?.selectedNodeId ?? null)
      : null,
  );
  const confirmedSelectedNodeIds = useDesignWorkspaceUiStore((state) =>
    workspaceId
      ? (state.byWorkspace[workspaceId]?.selectedNodeIds ?? EMPTY_NODE_IDS)
      : EMPTY_NODE_IDS,
  );
  const confirmedFrameSelected = useDesignWorkspaceUiStore((state) =>
    workspaceId
      ? (state.byWorkspace[workspaceId]?.frameSelected ?? false)
      : false,
  );
  const selectedFrameFile = presentedSelection ? presentedSelection.selectedFrame : confirmedSelectedFrameFile;
  const selectedNodeId = presentedSelection ? presentedSelection.selectedNodeId : confirmedSelectedNodeId;
  const selectedNodeIds = presentedSelection ? presentedSelection.selectedNodeIds : confirmedSelectedNodeIds;
  const frameSelected = presentedSelection ? presentedSelection.frameSelected : confirmedFrameSelected;
  const storedCanvasBackground = useDesignWorkspaceUiStore((state) =>
    workspaceId
      ? (state.byWorkspace[workspaceId]?.canvasBackground ?? null)
      : null,
  );
  const setCanvasBackground = useDesignWorkspaceUiStore(
    (state) => state.setCanvasBackground,
  );
  const themeRevision = useAppThemeRevision();
  const canvasBackground = useMemo(() => {
    // Reading the theme revision invalidates the computed-token snapshot
    // whenever painted token values change, while authored workspace colors remain exact.
    void themeRevision;
    return storedCanvasBackground ?? resolveDesignCanvasDefaultBackground();
  }, [storedCanvasBackground, themeRevision]);
  const commitCanvasBackground = useCallback(
    (value: string) => {
      if (!workspaceId) return;
      setCanvasBackground(workspaceId, value, pageOwner);
    },
    [setCanvasBackground, workspaceId, pageOwner],
  );
  const deleteFrame = useCallback(
    async (candidate: DesignCanvasFrameWire, confirmed?: boolean) => {
      if (!workspaceId || deletingFrameFilesRef.current.has(candidate.file)) {
        return;
      }
      deletingFrameFilesRef.current.add(candidate.file);
      const owner = captureDesignPageOwner(workspaceId);
      try {
        // The engine keeps a main component other frames still place and
        // reports its usage, so only that delete waits for a confirmation.
        const next = await deleteDesignFrameCached(workspaceId, candidate.file, confirmed ? undefined : { ifUnused: true });
        if ("inUse" in next) {
          if (isCurrentDesignPageOwner(owner)) setFrameDeleteConfirmation({ frame: candidate, usage: next.inUse, owner });
          return;
        }
        // Selection publishes locally before its durable bridge write. Do not
        // make that bookkeeping delay—or misreport—a completed deletion.
        if (!isCurrentDesignPageOwner(owner)) return;
        const targets = designWorkspaceView(workspaceId).selectedTargets.filter(target => target.frame !== candidate.file);
        if (targets.length) {
          void selectDesignTargets({ workspaceId, folder: folder ?? "", targets, frames: next.frames, owner, explicit: false }).catch(() => {});
        } else {
          void selectDesignFrame(workspaceId, next.frames.find(frame => frame.pageId === owner.pageId) ?? null, { owner, explicit: false }).catch(() => {});
        }
      } catch (deleteError) {
        toast.error("Couldn’t delete the design frame", {
          description: errorMessage(deleteError),
        });
      } finally {
        deletingFrameFilesRef.current.delete(candidate.file);
      }
    },
    [workspaceId, folder],
  );

  // A frame revalidating its source keeps its last confirmed generation in the
  // inspector instead of dropping to an empty panel; edits stay engine-checked.
  // The top bar's page picker maps files to frame IDs; another frame's
  // preparation or geometry must not re-render it.
  const pageFrameIdentities = useDesignFrameIdentities(designFrameViews(snapshot.data));
  const selectedFrame = useMemo(
    () => {
      const frames = designFrameViews(pageSnapshot);
      const frame = designPresentedFrame(frames.find((frame) => frame.file === selectedFrameFile) ?? frames[0]);
      const geometry = frame && presentedHistory?.geometry?.frames.get(frame.file);
      return frame && geometry ? { ...frame, x: geometry.x, y: geometry.y, width: geometry.w, height: geometry.h, z: geometry.z } : frame;
    },
    [selectedFrameFile, pageSnapshot, presentedHistory?.geometry],
  );
  const selectedDetails = useDesignRuntimeStore((state) => {
    if (!workspaceId || !selectedFrame) return null;
    const runtimeFrame =
      state.byWorkspace[workspaceId]?.frames[selectedFrame.file];
    return selectedNodeId
      ? (runtimeFrame?.detailsByNode[selectedNodeId] ?? null)
      : (runtimeFrame?.snapshot?.frame ?? null);
  });
  const historyDetails = selectedFrame && presentedHistory?.runtime.get(selectedFrame.file);
  const presentedDetails = historyDetails
    ? (selectedNodeId ? historyDetails.details.get(selectedNodeId) ?? selectedDetails : historyDetails.frame)
    : selectedDetails;

  // Until a new selection's exact details arrive, the inspector names the
  // selected layer from its frame's tree instead of reading as empty.
  const confirmedFrameTree = useDesignRuntimeStore((state) =>
    workspaceId && selectedFrame
      ? state.byWorkspace[workspaceId]?.frames[selectedFrame.file]?.snapshot?.tree
      : undefined,
  );
  const selectedFrameTree = historyDetails?.tree ?? confirmedFrameTree;
  const selectedTreeNode = useMemo(() => {
    if (!selectedNodeId || !selectedFrameTree) return null;
    const pending: DesignRuntimeTreeNode[] = [...selectedFrameTree];
    while (pending.length) {
      const node = pending.pop()!;
      if (node.oid === selectedNodeId) return node;
      for (const child of node.children) pending.push(child);
    }
    return null;
  }, [selectedFrameTree, selectedNodeId]);
  // A new selection's outline paints in its own frame; the Style panel follows
  // in the next one instead of holding the outline back. Edits and readbacks
  // of the same selection (a drag's live X/Y) stay immediate.
  const liveInspectorSelection = useMemo(() => ({
    frame: selectedFrame,
    frameSelected,
    details: presentedDetails,
    selectedNode: selectedTreeNode,
    selectedNodeId,
    selectedNodeIds,
  }), [selectedFrame, frameSelected, presentedDetails, selectedTreeNode, selectedNodeId, selectedNodeIds]);
  // Another owner's selection is never held: a page, directory or workspace
  // switch shows its own selection at once.
  // `ownerRevision` advances on those switches only, not when a first page or
  // directory binds.
  const inspectorOwnerKey = `${workspaceId ?? ""}\u0000${folder ?? ""}\u0000${ownerRevision}`;
  const inspectorSelectionKey = `${inspectorOwnerKey}\u0000${selectedFrame?.file ?? ""}\u0000${frameSelected}\u0000${selectedNodeIds.join("\u0000")}`;
  const [presentedInspectorSelectionKey, setPresentedInspectorSelectionKey] = useState(inspectorSelectionKey);
  const heldInspectorSelection = useRef({ owner: inspectorOwnerKey, selection: liveInspectorSelection });
  const ownerChanged = heldInspectorSelection.current.owner !== inspectorOwnerKey;
  if (ownerChanged && presentedInspectorSelectionKey !== inspectorSelectionKey)
    setPresentedInspectorSelectionKey(inspectorSelectionKey);
  const inspectorSelectionPresented = presentedInspectorSelectionKey === inspectorSelectionKey || ownerChanged;
  if (inspectorSelectionPresented) heldInspectorSelection.current = { owner: inspectorOwnerKey, selection: liveInspectorSelection };
  const inspectorSelection = inspectorSelectionPresented ? liveInspectorSelection : heldInspectorSelection.current.selection;
  const inspectorSettlingRef = useRef(false);
  inspectorSettlingRef.current = !inspectorSelectionPresented;
  useEffect(() => {
    if (inspectorSelectionPresented) return;
    // After the frame that paints the outline: a timer set in a frame
    // callback runs once that frame is on screen.
    let timer = 0;
    const frame = requestAnimationFrame(() => {
      timer = window.setTimeout(() => setPresentedInspectorSelectionKey(inspectorSelectionKey), 0);
    });
    return () => { cancelAnimationFrame(frame); window.clearTimeout(timer); };
  }, [inspectorSelectionKey, inspectorSelectionPresented]);

  // A freshly provisioned design surface is ready when its first exact-key
  // snapshot either resolves or fails open; code-only settling UI must not
  // remain latched for this folder.
  useEffect(() => {
    if (!workspace || !folder || (!snapshot.data && !snapshot.error)) return;
    clearWorkspaceSettling(folder);
  }, [folder, snapshot.data, snapshot.error, workspace]);

  const focusCanvas = useCallback(() => {
    sectionRef.current
      ?.querySelector<HTMLElement>("[data-design-canvas-viewport]")
      ?.focus({ preventScroll: true });
  }, []);

  const togglePanel = useCallback(() => {
    if (!workspaceId) return;
    const store = useDesignWorkspaceUiStore.getState();
    // Properties belong to the canvas: asking for them leaves the Design system view.
    if (designSystemOpen) {
      setDesignSystemFor(null);
      store.setPanels(workspaceId, { propertiesOpen: true });
      requestAnimationFrame(focusCanvas);
      return;
    }
    const visible = store.byWorkspace[workspaceId]?.propertiesOpen ?? false;
    // Focus never stays behind in a panel that is being put away: it returns
    // to the canvas, where the keyboard keeps working.
    if (visible && panelRef.current?.contains(document.activeElement)) {
      sectionRef.current
        ?.querySelector<HTMLElement>("[data-design-canvas-viewport]")
        ?.focus({ preventScroll: true });
    }
    store.setPanels(workspaceId, { propertiesOpen: !visible });
  }, [workspaceId, designSystemOpen, focusCanvas]);

  const toggleDesignSystem = useCallback(() => {
    if (!workspaceId) return;
    if (designSystemOpen) {
      setDesignSystemFor(null);
      requestAnimationFrame(focusCanvas);
    } else {
      setDesignSystemFor(workspaceId);
    }
  }, [workspaceId, designSystemOpen, focusCanvas]);

  const setLayersExpanded = useCallback(
    (expanded: boolean) => {
      if (!workspaceId) return;
      useDesignWorkspaceUiStore
        .getState()
        .setPanels(workspaceId, { layersDrawerOpen: expanded });
    },
    [workspaceId],
  );

  // A visible Design surface owns the panel shortcut wherever its own focus
  // is (canvas, panel, pill) or when nothing holds focus; the conversation
  // column and other surfaces keep the chord.
  useEffect(() => {
    if (!surfaceActive || !workspaceId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isDesignPanelToggleShortcut(event)) return;
      const focused = document.activeElement;
      if (
        focused &&
        focused !== document.body &&
        !sectionRef.current?.contains(focused) &&
        focused.closest<HTMLElement>("[data-design-directory-workspace]")?.dataset.designDirectoryWorkspace !== workspaceId
      ) {
        return;
      }
      event.preventDefault();
      togglePanel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [surfaceActive, togglePanel, workspaceId]);

  // --- RENDER ---

  return (
    <DesignSavedEditingContext.Provider value={savedEditing}>
    <section
      ref={sectionRef}
      {...(!surfaceActive ? { inert: "" } : {})}
      data-design-workspace-surface=""
      data-design-workspace-id={workspaceId ?? undefined}
      data-design-panel={panelShown ? "open" : "closed"}
      data-design-saved-editing={savedEditingState === 0 ? "viewing" : savedEditingState === 1 ? "preparing" : "ready"}
      className={DESIGN_COLUMN_CLS}
      aria-label="Design workspace"
      onPointerMoveCapture={(event) => {
        if (isDesignTreeSelection(event.target) || !(event.target instanceof Element) || event.target.closest(SAVED_EDITING_EXEMPT) ||
          !event.target.closest("[data-design-frame], [data-design-floating-panel]")) return;
        pointerInsideRef.current = true;
        savedEditing.enter();
      }}
      onPointerLeave={() => {
        pointerInsideRef.current = false;
        if (!sectionRef.current?.contains(document.activeElement)) savedEditing.leave();
      }}
      onFocusCapture={(event) => {
        if (surfaceActive && workspaceId) markDesignHistoryPortal(workspaceId, event.currentTarget, event.target);
        if (isDesignTreeSelection(event.target)) return;
        if (!(event.target instanceof Element) || !event.target.closest(SAVED_EDITING_EXEMPT)) savedEditing.enter();
      }}
      onBlurCapture={(event) => {
        if (!pointerInsideRef.current && !event.currentTarget.contains(event.relatedTarget)) savedEditing.leave();
      }}
      onPointerDownCapture={(event) => {
        if (surfaceActive && workspaceId) markDesignHistoryPortal(workspaceId, event.currentTarget, event.target);
        if (event.button === 1 || isDesignTreeSelection(event.target)) return;
        if (event.target instanceof Element && event.target.closest(SAVED_EDITING_EXEMPT)) {
          savedEditing.leave();
          return;
        }
        if (savedEditing.enter()) return;
        event.preventDefault();
        event.stopPropagation();
        toast.info("Saved source is still restoring. Try the edit again when the preview has cleared.");
      }}
      onClickCapture={(event) => {
        if (isDesignTreeSelection(event.target)) return;
        if (event.target instanceof Element && event.target.closest(SAVED_EDITING_EXEMPT)) return;
        if (savedEditing.enter()) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onKeyDownCapture={(event) => {
        if (isDesignTreeSelection(event.target) && ["Enter", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        if (["Escape", "Tab", "Shift", "Control", "Alt", "Meta", " "].includes(event.key) || event.target instanceof Element && event.target.closest(SAVED_EDITING_EXEMPT)) return;
        if (savedEditing.enter()) return;
        event.preventDefault();
        event.stopPropagation();
        toast.info("Saved source is still restoring. Try the edit again when the preview has cleared.");
      }}
    >
      {workspace ? (
        <DesignDirectoryPill
          workspace={workspace}
          active={surfaceActive}
          panelVisible={panelShown}
          onTogglePanel={togglePanel}
          findings={pageFindings}
          designSystemOpen={designSystemOpen}
          onToggleDesignSystem={toggleDesignSystem}
          zoomActionsRef={zoomActionsRef}
          onActionsSlot={setHeaderActions}
          page={designSystemOpen ? (
            <span data-design-system-crumb="" className="text-fg1 min-w-0 truncate px-1.5 text-xs font-medium">Design system</span>
          ) : workspaceId && pageSnapshot?.pages?.length ? (
            <DesignPagePicker
              workspaceId={workspaceId}
              directoryId={confirmedDirectoryId}
              pages={pageSnapshot.pages}
              activePageId={activePageId}
              frames={pageFrameIdentities}
              active={surfaceActive && !designSystemOpen}
            />
          ) : null}
        />
      ) : null}
      <div
        data-design-canvas-area=""
        className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
      >
        {/* Under the Design system view the canvas keeps its state but takes no focus. */}
        <div className="contents" {...(designSystemOpen ? { inert: "" } : {})}>
          <DesignCanvas
            workspaceId={workspaceId}
            folder={folder}
            snapshot={pageSnapshot}
            loading={snapshot.loading}
            error={snapshot.error}
            refresh={snapshot.refresh}
            active={surfaceActive && !designSystemOpen}
            allowPassiveSelection={allowPassiveSelection}
            canvasBackground={canvasBackground}
            onDeleteFrame={deleteFrame}
            zoomActionsRef={zoomActionsRef}
            headerActions={headerActions}
            onOpenFile={onOpenFile}
          />
        </div>
        <DesignFloatingPanel
          ref={panelRef}
          workspaceId={workspaceId}
          active={surfaceActive}
          visible={panelShown}
          layersExpanded={layersExpanded}
          // A frame, not a layer in it, while the panel is shown: its
          // changes made by hand and Tidy.
          info={
            workspaceId && folder && selectedFrame && frameSelected && !selectedNodeId && surfaceActive && panelShown ? (
              <DesignFrameChangesPanel
                workspaceId={workspaceId}
                folder={folder}
                frame={selectedFrame.file}
                directory={snapshot.data?.directory ?? null}
                active={surfaceActive && panelShown}
                onAskAgent={askAgent}
              />
            ) : null
          }
          layers={
            <DesignWorkspaceSidebarPanels
              surfaceActive={surfaceActive && panelShown}
              workspace={workspace}
              folder={folder}
              panelId={
                workspaceId
                  ? `design-layers-panel-${workspaceId}`
                  : "design-layers-panel"
              }
              expanded={layersExpanded}
            />
          }
          inspector={
            // Marks the hold for readers; the panel itself does not re-render.
            <div className="contents" data-design-selection-settling={inspectorSelectionPresented ? undefined : ""}>
            <DesignInspector
              workspaceId={workspaceId}
              pages={pageSnapshot?.pages}
              activePageId={activePageId}
              folder={folder}
              frame={inspectorSelection.frame}
              frameSelected={inspectorSelection.frameSelected}
              details={inspectorSelection.details}
              selectedNode={inspectorSelection.selectedNode}
              selectedNodeId={inspectorSelection.selectedNodeId}
              selectedNodeIds={inspectorSelection.selectedNodeIds}
              lint={snapshot.data?.lint ?? null}
              active={surfaceActive}
              selectionSettlingRef={inspectorSettlingRef}
              canvasBackground={canvasBackground}
              onCanvasBackgroundChange={commitCanvasBackground}
              zoomActionsRef={zoomActionsRef}
              onAskAgent={askAgent}
              panelVisible={panelShown}
              layersShown={layersExpanded}
              onLayersShownChange={setLayersExpanded}
            />
            </div>
          }
        />
        {designSystemOpen ? (
          <DesignSystemView
            workspaceId={workspaceId}
            folder={folder}
            directory={directoryTarget.data?.directory ?? loadedDirectory}
            active={surfaceActive}
            revision={snapshot.data}
            onClose={toggleDesignSystem}
            onAskAgent={askAgent}
            onOpenFile={onOpenFile}
          />
        ) : null}
      </div>
      <DesignFrameDeleteDialog
        usage={frameDeleteConfirmation && isCurrentDesignPageOwner(frameDeleteConfirmation.owner) ? frameDeleteConfirmation.usage : null}
        onCancel={() => setFrameDeleteConfirmation(null)}
        onDelete={() => {
          const pending = frameDeleteConfirmation;
          setFrameDeleteConfirmation(null);
          if (pending && isCurrentDesignPageOwner(pending.owner)) void deleteFrame(pending.frame, true);
        }}
      />
    </section>
    </DesignSavedEditingContext.Provider>
  );
}
import { designFrameViews, designPresentedFrame } from "./state/design-frame-view";

const NO_FRAME_IDENTITIES: readonly { file: string; frameId?: string }[] = Object.freeze([]);
/** File and frame ID pairs, shared until membership or an ID changes. */
function useDesignFrameIdentities(frames: readonly { file: string; frameId?: string }[]) {
  const shared = useRef(NO_FRAME_IDENTITIES);
  const previous = shared.current;
  if (previous.length !== frames.length ||
    frames.some((frame, index) => frame.file !== previous[index]!.file || frame.frameId !== previous[index]!.frameId))
    shared.current = frames.length ? frames.map(({ file, frameId }) => ({ file, frameId })) : NO_FRAME_IDENTITIES;
  return shared.current;
}
