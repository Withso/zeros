import { designCreateComponentBrief } from "./design-agent-brief";
import { deliverFilesToChat } from "../agent/composer-file-attachment-delivery";
import { cloudDesignAgentDirectory } from "../../platform/bridge/direct-design";
import { DesignSceneInspection } from "./design-scene-inspection";
import { DesignPagePicker } from "./design-page-picker";
import { DesignCanvasBackgroundEditor } from "./design-canvas-background-editor";
import { resolveDesignCanvasDefaultBackground } from "./design-canvas-background";
import { useDesignWorkspaceUiStore } from "./state/design-workspace-ui";
import { DesignResizeHandles } from "./design-workspace-overlays";
import { DesignSceneControls } from "./design-scene-controls";
import { sceneBounds } from "./design-scene-geometry";
import { matchesDesignClipboardToken, writeDesignClipboardToken } from "./design-clipboard";
import { useDesignScenePlayback } from "./design-scene-playback";
import { useWorkspaceStore } from "../../state/workspace-store";
import { dispatchFocusedDesignHistory, isNativeHistoryTarget, markDesignHistoryPortal, registerDesignHistoryCommand } from "./state/design-history-commands";
import { resolveDesignWorkspaceShortcut } from "./design-workspace-shortcuts";
import { presentCloudSelection } from "./state/visible-design-canvas";
import { DesignVmLivePages } from "./design-canvas-live-page";
import { type BoardHistory, useDesignBoard } from "./design-board-editor";
import { DesignCanvasItemsLayer, type DesignCanvasItemsHandle } from "./design-canvas-items";
import { DesignPageTools, useDesignCanvasAsk } from "./design-page-tools";
import { DesignInlineTextEditor, type NewInlineTextEdit } from "./design-inline-text-editor";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Button } from "../../shared/ui/primitives";
import React, { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Check, Component, FitView, Pencil, RefreshCw } from "./design-icons";
import type { DesignPreviewClient, PreviewDirectory, PreviewPage } from "./design-preview-client";
import { SceneSheetCache } from "./design-scene-cache";
import { DesignPictureSelection } from "./design-picture-selection";
import { useLayerEditor } from "./design-layer-editor";
import { DesignCanvasSurface } from "./design-canvas-surface";
import { useAppThemeRevision } from "../../shared/theme/use-theme-variant";
import { DesignOpeningFrame } from "./design-opening-frame";
import { DesignFramePicker, DesignFrameList } from "./design-frame-picker";
import { DesignCanvasTools, DesignDrawingTools, DesignFramePresets } from "./design-canvas-controls";
import { DesignSceneInspector } from "./design-scene-inspector";
import { DesignToolbarButton } from "./design-inspector-kit";
import { DesignScene } from "./design-scene";
import { attachDesignScene, type SceneStatus, type SceneView } from "./design-scene-viewport";
import type { DesignCanvasZoomActions } from "./design-workspace-types";

