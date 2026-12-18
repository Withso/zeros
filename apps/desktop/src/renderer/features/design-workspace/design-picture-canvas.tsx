import React, { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Check, Maximize, Pencil, RefreshCw } from "lucide-react";
import type { DesignPreviewClient, PreviewDirectory, PreviewPage } from "./design-preview-client";
import { SceneSheetCache } from "./design-scene-cache";
import { DesignPictureSelection } from "./design-picture-selection";
import { useLayerEditor } from "./design-layer-editor";
import { DesignCanvasSurface } from "./design-canvas-surface";
import { useAppThemeRevision } from "../../shared/theme/use-theme-variant";
import { DesignOpeningFrame } from "./design-opening-frame";
import { DesignFramePicker, DesignFrameList } from "./design-frame-picker";
import { DesignCanvasTools, DesignDrawingTools } from "./design-canvas-controls";
import { DesignSceneInspector } from "./design-scene-inspector";
import { DesignToolbarButton } from "./design-inspector-kit";
import { DesignScene } from "./design-scene";
import { attachDesignScene, type SceneStatus, type SceneView } from "./design-scene-viewport";
import type { DesignCanvasZoomActions } from "./design-workspace-types";

export function DesignPictureCanvas({
  active, editable, opening, onReveal, workspaceId, client, directory, page, sheets, navigation, pageMenu,
  confirmedRefresh, refreshing, catalogError, onRefresh,
}: {
  active: boolean;
  editable: boolean;
  opening: boolean;
  onReveal: () => void;
  workspaceId: string;
  client: DesignPreviewClient;
  directory: PreviewDirectory;
  page: PreviewPage;
  sheets: boolean;
  navigation: React.ReactNode;
  pageMenu: React.ReactNode;
  confirmedRefresh: number;
  refreshing: boolean;
  catalogError: boolean;
  onRefresh: () => void;
}) {
  const surface = useRef<HTMLElement>(null);
  const [panel, setPanel] = useState(false);
  const [layers, setLayers] = useState(false);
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
  const pictures = React.useMemo(() =>
    client.pictures({ directory: name, directoryId, revision }, page.id),
    [client, name, directoryId, revision, page.id]);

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
    if (sheets && !state.current.sheets) state.current.sheets = new SceneSheetCache(pictures.cacheKey);
    const current = attachDesignScene(element.current, scene, state.current, pictures.read, setStatus,
      sheets ? pictures.readSheet : undefined, onReveal);
    driver.current = current;
    actions.current = current.actions;
    return () => { current.dispose(); actions.current = null; driver.current = undefined; };
  }, [active, onReveal, scene, pictures, sheets]);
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
  const editor = useLayerEditor(workspaceId, client, active, frame && editable
    ? { directory: name, directoryId, revision, frameId: frame.file } : undefined, visible => {
      // Selecting a layer unmounts the focused search field. Route the next
      // clipboard command to this canvas without a second click.
      if (active && layers && !visible) element.current?.focus({ preventScroll: true });
      setLayers(visible);
    }, onRefresh);
  useLayoutEffect(() => {
    state.current.lockSelection = editor.blocked;
  }, [editor.blocked]);
  useLayoutEffect(() => {
    const previous = state.current.editing;
    state.current.editing = editor.canvas;
    if (!editor.canvas?.draw && state.current.tool !== "select" && state.current.tool !== "hand") {
      state.current.tool = "select";
      driver.current?.requestPaint();
    }
    if (previous?.typing !== editor.canvas?.typing || previous?.selectedLayers !== editor.canvas?.selectedLayers || previous?.layer !== editor.canvas?.layer || previous?.move !== editor.canvas?.move || previous?.rect !== editor.canvas?.rect)
      driver.current?.requestPaint();
  });
  const previousCamera = useRef<SceneView["camera"]>();
  useLayoutEffect(() => {
    if (!editor.editing || !state.current.camera) return;
    previousCamera.current = { ...state.current.camera };
    actions.current?.zoomToSelection();
  }, [editor.editing]);
  const togglePanel = useCallback(() => setPanel(value => !value), []);
  const label = count > 1 ? count + " selected" : selected ? scene.byFile.get(selected)?.title : "Find frame";
  const navigationControl = (control: React.ReactNode) => (
    <div className="contents" {...(editor.blocked ? { inert: "", "aria-disabled": true } : {})}>{control}</div>
  );
  return (
    <DesignCanvasSurface
      surfaceRef={surface}
      workspaceId={workspaceId}
      active={active}
      aria-busy={refreshing || status.busy}
      panelVisible={panel}
      onTogglePanel={togglePanel}
      navigation={{
        directory: { menu: navigationControl(navigation) },
        page: navigationControl(pageMenu),
        afterPage: navigationControl(
          <DesignFramePicker items={page.frames} value={selected ?? ""} label={label} onChange={revealFrame} />,
        ),
        zoomActionsRef: actions,
        cameraZoom: status.zoom,
        actions: (
          <>
            {editor.history}
            {editable && frame && (
              <DesignToolbarButton label={editor.editing ? "Finish editing" : "Edit frame"}
                pressed={editor.editing} disabled={!active || editor.blocked || (!editor.editing && catalogError)}
                onClick={() => {
                  if (editor.editing) {
                    editor.close();
                    if (previousCamera.current) driver.current?.restoreCamera(previousCamera.current);
                    element.current?.focus({ preventScroll: true });
                  } else {
                    setPanel(true);
                    editor.open();
                  }
                }}>
                {editor.editing ? <Check /> : <Pencil />}
              </DesignToolbarButton>
            )}
            <DesignToolbarButton label="Refresh preview" disabled={refreshing} onClick={onRefresh}>
              <RefreshCw />
            </DesignToolbarButton>
          </>
        ),
      }}
      panel={active && panel ? {
        layersExpanded: layers,
        layers: layers && (editor.layers ?? (
          <div className="flex min-h-0 flex-1 flex-col p-2">
            <DesignFrameList embedded items={page.frames} value={selected ?? ""} onChange={revealFrame} />
          </div>
        )),
        inspector: (
          <DesignSceneInspector details={editor.details} code={editor.code} setCode={editor.setCode} workspaceId={workspaceId} page={page} selection={status.selection}
            frame={frame} layers={layers} setLayers={value => { if (!editor.blocked) setLayers(value); }}>
            {editor.inspector}
          </DesignSceneInspector>
        ),
      } : null}
    >
      <div data-design-scene="" aria-label={editable ? "Design canvas" : "Read-only Design canvas"} className="relative isolate min-h-0 min-w-0 flex-1 overflow-hidden">
        <canvas ref={element} onCopy={editor.copy} onPaste={editor.paste} data-design-canvas-viewport="" className="block size-full touch-none outline-none"
          style={{ backgroundColor: "var(--design-canvas-bg)" }} tabIndex={active ? 0 : -1}
          aria-label={page.title + ", " + page.frames.length + " frames. Use the frame picker to navigate."} />
        {editor.inlineText && (
          <div ref={node => { state.current.textHost = node; }} className="pointer-events-none absolute left-0 top-0 origin-top-left">
            {editor.inlineText}
          </div>
        )}
        {editor.measured && editor.editingClient && frame && (
          <div ref={node => { state.current.measurements = node; }} data-design-layout-owner={editor.measured.details.oid}
            className="pointer-events-none absolute left-0 top-0 origin-top-left"
            style={{ width: editor.measured.details.rect.width, height: editor.measured.details.rect.height }}>
            <DesignPictureSelection workspaceId={workspaceId} frame={frame.file} selection={editor.measured}
              zoom={status.zoom} commit={editor.editingClient.onCommitStyles} />
          </div>
        )}
        {opening && active && status.busy && !catalogError && !status.failed && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0" style={{ backgroundColor: "var(--design-canvas-bg)" }}>
            <DesignOpeningFrame />
          </div>
        )}
        {active && (
          <DesignCanvasTools activeTool={status.tool} activateTool={tool => driver.current?.setTool(tool)} disabled={!active}>
            {editor.structure && <DesignDrawingTools activeTool={status.tool}
              disabled={!editor.canvas?.draw} activateTool={tool => driver.current?.setTool(tool)} />}
            <span className="zd-canvas-toolbar-divider" aria-hidden="true" />
            <DesignToolbarButton label="Fit all frames" shortcut="⇧1" tooltipSide="top"
              onClick={() => actions.current?.zoomToFit()}><Maximize /></DesignToolbarButton>
          </DesignCanvasTools>
        )}
        {(catalogError || status.failed) && <div role="alert" className="absolute inset-x-0 top-0 bg-bg2 px-3 py-2 text-xs text-fg2">
          {catalogError ? "Couldn’t refresh Design from the VM." : "Some frames couldn’t render. Refresh to try again."}
        </div>}
      </div>
    </DesignCanvasSurface>
  );
}
