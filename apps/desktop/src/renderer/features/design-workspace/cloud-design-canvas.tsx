import React, { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Hand, Maximize, MousePointer2, RefreshCw } from "lucide-react";
import type { DesignPreviewCatalog } from "@zeros/protocol/cloud-design";
import { SceneSheetCache } from "./design-scene-cache";
import { cloudDesignTarget, directDesignPicture, directDesignSheet } from "../../platform/bridge/direct-design";
import { useAppThemeRevision } from "../../shared/theme/use-theme-variant";
import { PanelHeader, Toolbar } from "../../shared/ui/primitives";
import { DesignOpeningFrame } from "./design-opening-frame";
import { WorkbenchTabToolbar } from "../../shell/workbench/tab-status";
import { DesignFramePicker } from "./design-frame-picker";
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
  const theme = useAppThemeRevision();
  // The deck and repository key the surface by boot, checkout, directory, page
  // and canvas revision. An equal catalog refresh must not reset the camera.
  const [scene] = useState(() => new DesignScene(page.frames.map(frame => ({
    file: frame.id, title: frame.title, width: frame.width, height: frame.height, ...frame.placement!,
  }))));
  const state = useRef<SceneView>({ selection: [], tool: "select" });
  const element = useRef<HTMLCanvasElement>(null);
  const driver = useRef<ReturnType<typeof attachDesignScene>>();
  const actions = useRef<DesignCanvasZoomActions | null>(null);
  const [status, setStatus] = useState<SceneStatus>({ busy: true, selection: [], zoom: 1, failed: false, tool: "select" });
  const { directory: name, directoryId, revision } = directory;
  const read = useCallback<ScenePictureReader>((target, signal, knownRevision) => directDesignPicture(folder, {
    repository, directory: name, directoryId, revision, frameId: target.file, maxDimension: target.edge,
  }, signal, knownRevision), [folder, repository, name, directoryId, revision]);

  const readSheet = useCallback<SceneSheetReader>((items, maxDimension, signal) => directDesignSheet(folder, {
    repository, directory: name, directoryId, revision, items, maxDimension,
  }, signal), [folder, repository, name, directoryId, revision]);

  useLayoutEffect(() => {
    if (!active || !element.current) return;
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
  const confirmed = useRef(confirmedRefresh);
  useLayoutEffect(() => {
    if (!catalogError && confirmed.current !== confirmedRefresh) {
      confirmed.current = confirmedRefresh;
      driver.current?.refresh();
    }
  }, [confirmedRefresh, catalogError]);

  const count = status.selection.length;
  const selected = status.selection.at(-1);
  const label = count > 1 ? count + " selected" : selected ? scene.byFile.get(selected)?.title : "Find frame";
  return (
    <>
      <WorkbenchTabToolbar>
        <PanelHeader size="window" role="group" aria-label="Design canvas" className="zd-design-directory-pill min-w-0">
          {navigation}
          <DesignFramePicker items={page.frames} value={selected ?? ""} label={label}
            onChange={file => { actions.current?.revealFrames?.({ files: [file] }); element.current?.focus(); }} />
          <div className="ml-auto flex shrink-0 items-center">
            <DesignZoomMenu workspaceId={null} disabled={!active} cameraZoom={status.zoom} zoomActionsRef={actions} />
            <DesignToolbarButton label="Refresh preview" disabled={refreshing} onClick={onRefresh}><RefreshCw /></DesignToolbarButton>
          </div>
        </PanelHeader>
      </WorkbenchTabToolbar>
      <section aria-label="Read-only Design canvas" aria-busy={refreshing || status.busy}
        className="relative isolate min-h-0 min-w-0 flex-1 overflow-hidden">
        <canvas ref={element} data-design-canvas-viewport="" className="block size-full touch-none outline-none"
          style={{ backgroundColor: "var(--design-canvas-bg)" }} tabIndex={active ? 0 : -1}
          aria-label={page.title + ", " + page.frames.length + " frames. Use the frame picker to navigate."} />
        {opening && active && status.busy && !catalogError && !status.failed && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0" style={{ backgroundColor: "var(--design-canvas-bg)" }}>
            <DesignOpeningFrame />
          </div>
        )}
        {active && (
          <div className="absolute inset-x-0 bottom-2 flex justify-center pointer-events-none" data-design-canvas-tools-rail="">
            <Toolbar aria-label="Canvas tools" className="zd-design-floating-toolbar zd-canvas-toolbar pointer-events-auto">
              <DesignToolbarButton label="Select" shortcut="V" tooltipSide="top" pressed={status.tool === "select"}
                tool onClick={() => driver.current?.setTool("select")}><MousePointer2 /></DesignToolbarButton>
              <DesignToolbarButton label="Hand tool" shortcut="H" tooltipSide="top" pressed={status.tool === "hand"}
                tool onClick={() => driver.current?.setTool("hand")}><Hand /></DesignToolbarButton>
              <span className="zd-canvas-toolbar-divider" aria-hidden="true" />
              <DesignToolbarButton label="Fit all frames" shortcut="⇧1" tooltipSide="top"
                onClick={() => actions.current?.zoomToFit()}><Maximize /></DesignToolbarButton>
            </Toolbar>
          </div>
        )}
        {(catalogError || status.failed) && <div role="alert" className="absolute inset-x-0 top-0 bg-bg2 px-3 py-2 text-xs text-fg2">
          {catalogError ? "Couldn’t refresh Design from the VM." : "Some frames couldn’t render. Refresh to try again."}
        </div>}
      </section>
    </>
  );
}
