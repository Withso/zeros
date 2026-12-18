import React, { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Maximize, RefreshCw } from "lucide-react";
import type { DesignPreviewCatalog } from "@zeros/protocol/cloud-design";
import { SceneSheetCache } from "./design-scene-cache";
import { cloudDesignTarget, directDesignPicture, directDesignSheet } from "../../platform/bridge/direct-design";
import { useAppThemeRevision } from "../../shared/theme/use-theme-variant";
import { PanelHeader, Toolbar } from "../../shared/ui/primitives";
import { DesignOpeningFrame } from "./design-opening-frame";
import { WorkbenchTabToolbar } from "../../shell/workbench/tab-status";
import { DesignFramePicker } from "./design-frame-picker";
import { DesignCameraTools, DesignPanelToggle, useDesignPanelShortcut } from "./design-canvas-controls";
import { DesignSceneInspector } from "./design-scene-inspector";
import { DesignToolbarButton } from "./design-inspector-kit";
import { DesignScene } from "./design-scene";
import type { ScenePictureReader, SceneSheetReader } from "./design-scene-pictures";
import { attachDesignScene, type SceneStatus, type SceneView } from "./design-scene-viewport";
import { DesignZoomMenu } from "./design-zoom-menu";
import type { DesignCanvasZoomActions } from "./design-workspace-types";

type Directory = DesignPreviewCatalog["directories"][number];