export function DesignPictureCanvas({
  active, editable, history, visitPage, advanced = false, liveApp = false, interaction = false, board = false, opening, onReveal, workspaceId, client, directory, page, sheets, navigation, pageMenu,
  confirmedRefresh, refreshing, catalogError, onRefresh,
}: {
  active: boolean;
  editable: boolean;
  history: React.MutableRefObject<BoardHistory | undefined>;
  visitPage(page: string): void;
  advanced?: boolean;
  board?: boolean;
  interaction?: boolean;
  liveApp?: boolean;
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
  const backgroundKey = JSON.stringify([workspaceId, client.identity, name, directoryId, page.id]);
  const stored = useDesignWorkspaceUiStore(store => store.byWorkspace[backgroundKey]?.canvasBackground);
  const [previewColor, setPreviewColor] = useState<string>();
  const background = React.useMemo(() => {
    // The theme revision re-reads the default canvas token whenever the app theme repaints it.
    void theme;
    return stored ?? resolveDesignCanvasDefaultBackground();
  }, [stored, theme]);
  const clipboard = useRef<{ token: string; ids: string[]; revision: string }>();
  const pages = React.useMemo(() => advanced ? directory.pages.map(item => ({ id: item.id, title: item.title, folder: "",
    frameFiles: [], frameIds: item.frames.map(f => f.id), items: item.items })) : [], [advanced, directory.pages]);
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

  const liveReader = useCallback<React.ComponentProps<typeof DesignVmLivePages>["read"]>((item, signal, input) => {
    if (!client.live) return Promise.reject(new Error("Preview unavailable."));
    return client.live({ directory: name, directoryId, revision, pageId: page.id, itemId: item.id, url: item.url, ...(input ? { input } : {}) }, signal);
  }, [client, name, directoryId, revision, page.id]);
  const items = useRef<DesignCanvasItemsHandle>(null);
  const world = useRef<HTMLDivElement>(null);
  const [itemId, setItemId] = useState<string | null>(null);
  const selectItem = useCallback((id: string | null) => {
    setItemId(id);
    if (id && !state.current.editing && state.current.selection.length) {
      state.current.selection = [];
      driver.current?.requestPaint();
    }
  }, []);
  const focus = useCallback(() => element.current?.focus({ preventScroll: true }), []);
  const chatId = useWorkspaceStore(store => active && board && store.activeChatId &&
    store.chats.some(chat => chat.id === store.activeChatId && chat.folder === workspaceId) ? store.activeChatId : null);
  const ask = useDesignCanvasAsk(workspaceId, active && board, focus, chatId);
  const journal = useDesignBoard(client, { directory: name, directoryId, revision }, page.id, active && board, onRefresh, confirmedRefresh, state.current,
    { cache: history, visit: visitPage, selectItem });
  const storage = {
    ...journal.storage,
    refreshing: journal.busy,
    async put(input: Parameters<typeof journal.storage.put>[0]) {
      const camera = state.current.camera;
      const result = await journal.storage.put(input);
      // Reveal the whole new page, including the preview controls. Respect
      // any camera gesture made while waiting for the worker.
      if (!input.id && input.kind === "live" && camera === state.current.camera)
        driver.current?.fit([input]);
      return result;
    },
  };
  const [textEdit, setTextEdit] = useState<NewInlineTextEdit>();
  const draft = useRef("");
  const finishing = useRef(false);
  const finishText = (_: unknown, size: { width: number; height: number }) => {
    if (!textEdit || finishing.current || !active) return;
    if (!draft.current.trim()) { setTextEdit(undefined); return; }
    finishing.current = true;
    void journal.apply({ kind: "create", tool: "text", text: draft.current, fixedSize: textEdit.width !== undefined, x: textEdit.x, y: textEdit.y,
      width: textEdit.width ?? size.width, height: textEdit.height ?? size.height })
      .then(() => setTextEdit(undefined), () => {}).finally(() => { finishing.current = false; });
  };
  const enabled = board && !textEdit && editable && !catalogError && active && !journal.busy;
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
  const componentFrame = status.selection.length === 1 && ask.askHostAvailable && chatId
    ? page.frames.find(f => f.id === status.selection[0] && f.file && !f.component) : undefined;
  const count = status.selection.length;
  const selected = status.selection.at(-1);
  const frame = count === 1 && selected ? scene.byFile.get(selected) : undefined;
  const members = React.useMemo(() => status.selection.flatMap(id => scene.byFile.get(id) ?? []), [scene, status.selection]);
  const bounds = members.length ? sceneBounds(members) : undefined;
  const editor = useLayerEditor(workspaceId, client, active, frame && editable
    ? { directory: name, directoryId, revision, frameId: frame.file } : undefined, visible => {
      // Selecting a layer unmounts the focused search field. Route the next
      // clipboard command to this canvas without a second click.
      if (active && layers && !visible) element.current?.focus({ preventScroll: true });
      setLayers(visible);
    }, onRefresh, board ? journal : undefined, advanced ? {
      main: tag => page.frames.find(f => f.component && tag === "zd-" + f.component)?.id,
      visit: revealFrame,
    } : undefined);
  useLayoutEffect(() => {
    state.current.lockSelection = editor.blocked || journal.busy || !!textEdit;
  }, [editor.blocked, journal.busy, textEdit]);
  useLayoutEffect(() => {
    const previous = state.current.editing;
    state.current.advanced = advanced;
    state.current.resizeLayers = advanced && editor.editingClient && editor.canvas?.moveGroup && !editor.blocked
      ? editor.editingClient.onCommitStyles : undefined;
    state.current.frames = advanced && enabled && !editor.editing && !itemId
      ? action => { void journal.apply(action).catch(() => {}); } : undefined;
    state.current.editing = editor.canvas;
    if (advanced && (state.current.layerHandles || state.current.handles)) driver.current?.requestPaint();
    journal.revalidate.current = editor.reload;
    journal.restoreLayer.current = editor.restoreLayer;
    state.current.world = world.current;
    state.current.hasItems = !!page.items?.length || !!textEdit;
    state.current.clearItem = itemId ? () => selectItem(null) : undefined;
    state.current.place = enabled && !editor.blocked ? (tool, start, end) => {
      if (tool === "note" || tool === "live") {
        items.current?.place(tool, start);
        driver.current?.requestPaint();
        return;
      }
      const x = Math.round(Math.min(start.x, end?.x ?? start.x)), y = Math.round(Math.min(start.y, end?.y ?? start.y));
      const width = end ? Math.max(1, Math.round(Math.abs(end.x - start.x))) : 100;
      const height = end ? Math.max(1, Math.round(Math.abs(end.y - start.y))) : 100;
      if (tool === "text") {
        draft.current = "";
        const id = "text-" + crypto.randomUUID();
        setTextEdit({ id, nodeId: id, kind: "new", owner: "canvas", initialText: "", status: "editing",
          canvasX: x, canvasY: y, x, y, ...(end ? { width, height } : {}), frame: null, sourceVersion: null,
          parentNodeId: null, previousFrame: null, previousNodeId: null, previousNodeIds: [],
          placement: "absolute", parentNeedsPosition: false, inheritedStyles: {} });
      } else void journal.apply({ kind: "create", tool, x, y, width, height }).catch(() => {});
    } : undefined;
    if (!state.current.place && !editor.canvas?.draw && state.current.tool !== "select" && state.current.tool !== "hand") {
      state.current.tool = "select";
      driver.current?.requestPaint();
    }
    if (previous?.typing !== editor.canvas?.typing || previous?.selectedLayers !== editor.canvas?.selectedLayers || previous?.layer !== editor.canvas?.layer || previous?.move !== editor.canvas?.move || previous?.rect !== editor.canvas?.rect)
      driver.current?.requestPaint();
  });
  const layer = editor.canvas?.layer, selectedLayers = editor.canvas?.selectedLayers;
  useLayoutEffect(() => {
    if (!active || !interaction || catalogError || itemId || textEdit || journal.busy || !client.identity || !status.selection.length) return;
    const layers = selectedLayers?.length ? selectedLayers : layer ? [layer] : [];
    const items = status.selection.flatMap(frameId => {
      const frame = page.frames.find(item => item.id === frameId);
      if (!frame?.file) return [];
      const ref = { workspaceId, directoryId, pageId: page.id, frameId, frame: frame.file, pageTitle: page.title };
      return layers.length && status.selection.length === 1
        ? layers.map(item => ({ ...ref, label: frame.title + " / " + item.title, nodeId: item.id }))
        : [{ ...ref, label: frame.title }];
    });
    if (items.length) return presentCloudSelection({ cwd: workspaceId, ...client.identity, directory: name, revision, items });
  }, [active, interaction, catalogError, itemId, textEdit, journal.busy, client, status.selection, layer, selectedLayers,
    page, workspaceId, name, directoryId, revision]);
  const historyAction = useRef(journal.step);
  useLayoutEffect(() => { historyAction.current = journal.step; });
  const historyEnabled = active && board && !catalogError && !editor.blocked && !textEdit;
  useLayoutEffect(() => {
    const root = surface.current;
    if (!root || !historyEnabled) return;
    return registerDesignHistoryCommand({
      workspaceId, root, isCurrent: () => !document.activeElement?.closest("[data-design-canvas-ask], [data-design-live-body]"),
      run: direction => historyAction.current(direction),
    });
  }, [historyEnabled, workspaceId]);
  const playback = useDesignScenePlayback(client, state, driver, liveApp && enabled && !editor.editing && !itemId && panel && !layers
    ? frame?.file : undefined, name, directoryId, revision, confirmedRefresh);
  const previousCamera = useRef<SceneView["camera"]>();
  useLayoutEffect(() => {
    if (!editor.editing || !state.current.camera) return;
    previousCamera.current = { ...state.current.camera };
    actions.current?.zoomToSelection();
  }, [editor.editing]);
  const togglePanel = useCallback(() => setPanel(value => !value), []);
  const label = count > 1 ? count + " selected" : selected ? scene.byFile.get(selected)?.title : "Find frame";
  const navigationControl = (control: React.ReactNode) => (
    <div className="contents" {...(editor.blocked || journal.busy || textEdit ? { inert: "", "aria-disabled": true } : {})}>{control}</div>
  );
  return (
    <DesignCanvasSurface
      surfaceRef={surface}
      onFocusCapture={event => { if (historyEnabled) markDesignHistoryPortal(workspaceId, event.currentTarget, event.target); }}
      onPointerDownCapture={event => { if (historyEnabled) markDesignHistoryPortal(workspaceId, event.currentTarget, event.target); }}
      onKeyDown={event => {
        if (textEdit || !board || !active || event.defaultPrevented || !(event.metaKey || event.ctrlKey) || event.altKey ||
            event.nativeEvent.isComposing || event.repeat) return;
        const key = event.key.toLowerCase();
        if (key === "l" && !event.shiftKey && ask.activeChatId && ask.askHostAvailable) {
          event.preventDefault();
          ask.toggleAsk();
        }
        const direction = resolveDesignWorkspaceShortcut(event.nativeEvent, isNativeHistoryTarget(event.target));
        if (historyEnabled && (direction === "undo" || direction === "redo") && dispatchFocusedDesignHistory(direction))
          event.preventDefault();
      }}
      workspaceId={workspaceId}
      active={active}
      aria-busy={refreshing || status.busy}
      panelVisible={panel}
      onTogglePanel={togglePanel}
      navigation={{
        directory: { menu: navigationControl(navigation) },
        page: navigationControl(advanced
          ? <DesignPagePicker workspaceId={workspaceId} directoryId={directoryId} pages={pages} frames={[]}
              activePageId={page.id} active={enabled && !editor.blocked}
              remote={{ visit: visitPage, apply: journal.apply }} /> : pageMenu),
        afterPage: navigationControl(
          <DesignFramePicker items={page.frames} value={selected ?? ""} label={label} onChange={revealFrame} />,
        ),
        zoomActionsRef: actions,
        cameraZoom: status.zoom,
        actions: (
          <>
            {board ? journal.controls(editor.blocked || !enabled) : editor.history}
            {board && editor.canLink && !page.frames.find(item => item.id === selected)?.component && page.frames.some(item => item.component && item.id !== selected) && (
              <DropdownMenu><DropdownMenuTrigger asChild>
                <Button variant="ghost" aria-label="Insert component"><Component /></Button>
              </DropdownMenuTrigger><DropdownMenuContent>
                {page.frames.filter(item => item.component && item.id !== selected).map(item =>
                  <DropdownMenuItem key={item.id} onSelect={() => editor.link(item.id)}>{item.title}</DropdownMenuItem>)}
              </DropdownMenuContent></DropdownMenu>
            )}
            {editable && frame && (
              <DesignToolbarButton label={editor.editing ? "Finish editing" : "Edit frame"}
                pressed={editor.editing} disabled={!active || editor.blocked || !!textEdit || journal.busy || (!editor.editing && catalogError)}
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
          <DesignSceneInspector playback={playback} details={editor.details} code={editor.code} setCode={editor.setCode} workspaceId={workspaceId} page={page} selection={status.selection}
            frame={frame} layers={layers} setLayers={value => { if (!editor.blocked) setLayers(value); }}
            inspection={frame && advanced && !itemId && !editor.code && !playback?.playing && (!editor.editing || editor.details) &&
              <DesignSceneInspection key={JSON.stringify([revision, frame.file, editor.details?.oid, confirmedRefresh])}
                view={state.current} client={client} target={{ directory: name, directoryId, revision, frameId: frame.file }}
                componentBrief={componentFrame?.file && chatId ? () => {
                  const brief = designCreateComponentBrief({
                    directory: cloudDesignAgentDirectory(workspaceId, client.identity?.repository, name),
                    file: componentFrame.file!, title: frame.title,
                    layer: editor.details && { id: editor.details.oid, name: editor.details.name } });
                  deliverFilesToChat(chatId, { id: "design-component-" + crypto.randomUUID(),
                    files: [new File([brief.text], "component-request.txt", { type: "text/plain" })] });
                  if (!ask.askRequested) ask.toggleAsk();
                } : undefined}
                nodeId={editor.details?.oid} style={editor.editingClient || undefined} repaint={() => driver.current?.requestPaint()} />}>
            {editor.inspector ?? ((advanced && !itemId && !editor.editing && (members.length ?
              <DesignSceneControls key={JSON.stringify([revision, status.selection])} frames={members} disabled={!enabled}
                client={client} target={{ directory: name, directoryId, revision }} apply={journal.apply} />
              : <DesignCanvasBackgroundEditor value={background} disabled={!enabled} onPreview={setPreviewColor}
                  onCancelPreview={() => setPreviewColor(undefined)} onCommit={value => {
                    setPreviewColor(undefined);
                    useDesignWorkspaceUiStore.getState().setCanvasBackground(backgroundKey, value);
                  }} />)) || undefined)}
          </DesignSceneInspector>
        ),
      } : null}
    >
      <div data-design-scene="" aria-label={editable ? "Design canvas" : "Read-only Design canvas"} className="relative isolate min-h-0 min-w-0 flex-1 overflow-clip">
        <canvas ref={element} onCopy={event => {
          if (!state.current.frames || !members.length) return editor.copy(event);
          const token = crypto.randomUUID();
          writeDesignClipboardToken(event.clipboardData, token);
          clipboard.current = { token, ids: members.map(f => f.file), revision };
          event.preventDefault();
        }} onCut={board ? event => editor.copy(event, true) : undefined} onPaste={event => {
          const clip = clipboard.current;
          if (!state.current.frames || !clip || clip.revision !== revision || !matchesDesignClipboardToken(event.clipboardData, clip.token))
            return editor.paste(event);
          event.preventDefault();
          state.current.frames({ kind: "frames", operation: "duplicate", changes: clip.ids.map(id => {
            const source = scene.byFile.get(id)!;
            return { id, x: source.x + 16, y: source.y + 16 };
          }) });
        }} data-design-canvas-viewport="" className="block size-full touch-none outline-none"
          style={{ backgroundColor: advanced ? previewColor ?? background : "var(--design-canvas-bg)" }} tabIndex={active ? 0 : -1}
          aria-label={page.title + ", " + page.frames.length + " frames. Use the frame picker to navigate."} />
        {board && active && (
          <div ref={world} className="pointer-events-none absolute inset-0 origin-top-left">
            {textEdit && <DesignInlineTextEditor edit={{ ...textEdit, initialText: draft.current, status: journal.busy ? "committing" : "editing" }}
              details={null} onMounted={() => {}} onDraft={(_, value) => { draft.current = value; }}
              onEscape={finishText} onCommit={finishText} />}
            <DesignVmLivePages watch={advanced && liveApp} liveApp={liveApp} read={liveReader} interactive={interaction} select={selectItem}>
            <DesignCanvasItemsLayer ref={items} workspaceId={workspaceId} pageId={page.id} folder={null}
              items={page.items ?? []} world={world} active={active} editable={enabled && !editor.blocked}
              view={state.current.camera ?? { zoom: 1, panX: 0, panY: 0 }} viewport={state.current.viewportSize ?? { width: 0, height: 0 }}
              selectedId={itemId} onSelect={selectItem} zoom={() => state.current.camera?.zoom ?? 1}
              liveAskAgent={ask.liveAskAgent}
              onMakeFrame={async (item, capture) => {
                if (!enabled || editor.blocked) return false;
                try {
                  await journal.apply({ kind: "create", tool: "frame", x: item.x + item.width + 64, y: item.y,
                    width: capture.width, height: capture.height, fragment: capture.html });
                  selectItem(null);
                  return true;
                } catch { return false; }
              }}
              focusCanvas={focus} panning={() => !!state.current.panning} storage={storage} />
            </DesignVmLivePages>
          </div>
        )}
        {board && ask.askRequested && <div ref={ask.setAskSlot} data-design-controls="" data-design-canvas-ask=""
          className="zd-design-ask-slot pointer-events-auto absolute" />}
        {editor.inlineText && (
          <div ref={node => { state.current.textHost = node; }} className="pointer-events-none absolute left-0 top-0 origin-top-left">
            {editor.inlineText}
          </div>
        )}
        {advanced && enabled && bounds && !editor.editing && !itemId && status.tool === "select" &&
          <div ref={node => { state.current.handles = node; }} data-design-frame-handles=""
            className="pointer-events-none absolute left-0 top-0 origin-top-left" style={{ width: bounds.width, height: bounds.height }}>
            <DesignResizeHandles label={frame?.title ?? "Selection"} screenSize={{ width: bounds.width * status.zoom, height: bounds.height * status.zoom }}
              onPointerDown={(event, handle) => { event.stopPropagation(); state.current.resize?.(event.nativeEvent, handle); }} />
          </div>}
        {advanced && editor.canvas?.moveGroup && editor.editingClient && !editor.blocked && status.tool === "select" &&
          <div ref={node => { state.current.layerHandles = node; }} className="pointer-events-none absolute left-0 top-0 origin-top-left">
            <DesignResizeHandles label="Selected layers" onPointerDown={(event, handle) => {
              event.stopPropagation(); state.current.resize?.(event.nativeEvent, handle);
            }} />
          </div>}
        {editor.measured && editor.editingClient && frame && (
          <div ref={node => { state.current.measurements = node; }} data-design-layout-owner={editor.measured.details.oid}
            className="pointer-events-none absolute left-0 top-0 origin-top-left"
            style={{ width: editor.measured.details.rect.width, height: editor.measured.details.rect.height }}>
            <DesignPictureSelection advanced={advanced} workspaceId={workspaceId} frame={frame.file} selection={editor.measured}
              zoom={status.zoom} commit={editor.editingClient.onCommitStyles} />
          </div>
        )}
        {opening && active && status.busy && !catalogError && !status.failed && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0" style={{ backgroundColor: advanced ? previewColor ?? background : "var(--design-canvas-bg)" }}>
            <DesignOpeningFrame />
          </div>
        )}
        {active && (
          <DesignCanvasTools presets={board && !editor.editing && status.tool === "frame" ?
            <DesignFramePresets disabled={!enabled} create={(preset, width, height) => {
              driver.current?.setTool("select");
              focus();
              const x = scene.frames.length ? Math.max(...scene.frames.map(item => item.x + item.width)) + 64 : 0;
              void journal.apply({ kind: "create", tool: "frame", preset, width, height, x, y: frame?.y ?? 0 }).catch(() => {});
            }} /> : null}
            activeTool={status.tool} activateTool={tool => driver.current?.setTool(tool)} disabled={!active}>
            {(editor.structure || board) && <DesignDrawingTools activeTool={status.tool}
              disabled={editor.editing ? !editor.canvas?.draw || journal.busy : !enabled} activateTool={tool => driver.current?.setTool(tool)} />}
            {board ? <DesignPageTools workspaceId={workspaceId} activeTool={status.tool}
              activateTool={tool => driver.current?.setTool(tool)}
              itemsUnavailable={!enabled || editor.blocked ? "Finish the current edit" : null}
              activeChatId={ask.activeChatId} askHostAvailable={ask.askHostAvailable}
              askRequested={ask.askRequested} toggleAsk={ask.toggleAsk} /> : <>
            <span className="zd-canvas-toolbar-divider" aria-hidden="true" />
            <DesignToolbarButton label="Fit all frames" shortcut="⇧1" tooltipSide="top"
              onClick={() => actions.current?.zoomToFit()}><FitView /></DesignToolbarButton>
            </>}
          </DesignCanvasTools>
        )}
        {(catalogError || status.failed) && <div role="alert" className="absolute inset-x-0 top-0 bg-bg2 px-3 py-2 text-xs text-fg2">
          {catalogError ? "Couldn’t refresh Design from the VM." : "Some frames couldn’t render. Refresh to try again."}
        </div>}
      </div>
    </DesignCanvasSurface>
  );
}