export function CloudDesignCanvas({ active, opening, onReveal, folder, repository, directory, page, sheets, navigation, confirmedRefresh, refreshing, catalogError, onRefresh }: {
  active: boolean; opening: boolean; onReveal: () => void; folder: string; repository: string; directory: Directory; page: Directory["pages"][number];
  sheets: boolean; navigation: React.ReactNode; confirmedRefresh: number; refreshing: boolean; catalogError: boolean; onRefresh: () => void;
}) {
  const surface = useRef<HTMLElement>(null);
  const [panel, setPanel] = useState(false);
  const togglePanel = useCallback(() => setPanel(value => !value), []);
  useDesignPanelShortcut(active, folder, surface, togglePanel);
  const theme = useAppThemeRevision();
  const { directory: name, directoryId, revision } = directory;
  const scene = React.useMemo(() => new DesignScene(page.frames.map(frame => ({
    file: frame.id, title: frame.title, width: frame.width, height: frame.height, ...frame.placement!,
  }))), [page.frames]);
  const state = useRef<SceneView>({ selection: [], tool: "select" });
  const element = useRef<HTMLCanvasElement>(null);
  const driver = useRef<ReturnType<typeof attachDesignScene>>();
  const actions = useRef<DesignCanvasZoomActions | null>(null);
  const [status, setStatus] = useState<SceneStatus>({ busy: true, selection: [], zoom: 1, failed: false, tool: "select" });
  const read = useCallback<ScenePictureReader>((target, signal, knownRevision) => directDesignPicture(folder, {
    repository, directory: name, directoryId, revision, frameId: target.file, maxDimension: target.edge,
  }, signal, knownRevision), [folder, repository, name, directoryId, revision]);

  const readSheet = useCallback<SceneSheetReader>((items, maxDimension, signal) => directDesignSheet(folder, {
    repository, directory: name, directoryId, revision, items, maxDimension,
  }, signal), [folder, repository, name, directoryId, revision]);

  const previousScene = useRef(scene);
  const confirmed = useRef<number>();
  useLayoutEffect(() => {
    if (!active || !element.current) return;
    if (previousScene.current !== scene) {
      previousScene.current = scene;
      state.current.selection = state.current.selection.filter(file => scene.byFile.has(file));
      state.current.sheets = undefined;
    }
    confirmed.current = undefined;
    if (sheets && !state.current.sheets) {
      const owner = cloudDesignTarget(folder)?.key;
      state.current.sheets = new SceneSheetCache(owner && JSON.stringify([owner, repository, name, directoryId, revision, page.id]));
    }
    const current = attachDesignScene(element.current, scene, state.current, read, setStatus, sheets ? readSheet : undefined, onReveal);
    driver.current = current;
    actions.current = current.actions;
    return () => { current.dispose(); actions.current = null; driver.current = undefined; };
  }, [active, onReveal, scene, read, readSheet, sheets, folder, repository, name, directoryId, revision, page.id]);
  useLayoutEffect(() => { driver.current?.theme(); }, [theme]);
  useLayoutEffect(() => {
    if (!driver.current || catalogError) return;
    if (confirmed.current !== undefined && confirmed.current !== confirmedRefresh) driver.current.refresh();
    confirmed.current = confirmedRefresh;
  });

  const revealFrame = (file: string) => {
    actions.current?.revealFrames?.({ files: [file] });
    element.current?.focus();
  };
  const count = status.selection.length;
  const selected = status.selection.at(-1);
  const frame = count === 1 && selected ? scene.byFile.get(selected) : undefined;
  const label = count > 1 ? count + " selected" : selected ? scene.byFile.get(selected)?.title : "Find frame";
  return (
    <>
      <WorkbenchTabToolbar>
        <PanelHeader size="window" role="group" aria-label="Design canvas" data-design-directory-header=""
          data-design-directory-workspace={folder} data-design-controls="" className="zd-design-directory-pill min-w-0">
          {navigation}
          <DesignFramePicker items={page.frames} value={selected ?? ""} label={label}
            onChange={revealFrame} />
          <div className="ml-auto flex shrink-0 items-center">
            <DesignZoomMenu workspaceId={null} disabled={!active} cameraZoom={status.zoom} zoomActionsRef={actions} />
            <DesignPanelToggle workspaceId={folder} active={active} panelVisible={panel} onTogglePanel={togglePanel} />
            <DesignToolbarButton label="Refresh preview" disabled={refreshing} onClick={onRefresh}><RefreshCw /></DesignToolbarButton>
          </div>
        </PanelHeader>
      </WorkbenchTabToolbar>
      <section ref={surface} aria-label="Read-only Design canvas" aria-busy={refreshing || status.busy}
        data-design-workspace-surface="" data-design-panel={panel ? "open" : "closed"}
        className="relative isolate flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div data-design-canvas-area="" className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
          <canvas ref={element} data-design-canvas-viewport="" className="block size-full touch-none outline-none"
            style={{ backgroundColor: "var(--design-canvas-bg)" }} tabIndex={active ? 0 : -1}
            aria-label={page.title + ", " + page.frames.length + " frames. Use the frame picker to navigate."} />
          {opening && active && status.busy && !catalogError && !status.failed && (
            <div aria-hidden="true" className="pointer-events-none absolute inset-0" style={{ backgroundColor: "var(--design-canvas-bg)" }}>
              <DesignOpeningFrame />
            </div>
          )}
          {active && (
            <div className="zd-design-tools-rail pointer-events-none absolute flex" data-design-canvas-tools-rail="">
              <Toolbar data-design-controls role="toolbar" aria-label="Canvas tools" className="zd-design-floating-toolbar zd-canvas-toolbar pointer-events-auto">
                <DesignCameraTools activeTool={status.tool} activateTool={tool => driver.current?.setTool(tool)} disabled={!active} />
                <span className="zd-canvas-toolbar-divider" aria-hidden="true" />
                <DesignToolbarButton label="Fit all frames" shortcut="⇧1" tooltipSide="top"
                  onClick={() => actions.current?.zoomToFit()}><Maximize /></DesignToolbarButton>
              </Toolbar>
            </div>
          )}
          {(catalogError || status.failed) && <div role="alert" className="absolute inset-x-0 top-0 bg-bg2 px-3 py-2 text-xs text-fg2">
            {catalogError ? "Couldn’t refresh Design from the VM." : "Some frames couldn’t render. Refresh to try again."}
          </div>}
          {active && panel && (
            <DesignSceneInspector workspaceId={folder} page={page} selection={status.selection}
              frame={frame} onReveal={revealFrame} />
          )}
        </div>
      </section>
    </>
  );
}
